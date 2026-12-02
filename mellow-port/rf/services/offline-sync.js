// Offline catch-up fix: the real cause of "the bot is online, scheduled posts
// go out, but it ignores every command until I renew the session".
//
// After every (re)connect, WhatsApp first hands a device what it missed while
// away ("offline" items: messages, receipts, notifications), then tells it
// "caught up" (<ib><offline count=N/>) and switches to live delivery.
// Baileys answers WhatsApp's backlog preview by asking for ONE batch of 100
// and never asks again. With more than 100 waiting (easy in busy groups after
// a short outage), the device never catches up: a burst of old messages
// arrives tagged "append" (which the command handler skips as history), then
// nothing new reaches it at all. A restart repeats the same thing, and the
// backlog only grows. Renewing the session "fixed" it because a brand-new
// device has nothing to catch up on.
//
// Per socket, this:
//   • drops Baileys' one-off batch request. whatsmeow (the Go library behind
//     the mautrix bridges) never sends it, and WhatsApp pushes the backlog;
//   • if WhatsApp still waits for requests (backlog announced, nothing
//     flowing, no "caught up"), keeps asking for the next batch until done;
//   • logs it: [RF-SYNC] 340 missed item(s) → caught up: 340 in 12s.
const PULL_IF_IDLE_MS = 5000;   // backlog announced but nothing arrives → ask
const QUIET_MS = 3000;          // items stopped arriving, not caught up → ask for more
const RETRY_EMPTY_MS = 15000;   // a request that brought nothing → ask again
const MAX_REQUESTS = 400;       // ~40 000 items; past that something else is wrong

const STANZAS = ["message", "receipt", "notification", "call"];
const childOf = (node, tag) => (Array.isArray(node?.content) ? node.content.find((c) => c?.tag === tag) : null);

/** Attach to a fresh Baileys socket, before it connects. Returns its state (tests). */
export function attachOfflineSync(sock, { log = (...a) => console.log("[RF-SYNC]", ...a), now = () => Date.now(), timers = { setTimeout, clearTimeout } } = {}) {
  const ws = sock?.ws;
  if (!ws?.on || ws.__rfOfflineSync) return null;
  ws.__rfOfflineSync = true;
  const st = { total: 0, received: 0, requests: 0, startedAt: 0, done: false, active: false, timer: null };

  const arm = (ms) => {
    timers.clearTimeout(st.timer);
    st.timer = timers.setTimeout(() => { void pull(); }, ms);
    st.timer?.unref?.();
  };
  async function pull() {
    if (st.done || !st.active || ws.isOpen === false) return;
    if (st.requests >= MAX_REQUESTS) {
      log(`still not caught up after ${st.requests} batch requests (${st.received} items) — leaving it to WhatsApp`);
      return;
    }
    st.requests++;
    try {
      await sock.sendNode({ tag: "ib", attrs: {}, content: [{ tag: "offline_batch", attrs: { count: "100" } }] });
    } catch (e) {
      log(`batch request failed: ${e?.message || e}`);
    }
    arm(RETRY_EMPTY_MS);
  }

  // 1. Replace Baileys' single "send me 100" with a preview logger + watchdog.
  ws.removeAllListeners?.("CB:ib,,offline_preview");
  ws.on("CB:ib,,offline_preview", (node) => {
    const p = childOf(node, "offline_preview");
    st.total = Number(p?.attrs?.count || 0);
    st.received = 0; st.requests = 0; st.done = false; st.active = true; st.startedAt = now();
    log(`WhatsApp is holding ${st.total} missed item(s) for this device${p?.attrs?.message ? ` (${p.attrs.message} messages)` : ""}; catching up`);
    arm(PULL_IF_IDLE_MS);
  });

  // 2. Count backlog items as they arrive; when they stop and we're not done, ask for more.
  for (const tag of STANZAS) {
    ws.on(`CB:${tag}`, (node) => {
      if (node?.attrs?.offline === undefined || !st.active || st.done) return;
      st.received++;
      arm(QUIET_MS);
    });
  }

  // 3. WhatsApp says we're caught up: live delivery from here on.
  ws.on("CB:ib,,offline", (node) => {
    const c = childOf(node, "offline");
    timers.clearTimeout(st.timer);
    const secs = st.active ? Math.round((now() - st.startedAt) / 1000) : 0;
    if (st.active || st.received) {
      log(`caught up: ${c?.attrs?.count ?? st.received} item(s) in ${secs}s${st.requests ? ` (asked for ${st.requests} more batch${st.requests === 1 ? "" : "es"})` : ""} — live messages from now on`);
    }
    st.done = true; st.active = false;
  });

  return st;
}
