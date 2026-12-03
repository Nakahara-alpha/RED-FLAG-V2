// A quiet chat is healthy. Restart only on repeated failed socket queries or
// an event buffer that remains stuck well beyond Baileys' normal flush window.
export function socketIsOpen(sock) {
  if (typeof sock?.ws?.isOpen === 'boolean') return sock.ws.isOpen;
  return sock?.ws?.readyState === 1;
}

let disposePrevious;

export function startSocketHealth(sock) {
  disposePrevious?.();
  let stopped = false, probing = false, failures = 0;
  let bufferSince = null, probeTimer, exitTimer;
  sock.__rfLastInbound = Date.now();
  const ownNumber = String(sock?.user?.id || '').split(':')[0].split('@')[0];

  function dispose() {
    stopped = true;
    clearInterval(interval);
    clearTimeout(probeTimer);
    clearTimeout(exitTimer);
    sock.ev.off('connection.update', connectionUpdate);
    sock.ev.off('messages.upsert', inbound);
  }

  function inbound(event) {
    if (!event?.messages?.length) return;
    sock.__rfLastInbound = Date.now();
    failures = 0;
  }

  function connectionUpdate({ connection, lastDisconnect }) {
    if (!connection) return;
    const status = lastDisconnect?.error?.output?.statusCode;
    console.log(`[RF-HEALTH] connection=${connection}${status == null ? '' : ` status=${status}`}`);
    if (connection === 'close') {
      if (status === 401) console.error('[RF-HEALTH] WhatsApp logged this device out; check Linked devices. Reconnect requires pairing.');
      if (status === 440) console.error('[RF-HEALTH] Connection replaced; check whether another bot is running the same linked session.');
      dispose();
    }
  }

  function recover(reason) {
    if (stopped || !socketIsOpen(sock)) return;
    console.error(`[RF-HEALTH] ${reason}; restarting through PM2 with the saved session`);
    globalThis.__rfExitReason = `connection check: ${reason}`;
    dispose();
    // A replacement socket cancels this timer via disposePrevious, so an old
    // socket can never terminate an already recovered connection.
    exitTimer = setTimeout(() => process.exit(1), 500);
    try { sock.end?.(new Error('rf-socket-health')); } catch {}
  }

  async function check() {
    if (stopped || probing || !socketIsOpen(sock)) return;
    const now = Date.now();
    const idle = now - sock.__rfLastInbound;
    const buffering = sock.ev.isBuffering?.() === true;
    bufferSince = buffering ? (bufferSince ?? now) : null;
    if (process.env.RF_DIAG === '1') {
      console.log(`[RF-HEALTH] open=true inboundAgeSec=${Math.floor(idle / 1000)} buffering=${buffering} failedProbes=${failures}`);
    }
    if (bufferSince !== null && now - bufferSince >= 120000 && idle >= 120000) {
      recover('Message event buffer has remained blocked for at least 120 seconds');
      return;
    }
    if (idle < 120000 || !ownNumber || typeof sock.onWhatsApp !== 'function') return;
    probing = true;
    const inboundAtStart = sock.__rfLastInbound;
    try {
      await Promise.race([
        Promise.resolve().then(() => sock.onWhatsApp(ownNumber)),
        new Promise((_, reject) => {
          probeTimer = setTimeout(() => reject(new Error('probe timeout')), 20000);
        }),
      ]);
      failures = 0;
      // A query response proves transport health, not messages.upsert delivery.
      if (!stopped && process.env.RF_DIAG === '1') console.log('[RF-HEALTH] query probe OK');
    } catch {
      if (stopped || !socketIsOpen(sock) || sock.__rfLastInbound !== inboundAtStart) return;
      failures += 1;
      console.warn(`[RF-HEALTH] query probe failed (${failures}/2)`);
      if (failures >= 2) recover('Two socket queries failed while no messages arrived');
    } finally {
      clearTimeout(probeTimer);
      probing = false;
    }
  }

  const interval = setInterval(() => {
    void check().catch(() => console.warn('[RF-HEALTH] health check failed'));
  }, 45000);
  interval.unref?.();
  sock.ev.on('messages.upsert', inbound);
  sock.ev.on('connection.update', connectionUpdate);
  disposePrevious = dispose;
  console.log('[RF-HEALTH] recovery monitor armed (Baileys 7 compatible)');
  return dispose;
}
