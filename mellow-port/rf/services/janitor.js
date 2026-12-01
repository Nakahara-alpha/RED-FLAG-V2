// Disk janitor — keeps the server from filling up.
//
// Only ever touches these (never the session, config, pins or Mellow's data):
//   • download / conversion leftovers: Mellow's temp/ (ffmpeg), tmp/download/
//     (gallery-dl), yt-dlp + our partial files in /tmp, old launcher staging dirs
//   • the message store's media copies (tmp/media — what anti-delete re-sends):
//     older than JANITOR_MEDIA_HOURS (12) or over JANITOR_MEDIA_CAP_MB (300)
//   • the view-once cache (rf/data/viewonce) past VV_CACHE_HOURS (48)
//   • nightly database backups beyond BACKUP_KEEP (3)
//   • PM2 logs over JANITOR_LOG_MAX_MB (20) — emptied, not deleted
//   • the database: WAL checkpoint every run; VACUUM at night / deep clean
//     when a lot of space is free inside the file
// Runs from the scheduler every 30 min (light) and nightly (with VACUUM), on
// ".clean" / ".clean deep", and from the launcher at boot (files only:
// `node rf/services/janitor.js`).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const RF_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(RF_DIR, '..');
const MB = 1024 * 1024;
const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);

export function janitorConfig(env = process.env) {
  return {
    mediaHours: num(env.JANITOR_MEDIA_HOURS, 12),
    mediaCapMb: num(env.JANITOR_MEDIA_CAP_MB, 300),
    tempMinutes: num(env.JANITOR_TEMP_MINUTES, 30),
    logMaxMb: num(env.JANITOR_LOG_MAX_MB, 20),
    backupsKeep: Math.max(1, num(env.BACKUP_KEEP, 3)),
    vvHours: num(env.VV_CACHE_HOURS, 48),
  };
}

export async function sizeOf(p) {
  let st;
  try { st = await fs.promises.lstat(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let entries = [];
  try { entries = await fs.promises.readdir(p); } catch { return 0; }
  for (const e of entries) total += await sizeOf(path.join(p, e));
  return total;
}
async function remove(p) {
  const bytes = await sizeOf(p);
  try { await fs.promises.rm(p, { recursive: true, force: true }); return bytes; } catch { return 0; }
}
async function listWithStats(dir) {
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    try { out.push({ name, p: path.join(dir, name), st: await fs.promises.lstat(path.join(dir, name)) }); } catch { /* vanished */ }
  }
  return out;
}

/** Delete entries in `dir` that match and are older than `minutes`. */
async function sweep(dir, match, minutes, now) {
  let bytes = 0, count = 0;
  for (const e of await listWithStats(dir)) {
    if (!match(e.name, e.st) || now - e.st.mtimeMs < minutes * 60000) continue;
    bytes += await remove(e.p);
    count++;
  }
  return { bytes, count };
}

/** Delete files older than `hours`, then oldest-first until the folder is under `capMb`. */
async function ageAndCap(dir, hours, capMb, now) {
  let bytes = 0, count = 0;
  let files = (await listWithStats(dir)).filter((e) => e.st.isFile());
  for (const f of files) {
    if (now - f.st.mtimeMs > hours * 3600000) { bytes += await remove(f.p); count++; f.gone = true; }
  }
  files = files.filter((f) => !f.gone).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
  let total = files.reduce((s, f) => s + f.st.size, 0);
  for (const f of files) {
    if (total <= capMb * MB) break;
    bytes += await remove(f.p);
    total -= f.st.size;
    count++;
  }
  return { bytes, count };
}

// yt-dlp writes `${Date.now()}.<ext>` (+ .part / .f251.webm / .temp.mp4) in /tmp,
// and on a timeout it deletes the name WITHOUT the extension — so failures leak.
const TMP_LEFTOVER = (name) => /^\d{12,14}(\.|$)/.test(name) || /^(rf-ast-|rf-probe-|asticker-|rf-session-test-)/.test(name) || /\.(part|ytdl)$/.test(name);

/**
 * One cleanup pass. deep = also compact the database and use the tight limits
 * (media 2 h, 1 backup, any log over 1 MB). db=false skips the database (launcher).
 * Returns { freed, items: [{ label, bytes, count }] }.
 */
export async function runJanitor(opts = {}) {
  const {
    root = ROOT, rfDir = RF_DIR, tmpDir = os.tmpdir(),
    pm2Logs = path.join(os.homedir(), '.pm2', 'logs'),
    now = Date.now(), deep = false, nightly = false, db = true, env = process.env, deps = {},
  } = opts;
  const c = janitorConfig(env);
  const items = [];
  const note = (label, r) => { if (r && (r.bytes > 0 || r.count > 0)) items.push({ label, bytes: r.bytes, count: r.count }); };
  const tempMin = deep ? 5 : c.tempMinutes;

  note('ffmpeg temp files', await sweep(path.join(root, 'temp'), () => true, tempMin, now));
  note('gallery-dl leftovers', await sweep(path.join(root, 'tmp', 'download'), () => true, tempMin, now));
  note('download leftovers in /tmp', await sweep(tmpDir, TMP_LEFTOVER, tempMin, now));
  note('old launcher staging', await sweep(path.dirname(root), (n) => n.startsWith('.mellow-bootstrap-'), 60, now));
  note('message media cache', await ageAndCap(path.join(root, 'tmp', 'media'), deep ? 2 : c.mediaHours, deep ? Math.min(100, c.mediaCapMb) : c.mediaCapMb, now));

  // view-once cache: by age, then drop any .json left without its .bin
  const vvDir = path.join(rfDir, 'data', 'viewonce');
  const vv = await ageAndCap(vvDir, deep ? Math.min(12, c.vvHours) : c.vvHours, 300, now);
  for (const e of await listWithStats(vvDir)) {
    if (e.name.endsWith('.json') && !fs.existsSync(path.join(vvDir, e.name.replace(/\.json$/, '.bin')))) { vv.bytes += await remove(e.p); }
  }
  note('view-once cache', vv);

  // database backups: newest N kept
  const bdir = path.join(rfDir, 'data', 'backups');
  const backups = (await listWithStats(bdir)).filter((e) => e.name.endsWith('.db')).sort((a, b) => b.name.localeCompare(a.name));
  const keep = deep ? 1 : c.backupsKeep;
  const old = { bytes: 0, count: 0 };
  for (const b of backups.slice(keep)) { old.bytes += await remove(b.p); old.count++; }
  note(`old database backups (kept ${keep})`, old);

  // PM2 logs: empty big ones (PM2 keeps appending to the same file)
  const logs = { bytes: 0, count: 0 };
  for (const e of await listWithStats(pm2Logs)) {
    if (!e.name.endsWith('.log') || e.st.size <= (deep ? 1 : c.logMaxMb) * MB) continue;
    try { fs.truncateSync(e.p, 0); logs.bytes += e.st.size; logs.count++; } catch { /* in use elsewhere */ }
  }
  note('PM2 logs emptied', logs);

  if (db) {
    try {
      const r = await (deps.dbMaintenance || dbMaintenance)({ compact: deep || nightly });
      note('database tidied', r);
    } catch (e) { console.error('[RF-CLEAN] database step failed:', e.message); }
  }
  const freed = items.reduce((s, i) => s + i.bytes, 0);
  if (freed > MB) console.log(`[RF-CLEAN] freed ${fmtBytes(freed)} — ${items.map((i) => `${i.label} ${fmtBytes(i.bytes)}`).join(', ')}`);
  return { freed, items };
}

/** WAL checkpoint always; VACUUM when asked and worth it (≥ 20 MB / 20% free inside the file). */
async function dbMaintenance({ compact }) {
  const { getDb } = await import('../db/queries.js');
  const db = getDb();
  const file = db.name;
  const before = (await sizeOf(file)) + (await sizeOf(`${file}-wal`));
  db.pragma('wal_checkpoint(TRUNCATE)');
  const pageSize = db.pragma('page_size', { simple: true });
  const free = db.pragma('freelist_count', { simple: true });
  const pages = db.pragma('page_count', { simple: true }) || 1;
  if (compact && free * pageSize >= 20 * MB && free / pages >= 0.2) {
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)'); // in WAL mode the compacted pages land in the WAL first
  }
  const after = (await sizeOf(file)) + (await sizeOf(`${file}-wal`));
  return { bytes: Math.max(0, before - after), count: before > after ? 1 : 0 };
}

export function fmtBytes(b) {
  if (b >= 1024 * MB) return `${(b / 1024 / MB).toFixed(2)} GB`;
  if (b >= MB) return `${(b / MB).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}

/** What is using the space, biggest first (for ".clean"). */
export async function diskReport({ root = ROOT, rfDir = RF_DIR, pm2Logs = path.join(os.homedir(), '.pm2', 'logs') } = {}) {
  const spots = [
    ['node_modules (bot code — normal)', path.join(root, 'node_modules')],
    ['message store (data/)', path.join(root, 'data')],
    ['message media cache (tmp/media)', path.join(root, 'tmp', 'media')],
    ['download temp (tmp/download, temp/)', [path.join(root, 'tmp', 'download'), path.join(root, 'temp')]],
    ['WhatsApp session', path.join(root, 'session')],
    ['session backups', path.join(root, 'session-backups')],
    ['RED FLAG database', path.join(rfDir, 'db')],
    ['database backups', path.join(rfDir, 'data', 'backups')],
    ['view-once cache', path.join(rfDir, 'data', 'viewonce')],
    ['RED FLAG media/pins', [path.join(rfDir, 'data', 'media'), path.join(rfDir, 'data', 'pins')]],
    ['PM2 logs', pm2Logs],
    ['yt-dlp / gallery-dl binaries (bin/)', path.join(root, 'bin')],
  ];
  const rows = [];
  for (const [label, p] of spots) {
    let bytes = 0;
    for (const one of [].concat(p)) bytes += await sizeOf(one);
    if (bytes > 0) rows.push({ label, bytes });
  }
  rows.sort((a, b) => b.bytes - a.bytes);
  return { rows, total: await sizeOf(path.dirname(root)) };
}

// `node rf/services/janitor.js` — file-only pass the launcher runs at boot.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runJanitor({ db: false })
    .then((r) => console.log(`[RF-CLEAN] boot cleanup freed ${fmtBytes(r.freed)}`))
    .catch((e) => console.error('[RF-CLEAN] boot cleanup failed:', e.message));
}
