// Self re-link: moves this bot to a fresh link of the same WhatsApp account
// using a pairing code, so you never have to make a new SESSION_ID.
//
// The old link can still SEND (that's the "online but deaf" break), so the code
// is DMed to you through it. The new link is built in session-relink/ and the
// live session is only swapped after WhatsApp confirms the new device. Then
// the old device is removed from Linked devices and PM2 restarts into the new
// link. If no code is entered, nothing changes.
import fs from "fs";
import path from "path";
import { rootDir, accountOf, markDead, isLinked, pairingSocketOptions, adoptSession, updateState } from "./session-guard.js";
import { useSafeMultiFileAuthState, liveAuthStore } from "./auth-state.js";

const SILENT = { level: "silent", child() { return SILENT; }, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); });
const log = (...a) => console.log("[RF-RELINK]", ...a);
export const prettyCode = (code) => String(code).match(/.{1,4}/g)?.join("-") || String(code);

let running = null;
export const relinkRunning = () => Boolean(running);
/** Start a re-link unless one is already going (returns the running one). */
export function startRelink(opts) {
  if (running) return running;
  running = relinkByCode(opts).finally(() => { running = null; });
  return running;
}

function codeText(code, n, total, { reason, manual }) {
  const c = prettyCode(code);
  const why = manual
    ? "Here's your code to move me to a fresh link."
    : `I still can't read your messages (${reason || "my encryption session with your phone broke"}), even after repairing keys and restarting. Link me again. No session ID needed.`;
  return `🔗 *Re-link code: ${c}*\n\n${why}\n` +
    `1. WhatsApp → ⋮ / Settings → *Linked devices* → *Link a device*\n` +
    `2. Tap *Link with phone number instead*\n` +
    `3. Enter *${c}*\n\n` +
    `_Valid about 2 minutes (code ${n}/${total}); a new one follows if it runs out. I switch over by myself once it's linked._`;
}

/** One pairing socket: ask for a code, wait for the phone, wait for the first login. */
function pairOnce({ auth, number, makeWASocket, pairing, waitMs, onCode }) {
  return new Promise((resolve) => {
    let sock = null, done = false, asked = false, paired = false, timer = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock?.end?.(undefined); } catch { /* already closed */ }
      resolve({ ...r, codeSent: asked, linked: isLinked(auth.state.creds) });
    };
    const arm = (ms) => { clearTimeout(timer); timer = setTimeout(() => finish({ expired: true }), ms); timer.unref?.(); };
    arm(waitMs);
    const connect = () => {
      sock = makeWASocket({ auth: auth.state, logger: SILENT, printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false, ...pairing });
      sock.ev.on("creds.update", () => { void auth.saveCreds(); });
      sock.ev.on("connection.update", (u) => {
        if (done) return;
        if (u.isNewLogin && !paired) { paired = true; arm(60000); } // code accepted; give the first login time
        if (u.qr && !asked && !paired) {
          asked = true;
          Promise.resolve()
            .then(() => sock.requestPairingCode(number))
            .then((code) => onCode(code))
            .catch((e) => finish({ error: e.message }));
        }
        if (u.connection === "open" && (paired || isLinked(auth.state.creds))) {
          void auth.flush().finally(() => finish({}));
          return;
        }
        if (u.connection === "close") {
          const status = u.lastDisconnect?.error?.output?.statusCode;
          if (paired || status === 515) { connect(); return; } // after pair-success WhatsApp wants a fresh connection
          finish({ status, fatal: status === 401 || status === 403 });
        }
      });
    };
    connect();
  });
}

/**
 * @param {object} o  sock/state: the live (old) link · dm(text): message to you
 *   through it · manual: you asked (.session relink) · codes: how many codes
 *   to send before giving up · deps (tests): baileys, makeWASocket, pairingOptions
 */
export async function relinkByCode({ sock, state, root = rootDir(), reason, manual = false, dm, exit = (c) => process.exit(c), deps = {}, codes = 3, codeWaitMs = 150000 }) {
  const B = deps.baileys || (await import("@whiskeysockets/baileys"));
  const makeWASocket = deps.makeWASocket || B.makeWASocket || B.default;
  const oldCreds = state?.creds || sock?.authState?.creds;
  const number = accountOf(oldCreds) || String(sock?.user?.id || "").split(":")[0].split("@")[0];
  if (!/^\d{8,15}$/.test(number)) throw new Error("couldn't tell this bot's WhatsApp number");
  const staging = path.join(root, "session-relink");
  const pairing = await (deps.pairingOptions || pairingSocketOptions)();
  log(`re-linking +${number} with a pairing code (${manual ? "asked" : reason || "can't decrypt"})`);

  let sentAny = false;
  for (let n = 1; n <= codes; n++) {
    fs.rmSync(staging, { recursive: true, force: true });
    const auth = await useSafeMultiFileAuthState(staging, { staging: true, baileys: B });
    const r = await pairOnce({
      auth, number, makeWASocket, pairing, waitMs: codeWaitMs,
      onCode: (code) => { log(`code ${n}/${codes} sent to your own chat`); return dm(codeText(code, n, codes, { reason, manual })); },
    });
    if (r.linked) {
      await auth.flush();
      await dm("✅ *Linked.* Switching to the new link. Back in a few seconds.").catch(() => {});
      // The old link's logout must not retire the NEW session (session guard checks this).
      globalThis.__rfRelinking = { at: Date.now() };
      try { markDead(oldCreds, root); } catch (e) { log("couldn't retire the old link:", e.message); }
      liveAuthStore()?.close?.("re-linked"); // the old link must never write again
      try { await Promise.race([Promise.resolve().then(() => sock?.logout?.("re-linked")), sleep(8000)]); } catch { /* removing the old device is best effort */ }
      auth.close("adopted");
      adoptSession(staging, { root, label: "relinked" });
      const t = Date.now();
      updateState({ source: "relink", relinkedAt: t, decrypt: { step: 0, at: t, fixedAt: t, fixedBy: "re-link" } }, root);
      log("switched to the new link — restarting into it");
      globalThis.__rfExitReason = "switching to the new link";
      setTimeout(() => exit(1), 500).unref?.();
      return { ok: true };
    }
    auth.close("attempt over");
    sentAny = sentAny || r.codeSent;
    if (r.error || r.fatal) {
      log(`pairing failed: ${r.error || `status ${r.status}`}`);
      await dm(`❌ *Re-link failed:* ${r.error || `WhatsApp closed the link request (status ${r.status})`}. If you already have 4 linked devices, remove one under Linked devices, then restart me from the panel for a new code.`).catch(() => {});
      fs.rmSync(staging, { recursive: true, force: true });
      return { ok: false, reason: r.error || `status ${r.status}` };
    }
  }
  fs.rmSync(staging, { recursive: true, force: true });
  if (!sentAny) {
    log("couldn't reach WhatsApp to get a link code");
    await dm("❌ *Re-link:* I couldn't reach WhatsApp to get a link code. Restart me from the panel to try again.").catch(() => {});
    return { ok: false, reason: "couldn't reach WhatsApp" };
  }
  log("no code was entered");
  await dm(manual
    ? "⌛ No code was entered, so I'm staying on the current link. Send *.session relink* again when you're ready."
    : "⌛ No code was entered, so I'm still on the old link and still can't read you. Restart me from the panel when you're ready and I'll send a fresh code.").catch(() => {});
  return { ok: false, reason: "no code entered" };
}
