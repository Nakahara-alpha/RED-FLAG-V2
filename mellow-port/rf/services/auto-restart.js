// Keeps the bot fresh without you touching the panel.
//
//   • every RF_AUTO_RESTART_HOURS (default 12): restart at a quiet moment
//     (nobody has messaged it for 5 min; forced 2 h later if it never gets one)
//   • gone deaf: no incoming messages at all for RF_DEAF_MINUTES (default 90)
//     between 08:00 and 23:00 WAT → restart (at most once every 3 h)
//   • RELINK: create an empty file called RELINK in the bot folder (panel →
//     File Manager), restart, and the bot DMs you a link code. It's the same as
//     ".session relink", for when it can't hear your commands. No session ID.
//
// A restart = PM2 restart with the saved session (~15 s). It is not a new
// link: messages that arrive meanwhile are delivered after. The "bot
// connected" DM is skipped after these automatic restarts.
// RF_AUTO_RESTART_HOURS=0 / RF_DEAF_MINUTES=0 turn either off.
import fs from "fs";
import path from "path";
import { rootDir, sessionState, updateState } from "../lib/session-guard.js";

const MIN = 60000, HOUR = 60 * MIN;
const BOOT_AT = Date.now();
const IDLE_MS = 5 * MIN;
const FORCE_AFTER_MS = 2 * HOUR;
const DEAF_EVERY_MS = 3 * HOUR;
const log = (...a) => console.log("[RF-RESTART]", ...a);
const num = (v, d) => (v === undefined || v === null || String(v).trim() === "" || !Number.isFinite(Number(v)) ? d : Number(v));

const PAUSE_GAP_MS = 3 * MIN; // the check runs every minute; a longer gap means the server was paused

const A = { lastInboundAt: BOOT_AT, timer: null, restarting: false, lastCheckAt: 0, pausedMs: 0 };

/** Time the server spent paused is neither silence nor uptime. Without this, the
 *  bot restarted itself just after every wake ("no messages for 207 min").
 *  Returns how long it was paused before this check (0 normally). */
export function notePause(now = Date.now()) {
  const gap = A.lastCheckAt ? now - A.lastCheckAt : 0;
  A.lastCheckAt = now;
  if (gap < PAUSE_GAP_MS) return 0;
  A.pausedMs += gap;
  A.lastInboundAt = now;
  log(`server was paused for ${Math.round(gap / MIN)} min; not counting it as silence`);
  return gap;
}

/** Boot time moved forward by the time spent paused, and the last sign of life. */
export const restartClock = () => ({ bootAt: BOOT_AT + A.pausedMs, lastInboundAt: A.lastInboundAt });

/** Called for every incoming message (rfhooks). */
export function noteInbound(at = Date.now()) { A.lastInboundAt = at; }

/** Pure decision, exported for tests. Returns a reason to restart now, or null. */
export function restartReason({ now, bootAt, lastInboundAt, env = {}, watHour, lastDeafAt = 0 }) {
  const up = now - bootAt;
  const hours = num(env.RF_AUTO_RESTART_HOURS, 12);
  if (hours > 0 && up >= hours * HOUR) {
    if (now - lastInboundAt >= IDLE_MS) return `scheduled (every ${hours} h)`;
    if (up >= hours * HOUR + FORCE_AFTER_MS) return `scheduled (every ${hours} h, overdue)`;
  }
  const deaf = num(env.RF_DEAF_MINUTES, 90);
  const h = watHour(now);
  if (deaf > 0 && up >= 30 * MIN && h >= 8 && h < 23 && now - lastInboundAt >= deaf * MIN && now - lastDeafAt >= DEAF_EVERY_MS) {
    return `no incoming messages for ${Math.round((now - lastInboundAt) / MIN)} min`;
  }
  return null;
}

/** After an automatic restart, true once (so Mellow's "connected" DM is skipped). */
export function consumeQuietBoot(root = rootDir(), now = Date.now()) {
  const at = Number(sessionState(root).quietBoot || 0);
  if (!at) return false;
  updateState({ quietBoot: 0 }, root);
  return now - at < 10 * MIN;
}

/** Restart through PM2 with the saved session, keys saved first. */
export async function restartNow(reason, { root = rootDir(), exit = (c) => process.exit(c), delayMs = 1000, now = Date.now() } = {}) {
  if (A.restarting) return false;
  A.restarting = true;
  const prev = sessionState(root);
  updateState({
    quietBoot: now,
    lastAutoRestart: { at: now, reason },
    ...(/no incoming/.test(reason) ? { lastDeafRestartAt: now } : {}),
    autoRestarts: (prev.autoRestarts || 0) + 1,
  }, root);
  try { await (await import("../lib/auth-state.js")).liveAuthStore()?.flush?.(); } catch { /* keys are written as they change anyway */ }
  log(`restarting: ${reason}`);
  globalThis.__rfExitReason = `automatic restart: ${reason}`;
  setTimeout(() => exit(1), delayMs).unref?.();
  return true;
}

/** Start the once-a-minute check (idempotent). */
export function startAutoRestart({ root = rootDir(), env = process.env, exit, watHour } = {}) {
  if (A.timer) return;
  const hourOf = watHour || ((t) => new Date(t + num(env.TZ_OFFSET_MIN, 60) * MIN).getUTCHours());
  A.lastCheckAt = Date.now();
  A.timer = setInterval(() => {
    try {
      const now = Date.now();
      notePause(now);
      const why = restartReason({ now, ...restartClock(), env, watHour: hourOf, lastDeafAt: Number(sessionState(root).lastDeafRestartAt || 0) });
      if (why) void restartNow(why, { root, exit });
    } catch (e) { log("check failed:", e.message); }
  }, MIN);
  A.timer.unref?.();
  const hours = num(env.RF_AUTO_RESTART_HOURS, 12), deaf = num(env.RF_DEAF_MINUTES, 90);
  log(`armed: ${hours > 0 ? `restart every ${hours} h at a quiet moment` : "no scheduled restarts"}; ${deaf > 0 ? `restart after ${deaf} min without messages (08:00–23:00)` : "no silence restarts"}`);
}

/** RELINK file in the bot folder → DM a link code once (then the file is removed). */
export async function checkRelinkRequest(sock, { root = rootDir(), start, dm, delayMs = 8000 } = {}) {
  const file = path.join(root, "RELINK");
  if (!fs.existsSync(file)) return false;
  try { fs.rmSync(file, { force: true }); } catch { /* still go ahead */ }
  log("RELINK file found — sending you a link code");
  const send = dm || (async (text) => (await import("../lib/helpers.js")).dmOwner(sock, text));
  const go = start || (await import("../lib/relink.js")).startRelink;
  setTimeout(() => {
    void Promise.resolve(go({ sock, manual: true, dm: send })).catch((e) => log("re-link failed:", e.message));
  }, delayMs).unref?.();
  return true;
}

/** For .session. */
export function autoRestartStatus(root = rootDir(), env = process.env) {
  const st = sessionState(root);
  return {
    everyHours: num(env.RF_AUTO_RESTART_HOURS, 12), deafMinutes: num(env.RF_DEAF_MINUTES, 90),
    uptimeMs: Date.now() - BOOT_AT, last: st.lastAutoRestart || null, count: st.autoRestarts || 0,
  };
}

export function _resetForTests() { clearInterval(A.timer); Object.assign(A, { lastInboundAt: Date.now(), timer: null, restarting: false, lastCheckAt: 0, pausedMs: 0 }); }
