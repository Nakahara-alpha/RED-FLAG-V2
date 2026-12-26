// Holds scheduled jobs until WhatsApp is really connected.
//
// When the server is paused and wakes up, the old WhatsApp socket still looks
// open for about 30 s although it is dead. Jobs that were due (".airing daily",
// reminders, the digest…) used to run in that window: the message was lost but
// the job was marked done for the day. After a pause we now wait for a fresh
// connection. If none comes but the old socket is still open well past
// WhatsApp's own keep-alive check, the connection survived and jobs may run.
const PAUSE_GAP_MS = 60 * 1000;   // the scheduler beats every 20 s
const PROVEN_ALIVE_MS = 100 * 1000;

function open(sock) {
  if (!sock?.user) return false;
  if (typeof sock.ws?.isOpen === 'boolean') return sock.ws.isOpen;
  return true; // no way to tell
}

export function createWakeGate() {
  let lastBeat = 0, wokeAt = 0;
  return {
    /** A fresh connection was made. */
    connected() { wokeAt = 0; },
    /** Call on every scheduler beat. True = jobs may run now. */
    ready(sock, now = Date.now()) {
      if (lastBeat && now - lastBeat > PAUSE_GAP_MS) wokeAt = now;
      lastBeat = now;
      if (!open(sock)) return false;
      if (wokeAt && now - wokeAt < PROVEN_ALIVE_MS) return false;
      wokeAt = 0;
      return true;
    },
  };
}

/** Did a send fail because the connection was down (so nothing went out)? */
export function isConnectionError(e) {
  return /connection (closed|lost|terminated|was lost)|not connected|socket (closed|hang up)|websocket is not open/i.test(String(e?.message || e || ''));
}
