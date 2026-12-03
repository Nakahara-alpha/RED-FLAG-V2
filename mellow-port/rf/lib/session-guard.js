// RED FLAG session guard — a sturdier replacement for Mellow's lib/session.js.
//
// Stamped into Mellow's index.js by rf/patch.mjs (RF-PATCH:session /
// RF-PATCH:session-guard). Mellow's loader fetches creds.json from one gist
// account with no retry, re-downloads the ORIGINAL creds over a corrupted local
// session (stale identity → "Waiting for this message"), runs `npm stop` on any
// boot error (bot stays dead), and idles forever after a logout. This module:
//
//   1. Uses the local session if it is valid — never overwrites a working one.
//   2. Keeps rolling snapshots of the WHOLE session folder (taken only while
//      connected = known-good) and restores the newest one if creds.json is
//      missing or corrupt, before ever touching SESSION_ID.
//   3. Imports SESSION_ID with retries from many shapes: our self-contained
//      `RF~…` string (no third party at all), a gist id/URL from any account,
//      `Prefix~id`, or base64 creds.
//   4. Remembers logged-out sessions and never re-imports them.
//   5. Falls back to a pairing code (PAIRING_NUMBER) when there is nothing
//      usable, and never stops PM2 — a failed boot waits, then restarts.
//   6. Stops a copy that keeps getting "connection replaced" (two bots on one
//      session corrupt it for everyone).
//   7. Starts the decrypt watchdog (rf/services/decrypt-watch.js) on every
//      socket, and lets a self re-link (rf/lib/relink.js) swap sessions.
//   8. Makes every socket finish WhatsApp's offline catch-up
//      (rf/services/offline-sync.js) — without it a backlog over 100 left the
//      bot deaf until the session was renewed.
import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { attachOfflineSync } from "../services/offline-sync.js";
import { startBlackbox } from "../services/blackbox.js";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const rootDir = () => process.env.RF_SESSION_ROOT || DEFAULT_ROOT;
const sessionDir = (root = rootDir()) => path.join(root, "session");
const backupDir = (root = rootDir()) => path.join(root, "session-backups");
const KEEP_SNAPSHOTS = 3;
const REPLACED_PAUSE_MS = 15 * 60 * 1000;
const SNAPSHOT_EVERY_MS = 30 * 60 * 1000;
const DEFAULT_GIST_OWNER = "DemmyJay-99"; // Mellow's session generator account
const log = (...a) => console.log("[RF-SESSION]", ...a);
const warn = (...a) => console.error("[RF-SESSION]", ...a);

// ── validation ───────────────────────────────────────────────────────────────
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._+=@-]*\.json$/;
export const safeFileName = (name) => SAFE_FILE.test(String(name || "")) && !String(name).includes("..");

/**
 * Linked = WhatsApp confirmed this device. requestPairingCode() writes a
 * placeholder `me` before the code is entered, so `me` alone is NOT proof:
 * a confirmed link also carries `account` (pair-success) or `registered`.
 */
export const isLinked = (creds) => Boolean(creds?.me?.id && (creds.account || creds.registered));

/** Parse + check a creds.json text. Returns { ok, creds, reason }. */
export function checkCreds(text) {
  let creds;
  try { creds = typeof text === "string" ? JSON.parse(text) : text; } catch { return { ok: false, reason: "creds.json is not valid JSON (corrupted)" }; }
  if (!creds || typeof creds !== "object") return { ok: false, reason: "creds.json is empty" };
  for (const k of ["noiseKey", "signedIdentityKey", "signedPreKey"]) if (!creds[k]) return { ok: false, reason: `creds.json is missing ${k}`, creds };
  if (!isLinked(creds)) return { ok: false, reason: "session never finished linking", creds, unregistered: true };
  return { ok: true, creds };
}

/** Stable identity of a linked device (changes whenever the device is re-linked). */
export function fingerprint(creds) {
  const basis = JSON.stringify([creds?.me?.id?.split(":")[0], creds?.registrationId, creds?.signedIdentityKey?.public ?? creds?.signedIdentityKey]);
  return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 24);
}
export const accountOf = (creds) => String(creds?.me?.id || "").split(":")[0].split("@")[0];

function inspectDir(dir) {
  const credsPath = path.join(dir, "creds.json");
  if (!fs.existsSync(dir)) return { exists: false, ok: false, reason: "no session folder" };
  if (!fs.existsSync(credsPath)) return { exists: fs.readdirSync(dir).length > 0, ok: false, reason: "no creds.json" };
  return { exists: true, ...checkCreds(fs.readFileSync(credsPath, "utf8")) };
}

// session-backups/ holds live credentials: create it private and git-ignored
// (Mellow's .gitignore only covers *session), so a stray `git add -A` can't leak it.
function ensureBackupDir(root) {
  const dir = backupDir(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = path.join(dir, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n", { mode: 0o600 });
  return dir;
}

// ── small persistent state ───────────────────────────────────────────────────
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } }
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (path.basename(path.dirname(file)) === "session-backups") ensureBackupDir(path.dirname(path.dirname(file)));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const deadFile = (root) => path.join(backupDir(root), "logged-out.json");
const stateFile = (root) => path.join(backupDir(root), "state.json");
export const deadList = (root = rootDir()) => readJson(deadFile(root), []);
export const isDead = (creds, root = rootDir()) => deadList(root).some((d) => d.fp === fingerprint(creds));
export function markDead(creds, root = rootDir()) {
  const list = deadList(root).filter((d) => d.fp !== fingerprint(creds));
  list.push({ fp: fingerprint(creds), account: accountOf(creds), at: Date.now() });
  writeJsonAtomic(deadFile(root), list.slice(-20));
}
export const sessionState = (root = rootDir()) => readJson(stateFile(root), {});
export function updateState(patch, root = rootDir()) {
  try { writeJsonAtomic(stateFile(root), { ...sessionState(root), ...patch }); } catch (e) { warn("state not saved:", e.message); }
}

// ── folder helpers ───────────────────────────────────────────────────────────
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
function moveAside(dir, label, root) {
  if (!fs.existsSync(dir)) return null;
  const dest = path.join(ensureBackupDir(root), `${label}-${stamp()}`);
  fs.renameSync(dir, dest);
  // Keep only the 3 newest of each kind of retired folder.
  const kind = fs.readdirSync(backupDir(root)).filter((n) => n.startsWith(`${label}-`)).sort();
  for (const old of kind.slice(0, -3)) fs.rmSync(path.join(backupDir(root), old), { recursive: true, force: true });
  return dest;
}
function writeSessionFiles(files, root) {
  const dir = sessionDir(root);
  const tmp = `${dir}.incoming-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) {
    if (!safeFileName(name)) continue;
    fs.writeFileSync(path.join(tmp, name), text, { mode: 0o600 });
  }
  if (fs.existsSync(dir)) moveAside(dir, "replaced", root); // never mix two identities' keys
  fs.renameSync(tmp, dir);
}

// ── snapshots (full session folder, known-good only) ─────────────────────────
const snapshotsRoot = (root) => path.join(backupDir(root), "snapshots");
export function listSnapshots(root = rootDir()) {
  const base = snapshotsRoot(root);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base).filter((n) => !n.endsWith(".tmp")).sort().reverse().map((n) => path.join(base, n));
}
/** Copy the live session folder into a new snapshot (atomic); prune old ones. */
export function snapshot(root = rootDir()) {
  const src = sessionDir(root);
  const checked = inspectDir(src);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  if (isDead(checked.creds, root)) return { ok: false, reason: "session is logged out" };
  ensureBackupDir(root);
  const base = snapshotsRoot(root);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const name = `${stamp()}-${accountOf(checked.creds)}`;
  const tmp = path.join(base, `${name}.tmp`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { mode: 0o700 });
  let files = 0, skipped = 0;
  for (const f of fs.readdirSync(src)) {
    if (!safeFileName(f)) continue;
    const text = fs.readFileSync(path.join(src, f), "utf8");
    // Baileys writes files non-atomically; never preserve a half-written one.
    try { JSON.parse(text); } catch { skipped++; continue; }
    fs.writeFileSync(path.join(tmp, f), text, { mode: 0o600 });
    files++;
  }
  if (!checkCreds(fs.readFileSync(path.join(tmp, "creds.json"), "utf8")).ok) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { ok: false, reason: "creds changed while copying" };
  }
  fs.renameSync(tmp, path.join(base, name));
  for (const old of listSnapshots(root).slice(KEEP_SNAPSHOTS)) fs.rmSync(old, { recursive: true, force: true });
  updateState({ lastSnapshotAt: Date.now(), account: accountOf(checked.creds) }, root);
  return { ok: true, files, skipped, path: path.join(base, name) };
}
/** Swap a fully linked session folder in as the live one (self re-link). */
export function adoptSession(fromDir, { root = rootDir(), label = "relinked" } = {}) {
  const checked = inspectDir(fromDir);
  if (!checked.ok) throw new Error(`the new link isn't usable: ${checked.reason}`);
  const dir = sessionDir(root);
  if (fs.existsSync(dir)) moveAside(dir, label, root);
  fs.renameSync(fromDir, dir);
  return checked.creds;
}
function restoreNewestSnapshot(root) {
  for (const snap of listSnapshots(root)) {
    const checked = inspectDir(snap);
    if (!checked.ok || isDead(checked.creds, root)) continue;
    const files = {};
    for (const f of fs.readdirSync(snap)) if (safeFileName(f)) files[f] = fs.readFileSync(path.join(snap, f), "utf8");
    writeSessionFiles(files, root);
    return { ok: true, from: path.basename(snap), creds: checked.creds };
  }
  return { ok: false };
}

// ── SESSION_ID shapes ────────────────────────────────────────────────────────
/** Our own self-contained session ID: RF~ + base64url(gzip(JSON)). */
export function encodeSessionId(files) {
  // The outgoing brand scrub rewrites the word "mellow"; make sure the ID can
  // never contain it (re-roll a padding field until clean) so it can't be mangled.
  for (let n = 0; ; n++) {
    const json = JSON.stringify({ v: 1, n, files });
    const id = `RF~${zlib.gzipSync(Buffer.from(json, "utf8"), { level: 9 }).toString("base64url")}`;
    if (!/mellow/i.test(id)) return id;
  }
}
export function decodeSessionId(id) {
  const body = String(id).trim().replace(/^RF~/, "");
  const data = JSON.parse(zlib.gunzipSync(Buffer.from(body, "base64url")).toString("utf8"));
  if (data?.v !== 1 || typeof data.files?.["creds.json"] !== "string") throw new Error("not a RED FLAG session ID");
  return data.files;
}
/** Classify a SESSION_ID value. */
export function parseSessionId(raw) {
  const s = String(raw || "").trim();
  if (!s) return { kind: "none" };
  if (/^RF~/.test(s)) return { kind: "rf", value: s };
  const url = s.match(/gist\.github(?:usercontent)?\.com\/([^/\s]+)\/([0-9a-f]{20,40})/i);
  if (url) return { kind: "gist", owner: url[1], id: url[2] };
  const bare = s.replace(/^[A-Za-z][\w-]{0,24}[~!:_]/, "");
  if (/^[0-9a-f]{20,40}$/i.test(bare)) return { kind: "gist", owner: null, id: bare };
  for (const candidate of [s, bare]) {
    try {
      let buf = Buffer.from(candidate, "base64");
      if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
      const text = buf.toString("utf8");
      if (checkCreds(text).creds) return { kind: "creds", text };
    } catch { /* not this shape */ }
  }
  return { kind: "unknown" };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchWithRetry(url, { fetchFn = globalThis.fetch, attempts = 4, json = false, headers = {}, delays = [2000, 5000, 10000] } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchFn(url, { headers: { "user-agent": "red-flag-session", ...headers }, signal: AbortSignal.timeout(15000) });
      if (res.status === 404) { const e = new Error("not found (404)"); e.permanent = true; throw e; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return json ? await res.json() : await res.text();
    } catch (e) {
      last = e;
      if (e.permanent) break;
      if (i < attempts - 1) await sleep(delays[i] ?? delays[delays.length - 1] ?? 10000);
    }
  }
  throw last;
}

/** Download session files from a gist (any account). */
export async function fetchGist({ id, owner }, opts = {}) {
  const errors = [];
  try {
    const gist = await fetchWithRetry(`https://api.github.com/gists/${id}`, { ...opts, json: true, headers: { accept: "application/vnd.github+json" } });
    const files = {};
    for (const [name, f] of Object.entries(gist?.files || {})) {
      if (!safeFileName(name)) continue;
      files[name] = f.truncated && f.raw_url ? await fetchWithRetry(f.raw_url, opts) : f.content;
    }
    if (!files["creds.json"]) {
      const only = Object.entries(files).find(([, text]) => checkCreds(text).creds);
      if (only) { files["creds.json"] = only[1]; if (only[0] !== "creds.json") delete files[only[0]]; }
    }
    if (files["creds.json"]) return files;
    errors.push("gist has no creds.json");
  } catch (e) { errors.push(`api: ${e.message}`); }
  for (const who of [...new Set([owner, process.env.SESSION_GIST_OWNER, DEFAULT_GIST_OWNER].filter(Boolean))]) {
    try { return { "creds.json": await fetchWithRetry(`https://gist.githubusercontent.com/${who}/${id}/raw/creds.json`, opts) }; }
    catch (e) { errors.push(`${who}: ${e.message}`); }
  }
  const err = new Error(`couldn't download SESSION_ID (${errors.join("; ")})`);
  err.transient = !errors.every((x) => /404|no creds/.test(x));
  throw err;
}

function ownerMismatch(creds) {
  const owners = String(process.env.OWNER_NUMBER || "").split(",").map((s) => s.replace(/\D/g, "")).filter(Boolean);
  return owners.length && !owners.includes(accountOf(creds));
}

// ── boot ─────────────────────────────────────────────────────────────────────
/**
 * Make sure ./session holds something usable. Never throws.
 * Returns { ok:true, source:'local'|'snapshot'|'session-id'|'pairing' } or
 *         { ok:false, reason, retryMs } — the caller waits, then restarts.
 */
export async function prepareSession(sessionID = process.env.SESSION_ID, { root = rootDir(), fetchFn, delays, fetchVersion } = {}) {
  globalThis.__rfPairing = null; // socket overrides apply to pairing sockets only
  try {
    ensureBackupDir(root);
    const paused = Number(sessionState(root).pausedUntil || 0) - Date.now();
    if (paused > 0) {
      return { ok: false, reason: `standing down: ${sessionState(root).pauseReason || "paused"} (stop the other bot using this session)`, retryMs: paused };
    }
    const dir = sessionDir(root);
    const local = inspectDir(dir);

    if (local.ok && !isDead(local.creds, root)) {
      log(`using the saved session for +${accountOf(local.creds)}`);
      return { ok: true, source: "local" };
    }
    if (local.ok) { moveAside(dir, "logged-out", root); warn("the saved session was logged out by WhatsApp — retired it"); }
    else if (local.unregistered) fs.rmSync(dir, { recursive: true, force: true }); // half-finished pairing
    else if (local.exists) { const where = moveAside(dir, "corrupt", root); warn(`saved session unusable (${local.reason}) — moved to ${path.basename(where)}`); }

    const restored = restoreNewestSnapshot(root);
    if (restored.ok) {
      log(`restored the full session for +${accountOf(restored.creds)} from snapshot ${restored.from}`);
      updateState({ source: "snapshot", restoredAt: Date.now() }, root);
      return { ok: true, source: "snapshot" };
    }

    const parsed = parseSessionId(sessionID);
    if (parsed.kind !== "none") {
      let files;
      try {
        if (parsed.kind === "rf") files = decodeSessionId(parsed.value);
        else if (parsed.kind === "creds") files = { "creds.json": parsed.text };
        else if (parsed.kind === "gist") files = await fetchGist(parsed, { fetchFn, delays });
        else throw new Error("SESSION_ID isn't a format I know (RF~…, a gist id/URL, or base64 creds)");
      } catch (e) {
        if (e.transient) return { ok: false, reason: e.message, retryMs: 60000 };
        files = null;
        warn(e.message);
      }
      if (files) {
        const checked = checkCreds(files["creds.json"]);
        if (!checked.ok) warn(`SESSION_ID is unusable: ${checked.reason}`);
        else if (isDead(checked.creds, root)) warn("SESSION_ID belongs to a session WhatsApp already logged out — generate a new one");
        else if (ownerMismatch(checked.creds)) warn(`SESSION_ID is for +${accountOf(checked.creds)}, not OWNER_NUMBER — refusing it`);
        else {
          writeSessionFiles(files, root);
          log(`imported SESSION_ID (${parsed.kind}) for +${accountOf(checked.creds)}`);
          updateState({ source: `session-id:${parsed.kind}`, importedAt: Date.now() }, root);
          return { ok: true, source: "session-id" };
        }
      }
    }

    const pairNumber = String(process.env.PAIRING_NUMBER || "").replace(/\D/g, "");
    if (pairNumber) {
      if (pairNumber.startsWith("0") || pairNumber.length < 10 || pairNumber.length > 15) {
        return { ok: false, retryMs: 5 * 60 * 1000, reason: `PAIRING_NUMBER "${process.env.PAIRING_NUMBER}" must be the full international number of the phone you'll link from (e.g. 2348012345678 — country code, no leading 0, no +)` };
      }
      globalThis.__rfPairing = await pairingSocketOptions({ fetchVersion });
      log(`no usable session — will link with a pairing code for +${pairNumber} as ${globalThis.__rfPairing.browser[1]} (${globalThis.__rfPairing.browser[0]})` +
        (globalThis.__rfPairing.version ? `, WhatsApp Web ${globalThis.__rfPairing.version.join(".")}` : ""));
      return { ok: true, source: "pairing" };
    }
    return {
      ok: false, retryMs: 5 * 60 * 1000,
      reason: "no usable session. Put a fresh SESSION_ID in config.env, or set PAIRING_NUMBER=<your number> to link with a code, then restart.",
    };
  } catch (e) {
    return { ok: false, reason: `session check crashed: ${e.message}`, retryMs: 60000 };
  }
}

// WhatsApp is strict about the companion identity when LINKING. Mellow pairs
// as Browsers.android("Mellow") = an "other web client" called "Android
// (Mellow)", a common cause of "Couldn't link device". Pair as a normal desktop
// Chrome (PAIRING_BROWSER=chrome|safari|edge|firefox) with WhatsApp Web's
// current version. Stamped into Mellow's socket options by RF-PATCH:socket-health.
const PAIR_BROWSERS = { chrome: ["Mac OS", "Chrome", "14.4.1"], safari: ["Mac OS", "Safari", "14.4.1"], edge: ["Windows", "Edge", "10.0.22631"], firefox: ["Ubuntu", "Firefox", "22.04.4"] };
export async function pairingSocketOptions({ fetchVersion } = {}) {
  const browser = PAIR_BROWSERS[String(process.env.PAIRING_BROWSER || "chrome").toLowerCase()] || PAIR_BROWSERS.chrome;
  const out = { browser };
  try {
    const getVersion = fetchVersion || (async () => (await import("@whiskeysockets/baileys")).fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) }));
    const latest = await Promise.race([getVersion(), new Promise((r) => { setTimeout(() => r(null), 12000).unref?.(); })]);
    if (Array.isArray(latest?.version) && latest.version.length === 3 && latest.version.every(Number.isFinite)) out.version = latest.version;
  } catch { /* keep Baileys' bundled version */ }
  return out;
}

/** Log why boot can't continue, then exit(1) so PM2 retries later (never `npm stop`). */
export function waitAndExit(result, { exit = (c) => process.exit(c) } = {}) {
  const ms = result?.retryMs || 60000;
  warn(`${result?.reason || "session not ready"} — retrying in ${Math.round(ms / 1000)}s`);
  globalThis.__rfExitReason = `session not ready: ${result?.reason || "unknown"}`;
  return new Promise(() => { setTimeout(() => exit(1), ms); });
}

// ── live socket ──────────────────────────────────────────────────────────────
let snapshotTimer = null;
const replaced = [];
let pairingRequested = null;

/** Attach to each new socket (called right after Mellow wires creds.update). */
export function attachSessionGuard(sock, state, { root = rootDir(), exit = (c) => process.exit(c) } = {}) {
  // Finish WhatsApp's offline catch-up properly (the "online but deaf" fix);
  // must be wired before the socket connects.
  try { attachOfflineSync(sock); } catch (e) { warn("offline catch-up fix not attached:", e.message); }
  // Flight recorder: minute-by-minute memory + what's running, so a stopped
  // server leaves evidence (rf/services/blackbox.js). Starts once per process.
  try { startBlackbox(); } catch (e) { warn("flight recorder not started:", e.message); }
  const pairNumber = String(process.env.PAIRING_NUMBER || "").replace(/\D/g, "");
  const askCode = async () => {
    if (pairingRequested === sock || isLinked(state?.creds) || !pairNumber) return;
    pairingRequested = sock;
    try {
      const code = await sock.requestPairingCode(pairNumber);
      const pretty = String(code).match(/.{1,4}/g)?.join("-") || code;
      log("══════════════════════════════════════");
      log(`PAIRING CODE for +${pairNumber}:  ${pretty}`);
      log(`Enter it on the phone whose WhatsApp number is +${pairNumber}, within ~2 minutes:`);
      log("WhatsApp → Linked devices → Link a device → Link with phone number instead");
      log("(An expired code is replaced automatically — always use the newest one.)");
      log("══════════════════════════════════════");
    } catch (e) { warn(`couldn't get a pairing code: ${e.message}`); pairingRequested = null; }
  };
  if (!isLinked(state?.creds) && pairNumber) setTimeout(() => { void askCode(); }, 4000).unref?.();
  // Notice (and repair) messages from your own phone that can't be decrypted:
  // the "online, but doesn't see my commands" break.
  void import("../services/decrypt-watch.js")
    .then((m) => m.watchDecryption(sock, state))
    .catch((e) => warn("decrypt watchdog not attached:", e.message));

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) void askCode();
    if (connection === "open") {
      updateState({ lastOpenAt: Date.now() }, root);
      const first = snapshot(root);
      if (first.ok) log(`session snapshot saved (${first.files} files)`);
      if (!snapshotTimer) {
        snapshotTimer = setInterval(() => { try { snapshot(root); } catch (e) { warn("snapshot failed:", e.message); } }, SNAPSHOT_EVERY_MS);
        snapshotTimer.unref?.();
      }
      return;
    }
    if (connection !== "close") return;
    const status = lastDisconnect?.error?.output?.statusCode;
    if (status === 401 && globalThis.__rfRelinking) {
      log("the old link was removed after the re-link; the new one takes over on restart");
      return;
    }
    if (status === 401) {
      // Logged out. Mellow would idle forever; retire it so a restart can't re-use it.
      const creds = state?.creds;
      if (isLinked(creds)) {
        try { markDead(creds, root); moveAside(sessionDir(root), "logged-out", root); } catch (e) { warn("couldn't retire session:", e.message); }
        warn("WhatsApp logged this bot out. The session was retired; restarting to re-link (needs a new SESSION_ID or PAIRING_NUMBER).");
      }
      globalThis.__rfExitReason = "WhatsApp logged this device out";
      setTimeout(() => exit(1), 1500);
    } else if (status === 440) {
      const now = Date.now();
      replaced.push(now);
      while (replaced.length && now - replaced[0] > 10 * 60 * 1000) replaced.shift();
      if (replaced.length >= 4 && process.env.RF_REPLACED_STOP !== "0") {
        // PM2 restarts on any exit code, so record a pause the next boot honours.
        updateState({ pausedUntil: Date.now() + REPLACED_PAUSE_MS, pauseReason: "connection replaced by another copy" }, root);
        warn("this session keeps getting replaced: another bot is running with the SAME session. Standing down for 15 minutes so the two don't corrupt it — stop the other copy.");
        globalThis.__rfExitReason = "another copy of the bot kept taking over the session";
        setTimeout(() => exit(1), 500);
      }
    }
  });
}

/** Files that make up an exportable RF~ session ID (creds + app-state keys). */
export function exportFiles(root = rootDir()) {
  const dir = sessionDir(root);
  const checked = inspectDir(dir);
  if (!checked.ok) throw new Error(checked.reason);
  const files = { "creds.json": fs.readFileSync(path.join(dir, "creds.json"), "utf8") };
  for (const f of fs.readdirSync(dir)) {
    if (!/^app-state-sync-key-.*\.json$/.test(f) || !safeFileName(f)) continue;
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    try { JSON.parse(text); files[f] = text; } catch { /* skip half-written */ }
  }
  return { files, creds: checked.creds };
}

/** Status for the .session command. */
export function sessionStatus(root = rootDir()) {
  const live = inspectDir(sessionDir(root));
  const snaps = listSnapshots(root);
  return {
    ok: live.ok, reason: live.reason, account: live.creds ? accountOf(live.creds) : null,
    state: sessionState(root), snapshots: snaps.length,
    newestSnapshot: snaps[0] ? path.basename(snaps[0]) : null,
    sessionIdKind: parseSessionId(process.env.SESSION_ID).kind,
    pairing: Boolean(String(process.env.PAIRING_NUMBER || "").replace(/\D/g, "")),
    loggedOut: deadList(root).length,
  };
}
