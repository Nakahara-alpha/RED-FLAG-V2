// Decrypt watchdog — the "bot is online, scheduled posts go out, but it doesn't
// see my commands" break that used to need a new SESSION_ID every day or two.
//
// Sending only needs the other side's keys, which the bot can always fetch.
// Reading needs the Signal session your phone built with this linked device.
// When that breaks (Bad MAC, a missing session or pre-key — usually from a key
// file emptied by a full disk or a kill mid-write), each of your messages
// arrives as an undecryptable stub. Mellow never sees it: the bot looks alive
// but is deaf to you.
//
// Every decrypt is watched (sock.signalRepository). When messages from your
// own account keep failing (3 in a row from one device), it repairs in steps:
//   1. repair: save pending keys, free disk space if needed, drop the broken
//      sessions and build fresh ones with your devices (your phone switches to
//      the new session on the next message from the bot), re-check the
//      pre-keys on WhatsApp's side. DMs you to resend what was missed.
//   2. restart: if it still fails 3+ min later, PM2 restart (keys reloaded).
//   3. re-link: if it fails again within 3 h of that restart, DMs you an
//      8-character code; enter it under Linked devices and the bot moves to
//      the new link by itself. No SESSION_ID, no panel.
//      RF_AUTO_RELINK=0 → it only tells you how to re-link.
import fs from "fs";
import { rootDir, sessionState, updateState } from "../lib/session-guard.js";

const MIN = 60000, HOUR = 60 * MIN;
const EPISODE_MS = 3 * HOUR;     // a new failure after this long starts over at step 1
const RESTART_AFTER_MS = 3 * MIN;   // let in-flight messages and retries drain first
const BOOT_GRACE_MS = 90 * 1000;     // messages queued during a restart were sealed before it
const RELINK_COOLDOWN_MS = 6 * HOUR;
const RELINK_AFTER_RESTART_MS = 2 * MIN; // a panel restart = "send me a fresh code"
const DM_EVERY_MS = HOUR;
const FAILS_TO_ACT = 3;
const BOOT_AT = Date.now();
// Duplicate deliveries of a message that was already read — harmless.
const BENIGN = /Key used already or never filled|MessageCounterError/i;
const log = (...a) => console.error("[RF-DECRYPT]", ...a);

export const userOf = (jid) => String(jid || "").split("@")[0].split(":")[0].split("_")[0];

/** Pure failure tracker: consecutive failures per device of YOUR account. */
export function createDecryptMonitor({ now = () => Date.now(), windowMs = 15 * MIN } = {}) {
  const devices = new Map(); // device jid → { fails, firstAt, lastAt, reasons }
  const totals = { ok: 0, failed: 0, ownOk: 0, ownFailed: 0, benign: 0, lastOwnOkAt: 0, lastOwnFailAt: 0 };
  return {
    totals,
    record({ jid, own, ok, reason = "" }) {
      const t = now();
      if (ok) totals.ok++; else if (BENIGN.test(reason)) { totals.benign++; return; } else totals.failed++;
      if (!own) return;
      const d = devices.get(jid) || { fails: 0, firstAt: 0, lastAt: 0, reasons: {} };
      if (ok) {
        totals.ownOk++; totals.lastOwnOkAt = t;
        devices.delete(jid);
        return;
      }
      totals.ownFailed++; totals.lastOwnFailAt = t;
      if (!d.fails) d.firstAt = t;
      d.fails++; d.lastAt = t;
      const short = String(reason).split("\n")[0].slice(0, 60) || "unknown error";
      d.reasons[short] = (d.reasons[short] || 0) + 1;
      devices.set(jid, d);
    },
    verdict() {
      const t = now();
      const bad = [...devices.entries()].filter(([, d]) => d.fails >= FAILS_TO_ACT && t - d.lastAt <= windowMs);
      if (!bad.length) return { broken: false };
      const reasons = {};
      for (const [, d] of bad) for (const [r, n] of Object.entries(d.reasons)) reasons[r] = (reasons[r] || 0) + n;
      const reason = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0][0];
      return {
        broken: true,
        devices: bad.map(([jid]) => jid),
        fails: bad.reduce((s, [, d]) => s + d.fails, 0),
        since: Math.min(...bad.map(([, d]) => d.firstAt)),
        last: Math.max(...bad.map(([, d]) => d.lastAt)),
        reason,
      };
    },
    reset() { devices.clear(); },
  };
}

// One watchdog per process; each reconnect's socket is instrumented in turn.
const W = { mon: createDecryptMonitor({ now: () => now() }), sock: null, state: null, busy: false, timer: null, opts: {}, lastDmAt: 0, ownLids: new Set(), recovering: false };

/** Wrap the decrypt calls so every success/failure is seen (Baileys looks them up at call time). */
export function instrumentRepository(repo, { onOk, onFail }) {
  if (!repo || repo.__rfWatched) return false;
  const wrap = (name, jidOf) => {
    const orig = repo[name];
    if (typeof orig !== "function") return;
    repo[name] = async function (args) {
      let out;
      try { out = await orig.call(this, args); }
      catch (err) { try { onFail(jidOf(args), err); } catch { /* never break decryption */ } throw err; }
      try { onOk(jidOf(args)); } catch { /* never break decryption */ }
      return out;
    };
  };
  wrap("decryptMessage", (a) => a?.jid);
  wrap("decryptGroupMessage", (a) => a?.authorJid);
  repo.__rfWatched = true;
  return true;
}

function ownUsers() {
  const me = W.sock?.user || W.state?.creds?.me || {};
  const set = new Set([userOf(me.id), userOf(me.lid), ...W.ownLids]);
  for (const n of String(process.env.OWNER_NUMBER || "").split(",")) if (n.replace(/\D/g, "")) set.add(n.replace(/\D/g, ""));
  set.delete("");
  return set;
}
export const isOwnJid = (jid) => ownUsers().has(userOf(jid));

async function resolveOwnerLids(repo) {
  const map = repo?.lidMapping;
  if (typeof map?.getLIDForPN !== "function") return;
  for (const n of String(process.env.OWNER_NUMBER || "").split(",").map((s) => s.replace(/\D/g, "")).filter(Boolean)) {
    try { const lid = await map.getLIDForPN(`${n}@s.whatsapp.net`); if (lid) W.ownLids.add(userOf(lid)); } catch { /* best effort */ }
  }
}

const opt = (k, d) => (W.opts[k] !== undefined ? W.opts[k] : d);
const now = () => opt("now", () => Date.now())();
const root = () => opt("root", rootDir());

async function dm(text) {
  const send = opt("dm", null);
  if (send) return send(text);
  const { dmOwner } = await import("../lib/helpers.js");
  return dmOwner(W.sock, text);
}
async function clock(ts) {
  const f = opt("fmtTime", null);
  if (f) return f(ts);
  const { wat } = await import("../lib/helpers.js");
  return wat(ts).format("HH:mm");
}

function schedule(delay = opt("debounceMs", 3000)) {
  clearTimeout(W.timer);
  W.timer = setTimeout(() => { void evaluate().catch((e) => log("check failed:", e.message)); }, delay);
  W.timer.unref?.();
}

/**
 * Start watching this socket (called for every socket by the session guard).
 * opts (tests): root, exit, now, dm, fmtTime, relink, repairDeps, debounceMs, env
 */
export function watchDecryption(sock, state, opts = {}) {
  W.opts = opts;
  W.sock = sock;
  W.state = state;
  const repo = sock?.signalRepository;
  const wired = instrumentRepository(repo, {
    onOk: (jid) => {
      const own = isOwnJid(jid);
      W.mon.record({ jid, own, ok: true });
      if (own && W.recovering) schedule();
    },
    onFail: (jid, err) => {
      const own = isOwnJid(jid);
      const reason = err?.message || String(err);
      W.mon.record({ jid, own, ok: false, reason });
      if (own && !BENIGN.test(reason)) {
        log(`couldn't decrypt a message from your own account (${jid}): ${reason.split("\n")[0].slice(0, 80)}`);
        schedule();
      } else if (process.env.RF_DIAG === "1") log(`couldn't decrypt from ${jid}: ${reason.split("\n")[0].slice(0, 80)}`);
    },
  });
  if (wired) void resolveOwnerLids(repo);
  W.recovering = (sessionState(root()).decrypt?.step || 0) > 0;
  return wired;
}

/** Status for .session. */
export function decryptStatus() {
  const st = sessionState(root()).decrypt || {};
  return { ...W.mon.verdict(), totals: { ...W.mon.totals }, step: st.step || 0, stepAt: st.at || 0, fixedAt: st.fixedAt || 0, fixedBy: st.fixedBy || null };
}

function saveStep(patch) {
  const prev = sessionState(root()).decrypt || {};
  updateState({ decrypt: { ...prev, ...patch } }, root());
}

/** Decide what (if anything) to do now. Exported for tests. */
export async function evaluate() {
  if (W.busy) return null;
  const v = W.mon.verdict();
  const st = sessionState(root()).decrypt || {};
  const t = now();
  if (!v.broken) {
    // Recovered: your messages decrypt again after a repair step.
    if (st.step && W.mon.totals.lastOwnOkAt > (st.at || 0) && t - (W.mon.totals.lastOwnFailAt || 0) > 2 * MIN) {
      const by = ["", "key repair", "restart", "re-link"][st.step] || "repair";
      log(`reading your messages again (fixed by the ${by})`);
      saveStep({ step: 0, at: t, fixedAt: t, fixedBy: by });
      W.recovering = false;
      return "recovered";
    }
    return null;
  }
  W.busy = true;
  try {
    let step = st.step && t - (st.at || 0) < EPISODE_MS ? st.step : 0;
    const bootAt = opt("bootAt", BOOT_AT);
    if (step === 1 && bootAt > (st.at || 0)) step = 2; // restarted since the repair (by us, PM2 or the panel)
    if (step === 0) return await repair(v, "auto");
    if (step === 1) {
      if (v.since < st.at) return null;
      if (t - st.at < RESTART_AFTER_MS) { schedule(st.at + RESTART_AFTER_MS - t + 1000); return "waiting"; }
      return await restart(v);
    }
    if (step === 2) {
      // Only failures of messages sent after this restart count.
      const ready = bootAt + BOOT_GRACE_MS;
      if (t < ready) { schedule(ready - t + 1000); return "waiting"; }
      if (v.last < ready) return null;
      return await relink(v, st);
    }
    if (step === 3) {
      const askedAgain = bootAt > (st.lastRelinkAt || 0) && t - (st.lastRelinkAt || 0) > RELINK_AFTER_RESTART_MS;
      if (askedAgain || t - (st.lastRelinkAt || 0) >= RELINK_COOLDOWN_MS) return await relink(v, st);
    }
    return null;
  } finally {
    W.busy = false;
  }
}

async function freeDiskIfNeeded(store, { force = false } = {}) {
  const d = W.opts.repairDeps || {};
  let low = force;
  try {
    const s = (d.statfs || fs.statfsSync)(root());
    low = low || s.bavail * s.bsize < 150 * 1024 * 1024;
  } catch { /* unknown → rely on the store's own disk-full signal */ }
  const full = /ENOSPC|EDQUOT|EFBIG/.test(String(store?.stats?.().lastError || ""));
  if (!low && !full) return false;
  const run = d.runJanitor || (async (o) => (await import("./janitor.js")).runJanitor(o));
  try { await run({ deep: true, db: false }); } catch (e) { log("disk cleanup failed:", e.message); }
  return true;
}

/** Step 1 (also `.session repair`, why = "manual"). Returns what was done. */
export async function repair(v = W.mon.verdict(), why = "auto") {
  const sock = W.sock;
  const d = W.opts.repairDeps || {};
  const store = d.store || (await import("../lib/auth-state.js")).liveAuthStore();
  const devices = v.devices || [];
  log(`repairing${why === "manual" ? " (asked)" : ""}: ${v.fails || 0} of your messages failed since ${v.since ? new Date(v.since).toISOString() : "—"} (${v.reason || "n/a"}); devices ${devices.join(", ") || "—"}`);
  const done = [];
  try { if (await store?.flush?.()) done.push("pending keys saved"); } catch { /* reported by the store */ }
  if (await freeDiskIfNeeded(store)) { done.push("disk space freed"); try { await store?.flush?.(); } catch {} }
  if (devices.length && typeof sock?.signalRepository?.deleteSession === "function") {
    try { await sock.signalRepository.deleteSession(devices); done.push(`reset ${devices.length} broken session(s)`); }
    catch (e) { log("couldn't drop broken sessions:", e.message); }
  }
  if (devices.length && typeof sock?.assertSessions === "function") {
    // Build new sessions with your devices now; the next message from the bot
    // carries it, and your phone switches to it for everything it sends us.
    try { await sock.assertSessions(devices, true); done.push("fresh sessions built"); }
    catch (e) { log("couldn't build fresh sessions:", e.message); }
  }
  try { await sock?.uploadPreKeysToServerIfRequired?.(); done.push("pre-keys checked"); } catch (e) { log("pre-key check failed:", e.message); }
  try { await sock?.digestKeyBundle?.(); } catch { /* digest failure already triggers a pre-key upload */ }
  W.mon.reset();
  if (why === "manual" && !v.broken) { log(`check done: ${done.join(", ") || "nothing to do"}`); return { done }; }
  W.recovering = true;
  saveStep({ step: 1, at: now(), missed: v.fails || 0, since: v.since || 0, reason: v.reason || null });
  if (why === "auto" && now() - W.lastDmAt >= DM_EVERY_MS) {
    W.lastDmAt = now();
    const since = v.since ? await clock(v.since) : null;
    await dm(
      `🔧 *I couldn't read ${v.fails || "some"} of your messages*${since ? ` since ${since}` : ""}. ` +
      `My encryption session with your phone broke (${v.reason || "decrypt error"}), so they never reached me.\n\n` +
      `I've reset it. *Resend your last command.*\n` +
      `_If it keeps happening I'll restart myself, then send you a code to re-link. No session ID needed._`,
    ).catch(() => {});
  }
  log(`repair done: ${done.join(", ") || "nothing to do"}`);
  return why === "auto" ? "repaired" : { done };
}

async function restart(v) {
  const d = W.opts.repairDeps || {};
  const store = d.store || (await import("../lib/auth-state.js")).liveAuthStore();
  let saved = true;
  try { saved = (await store?.flush?.()) !== false; } catch { saved = false; }
  if (!saved) {
    await freeDiskIfNeeded(store, { force: true }); // keys won't save: make room whatever statfs says
    try { saved = (await store?.flush?.()) !== false; } catch { saved = false; }
  }
  if (!saved) {
    // Restarting now would throw away keys that only exist in memory.
    log("still failing, but session keys can't be saved (disk full?) — not restarting");
    if (now() - W.lastDmAt >= DM_EVERY_MS) {
      W.lastDmAt = now();
      await dm("⚠️ *The server's disk is full*, so I can't save my encryption keys and I'm missing your messages. Free some space (or run *.clean deep* from another chat that still works), then restart me from the panel.").catch(() => {});
    }
    return "blocked";
  }
  const st = sessionState(root()).decrypt || {};
  saveStep({ step: 2, at: now(), restarts: (st.restarts || 0) + 1 });
  updateState({ quietBoot: now() }, root()); // no "connected" DM after this restart
  log(`still failing after the key repair (${v.fails} more, ${v.reason}) — restarting with keys reloaded from disk`);
  const exit = opt("exit", (c) => process.exit(c));
  globalThis.__rfExitReason = "restart to repair message decryption";
  setTimeout(() => exit(1), opt("exitDelayMs", 1500)).unref?.();
  try { W.sock?.end?.(new Error("rf-decrypt-restart")); } catch { /* exiting anyway */ }
  return "restarting";
}

async function relink(v, st) {
  const offers = (st.relinkOffers || 0) + 1;
  saveStep({ step: 3, at: now(), lastRelinkAt: now(), relinkOffers: offers });
  const env = opt("env", process.env);
  if (env.RF_AUTO_RELINK === "0") {
    log("still failing after a restart — telling you how to re-link (RF_AUTO_RELINK=0)");
    await dm(
      `⚠️ *I still can't read your messages* (${v.reason}), even after repairing keys and restarting.\n\n` +
      `Re-link me: set *PAIRING_NUMBER=<your number>* in config.env, delete the *session* folder, restart, and enter the code from the console under ` +
      `WhatsApp → Linked devices → Link a device → Link with phone number instead.\n` +
      `_(Or set RF_AUTO_RELINK=1 and I'll DM you the code myself.)_`,
    ).catch(() => {});
    return "told";
  }
  log(`still failing after a restart (${v.reason}) — sending you a re-link code`);
  const start = opt("relink", null) || (await import("../lib/relink.js")).startRelink;
  void Promise.resolve()
    .then(() => start({ sock: W.sock, state: W.state, root: root(), reason: v.reason, dm }))
    .catch((e) => log("re-link failed:", e.message));
  return "relinking";
}

/** Test helper: forget everything. */
export function _resetForTests() {
  clearTimeout(W.timer);
  Object.assign(W, { mon: createDecryptMonitor({ now: () => now() }), sock: null, state: null, busy: false, timer: null, opts: {}, lastDmAt: 0, ownLids: new Set(), recovering: false });
}
