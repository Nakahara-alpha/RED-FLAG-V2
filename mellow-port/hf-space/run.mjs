// RED FLAG on a Hugging Face Space (Docker, free cpu-basic).
//
// A Space's disk is wiped on every restart, so everything that matters lives
// in a Storage Bucket mounted at /data (Space settings → Volumes):
//   • on boot: restore the WhatsApp session, its snapshots, the RED FLAG and
//     Mellow databases, Mellow's settings, pins and the flight recorder;
//   • while running: copy changed files back every 3 min (databases through
//     SQLite's online backup, every 15 min / store hourly), and once more on
//     shutdown;
//   • the console is also written to /data/logs/console.log so it can be read
//     from outside (the pairing code shows up there too).
// It also serves the small web page a Space must answer on port 7860, and
// visits that page every few hours so the free Space never counts as idle.
// The bot itself runs under pm2-runtime, which restarts it whenever it exits
// (RED FLAG's own restarts rely on that).
import { spawn, execSync } from "child_process";
import fs from "fs";
import path from "path";
import http from "http";
import { createRequire } from "module";
import crypto from "crypto";

const APP = process.env.RF_APP_DIR || "/home/node/app/mellow-md";
const DATA = process.env.RF_DATA_DIR || "/data";
const STATE = path.join(DATA, "state");
const LOGS = path.join(DATA, "logs");
const PORT = Number(process.env.PORT || 7860);
const MIN = 60000;
const BOT_CMD = process.env.RF_BOT_CMD || "node_modules/.bin/pm2-runtime start index.js --name mellow";
const started = Date.now();
const log = (...a) => console.log("[RF-SPACE]", ...a);

// What survives restarts (paths relative to the bot folder).
const DIRS = ["session", "session-backups", "rf/data/pins", "rf/data/media"];
const FILES = ["config.env", "rf/data/blackbox.log", "data/sudo.json", "data/perms.json", "data/group.json", "data/status.json"];
const DBS = [{ rel: "rf/db/redflag.db", everyMs: 15 * MIN }, { rel: "data/store.db", everyMs: 60 * MIN }];

let persistent = false;
try {
  fs.mkdirSync(STATE, { recursive: true });
  fs.mkdirSync(LOGS, { recursive: true });
  fs.writeFileSync(path.join(DATA, ".rf-write-test"), String(Date.now()));
  persistent = true;
} catch (e) {
  log(`no writable bucket at ${DATA} (${e.code || e.message}) — running WITHOUT persistence: the session and data are lost on every restart. Attach a Storage Bucket at ${DATA} in the Space settings.`);
}

// ── restore ──────────────────────────────────────────────────────────────────
// Putting a NEW SESSION_ID in the Space secrets means "use this one": the
// saved session would otherwise win, because a working local session is
// always preferred over SESSION_ID. Same SESSION_ID as before → keep the save.
const SESSION_DIRS = new Set(["session", "session-backups"]);
function sessionIdChanged() {
  const id = String(process.env.SESSION_ID || "").trim();
  if (!id) return false;
  const hash = crypto.createHash("sha256").update(id).digest("hex");
  const file = path.join(STATE, ".session-id");
  let before = null;
  try { before = fs.readFileSync(file, "utf8").trim(); } catch { /* first boot */ }
  fs.writeFileSync(file, hash);
  return before !== null && before !== hash;
}
function restore() {
  if (!persistent) return;
  const fresh = sessionIdChanged();
  if (fresh) log("SESSION_ID changed — starting from the new one instead of the saved session");
  let n = 0;
  for (const rel of [...DIRS, ...FILES, ...DBS.map((d) => d.rel)]) {
    if (fresh && SESSION_DIRS.has(rel)) continue;
    const src = path.join(STATE, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(APP, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (fs.statSync(src).isDirectory()) fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true, force: true });
    n++;
  }
  log(n ? `restored ${n} saved item(s) from the bucket` : "nothing saved yet — fresh start");
}

// ── sync (changed files only) ────────────────────────────────────────────────
const seen = new Map(); // dest path → "size:mtime" of what we last copied
function copyIfChanged(src, dst) {
  let st;
  try { st = fs.statSync(src); } catch { return 0; }
  const sig = `${st.size}:${st.mtimeMs}`;
  if (seen.get(dst) === sig) return 0;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  seen.set(dst, sig);
  return 1;
}
function mirrorDir(rel) {
  const src = path.join(APP, rel), dst = path.join(STATE, rel);
  if (!fs.existsSync(src)) return 0;
  let n = 0;
  const walk = (s, d) => {
    const names = new Set(fs.readdirSync(s));
    for (const name of names) {
      if (name.endsWith(".tmp") || name.endsWith(".rf-tmp")) continue;
      const sp = path.join(s, name), dp = path.join(d, name);
      if (fs.statSync(sp).isDirectory()) walk(sp, dp);
      else n += copyIfChanged(sp, dp);
    }
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      if (names.has(name)) continue;
      fs.rmSync(path.join(d, name), { recursive: true, force: true });
      seen.delete(path.join(d, name));
      n++;
    }
  };
  walk(src, dst);
  return n;
}
let Database = null;
function sqlite() {
  if (Database) return Database;
  try { Database = createRequire(path.join(APP, "package.json"))("better-sqlite3"); } catch { Database = false; }
  return Database;
}
const lastDb = new Map();
async function backupDbs(force = false) {
  const Db = sqlite();
  let n = 0;
  for (const { rel, everyMs } of DBS) {
    const src = path.join(APP, rel);
    if (!fs.existsSync(src) || (!force && Date.now() - (lastDb.get(rel) || 0) < everyMs)) continue;
    const tmp = `/tmp/rf-backup-${path.basename(rel)}`;
    try {
      if (Db) {
        const db = new Db(src, { readonly: true, fileMustExist: true });
        try { await db.backup(tmp); } finally { db.close(); }
      } else fs.copyFileSync(src, tmp);
      const dst = path.join(STATE, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(tmp, dst);
      lastDb.set(rel, Date.now());
      n++;
    } catch (e) { log(`couldn't back up ${rel}: ${e.message}`); }
    finally { fs.rmSync(tmp, { force: true }); }
  }
  return n;
}
let syncing = false, lastSyncAt = 0, lastSyncCount = 0;
async function sync({ force = false } = {}) {
  if (!persistent || syncing) return;
  syncing = true;
  try {
    let n = 0;
    for (const rel of DIRS) n += mirrorDir(rel);
    for (const rel of FILES) n += copyIfChanged(path.join(APP, rel), path.join(STATE, rel));
    n += await backupDbs(force);
    lastSyncAt = Date.now(); lastSyncCount = n;
    writeStatus();
  } catch (e) { log(`sync failed: ${e.message}`); }
  finally { syncing = false; }
}

// ── console → bucket ─────────────────────────────────────────────────────────
let buf = "";
let pairing = null; // { code, at } — shown on the web page while linking
function capture(chunk, out) {
  out.write(chunk);
  if (persistent) buf += chunk;
  const m = chunk.match(/PAIRING CODE for \+\d+:\s+([A-Z0-9-]{8,9})/);
  if (m) pairing = { code: m[1], at: Date.now() };
}
function flushLog() {
  if (!persistent || !buf) return;
  const file = path.join(LOGS, "console.log");
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 3 * 1024 * 1024) fs.renameSync(file, path.join(LOGS, "console.1.log"));
    fs.appendFileSync(file, buf);
    buf = "";
  } catch { /* try again next flush */ }
}
let restarts = 0, child = null, stopping = false;
function writeStatus() {
  if (!persistent) return;
  try {
    fs.writeFileSync(path.join(LOGS, "status.json"), JSON.stringify({
      at: new Date().toISOString(), startedAt: new Date(started).toISOString(), botRunning: Boolean(child),
      restarts, lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null, lastSyncCount,
    }, null, 2));
  } catch { /* status is best effort */ }
}

// ── the bot ──────────────────────────────────────────────────────────────────
function prepare() {
  for (const [what, cmd] of [["patches", "node rf/patch.mjs apply"], ["branding", "node rf/branding.mjs"], ["cleanup", "node rf/services/janitor.js"]]) {
    try { execSync(cmd, { cwd: APP, stdio: "inherit", timeout: 120000 }); }
    catch (e) { log(`${what} step failed: ${e.message}`); }
  }
  if (!fs.existsSync(path.join(APP, "config.env"))) fs.writeFileSync(path.join(APP, "config.env"), "");
}
function startBot() {
  log(`starting the bot: ${BOT_CMD}`);
  child = spawn("sh", ["-c", BOT_CMD], { cwd: APP, env: process.env });
  child.stdout.on("data", (d) => capture(String(d), process.stdout));
  child.stderr.on("data", (d) => capture(String(d), process.stderr));
  child.on("exit", (code, sig) => {
    child = null;
    if (stopping) return;
    restarts++;
    log(`bot runner exited (${sig || code}) — starting it again in 10 s`);
    writeStatus();
    setTimeout(startBot, 10000);
  });
}

// ── web page + keep-awake ────────────────────────────────────────────────────
http.createServer((req, res) => {
  const up = Math.round((Date.now() - started) / MIN);
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  if (req.url === "/health") return res.end(JSON.stringify({ ok: true, upMinutes: up, bot: Boolean(child), persistent }));
  let page = `🚩 RED FLAG is running (up ${up} min).\n`;
  if (!persistent) page += "\n⚠️ No storage bucket attached at /data — the WhatsApp link is lost on every restart.\n";
  if (pairing && Date.now() - pairing.at < 3 * MIN) {
    page += `\nPAIRING CODE:  ${pairing.code}\n\nWhatsApp → Linked devices → Link a device → Link with phone number instead.\n` +
      "Refresh this page if it has expired — a new code appears automatically.\n";
  }
  res.end(page);
}).listen(PORT, () => log(`web page on port ${PORT}`));
const selfUrl = process.env.SPACE_HOST ? `https://${process.env.SPACE_HOST}/health` : null;
if (selfUrl) {
  setInterval(() => { fetch(selfUrl, { signal: AbortSignal.timeout(30000) }).catch(() => {}); }, 4 * 60 * MIN).unref();
}

// ── go ───────────────────────────────────────────────────────────────────────
restore();
prepare();
startBot();
setInterval(() => { void sync(); }, 3 * MIN).unref();
setInterval(flushLog, 5000).unref();
setTimeout(() => { void sync({ force: true }); }, 2 * MIN).unref();
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: saving before shutdown`);
    try { child?.kill("SIGINT"); } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 2000));
    await sync({ force: true });
    flushLog();
    process.exit(0);
  });
}
