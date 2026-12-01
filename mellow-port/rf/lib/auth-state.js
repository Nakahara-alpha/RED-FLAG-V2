// Crash-safe WhatsApp session storage: a drop-in for Baileys'
// useMultiFileAuthState("session"), which Mellow uses (stamped into index.js by
// rf/patch.mjs, RF-PATCH:auth-state).
//
// Baileys rewrites each key file in place: truncate, then write. When the disk
// is full, or the panel/PM2 kills the bot mid-write, the file is left empty or
// half-written. An empty Signal session, pre-key or creds file is the classic
// "bot is online, scheduled posts go out, but it doesn't see my commands" break
// (Bad MAC / no session). Sending only needs the other side's keys, which the
// bot can always fetch again; reading needs the keys it lost. Until now only a
// fresh SESSION_ID fixed it. Here:
//   • every write goes to a temp file that is renamed over the old one, so a
//     file is always the old version or the new one, never empty or partial;
//   • a write that fails (disk full) is kept in memory and served from there,
//     so the live connection keeps the CURRENT keys. Space is freed (janitor)
//     and the writes are retried until they land;
//   • one store per folder for the whole process, so a reconnect (Mellow calls
//     this again) still sees keys that haven't reached the disk yet;
//   • writes stop if the folder is swapped out (re-link), so an old identity's
//     keys can never land in a new session;
//   • same folder, file names and JSON format as Baileys, so switching back and
//     forth is safe and snapshots / RF~ session IDs keep working.
import fs from "fs";
import path from "path";

const DISK_FULL = new Set(["ENOSPC", "EDQUOT", "EFBIG"]);
const TMP_SUFFIX = ".rf-tmp";
// Same mapping as Baileys, so existing session folders keep working.
export const fixFileName = (file) => file?.replace(/\//g, "__")?.replace(/:/g, "-");

const engines = new Map(); // resolved folder → engine (one per process)
let current = null;         // the live session's store, for flush/stats elsewhere
export const liveAuthStore = () => current;

async function defaultFreeSpace() {
  const { runJanitor } = await import("../services/janitor.js");
  // Files only: compacting the database needs free space we don't have.
  return runJanitor({ deep: true, db: false });
}

async function makeEngine(dir, opts) {
  const { BufferJSON } = opts.B;
  const fsp = opts.fs || fs.promises;
  const freeSpace = opts.freeSpace || defaultFreeSpace;
  const retryMs = opts.retryMs ?? 20000;
  const log = opts.log || ((...a) => console.error("[RF-SESSION]", ...a));

  const info = await fsp.stat(dir).catch(() => null);
  if (info && !info.isDirectory()) {
    throw new Error(`found something that is not a directory at ${dir}, either delete it or specify a different location`);
  }
  if (!info) await fsp.mkdir(dir, { recursive: true });
  const ino = (await fsp.stat(dir)).ino;
  // A temp file left by a kill mid-write was never renamed in, so it's junk.
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    if (name.endsWith(TMP_SUFFIX)) await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
  }

  const fileOf = (name) => path.join(dir, fixFileName(name));
  const latest = new Map(); // file → newest requested { text } | { removed } not yet on disk
  const queues = new Map(); // file → tail of its write queue (writes to one file stay in order)
  const stats = { writes: 0, failed: 0, lastError: null, lastErrorAt: 0, freed: 0 };
  let seq = 0, retryTimer = null, freeing = null, lastFreeAt = 0, lastLogAt = 0, failing = false, closed = false;

  function serial(file, fn) {
    const run = (queues.get(file) || Promise.resolve()).then(fn, fn);
    const tail = run.then(() => {}, () => {});
    queues.set(file, tail);
    void tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
    return run;
  }

  function close(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(retryTimer);
    if (latest.size) log(`session store closed (${reason}); dropped ${latest.size} unsaved key(s)`);
    latest.clear();
    if (engines.get(dir) === engine) engines.delete(dir);
  }

  async function persist(file, entry) {
    // The folder was moved aside / replaced (re-link, logout): never write an
    // old identity's keys into whatever is there now.
    const now = await fsp.stat(dir).catch(() => null);
    if (!now || now.ino !== ino) { close("the session folder was replaced"); return; }
    const target = fileOf(file);
    if (entry.removed) {
      try { await fsp.unlink(target); } catch (e) { if (e.code !== "ENOENT") throw e; }
      return;
    }
    const tmp = `${target}.${process.pid}.${++seq}${TMP_SUFFIX}`;
    try {
      await fsp.writeFile(tmp, entry.text, { mode: 0o600 });
      await fsp.rename(tmp, target);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  function noteFailure(e) {
    failing = true;
    stats.failed++;
    stats.lastError = e.code || e.message;
    stats.lastErrorAt = Date.now();
    const full = DISK_FULL.has(e.code);
    if (Date.now() - lastLogAt > 60000) {
      lastLogAt = Date.now();
      log(`couldn't save session keys (${e.code || e.message}). Keeping ${latest.size} in memory${full ? " and freeing disk space" : ""}; retrying every ${Math.round(retryMs / 1000)}s`);
    }
    if (full) void tryFreeSpace();
    scheduleRetry();
  }

  function store(file, entry) {
    if (closed) return Promise.resolve();
    latest.set(file, entry); // reads see the newest value even before it lands
    return serial(file, async () => {
      if (closed || latest.get(file) !== entry) return; // closed, or a newer value is queued behind us
      try {
        await persist(file, entry);
        if (closed) return;
        stats.writes++;
        if (latest.get(file) === entry) latest.delete(file);
        if (failing && !latest.size) { failing = false; log("session keys saved to disk again"); }
      } catch (e) {
        noteFailure(e);
      }
    });
  }

  function tryFreeSpace() {
    if (freeing || Date.now() - lastFreeAt < 5 * 60000) return freeing;
    lastFreeAt = Date.now();
    freeing = Promise.resolve()
      .then(() => freeSpace())
      .then((r) => { stats.freed += r?.freed || 0; })
      .catch((e) => log("couldn't free disk space:", e.message))
      .finally(() => { freeing = null; void flush(); });
    return freeing;
  }

  function scheduleRetry() {
    if (closed || retryTimer || !latest.size) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flush().then((ok) => { if (!ok) scheduleRetry(); });
    }, retryMs);
    retryTimer.unref?.();
  }

  /** Write everything still held in memory. Resolves true when nothing is left. */
  async function flush() {
    await Promise.all([...latest.entries()].map(([file, entry]) => store(file, entry)));
    return latest.size === 0;
  }

  async function readData(file) {
    const pending = latest.get(file);
    if (pending) return pending.removed ? null : JSON.parse(pending.text, BufferJSON.reviver);
    try {
      return JSON.parse(await fsp.readFile(fileOf(file), "utf8"), BufferJSON.reviver);
    } catch {
      return null; // missing or unreadable, same as Baileys
    }
  }

  const engine = {
    dir, store, readData, flush, close,
    write: (file, value) => store(file, value ? { text: JSON.stringify(value, BufferJSON.replacer) } : { removed: true }),
    settle: async () => { for (let i = 0; i < 3; i++) { await freeing; await Promise.all([...queues.values()]); } },
    unsaved: () => latest.size,
    stats: () => ({ ...stats, unsaved: latest.size, closed }),
    closed: () => closed,
  };
  return engine;
}

/**
 * @param {string} folder  session folder (Mellow: "session")
 * @param {object} [opts]  baileys: { BufferJSON, initAuthCreds, proto } (tests);
 *   fs: promise API (tests); freeSpace(): called when the disk is full;
 *   retryMs: how often unsaved writes are retried (default 20 s);
 *   staging: a side folder (re-link) — never becomes liveAuthStore()
 */
export async function useSafeMultiFileAuthState(folder, opts = {}) {
  const B = opts.baileys || (await import("@whiskeysockets/baileys"));
  const { initAuthCreds, proto } = B;
  const dir = path.resolve(folder);
  let engine = engines.get(dir);
  if (!engine || engine.closed()) {
    engine = await makeEngine(dir, { ...opts, B });
    engines.set(dir, engine);
  }

  const creds = (await engine.readData("creds.json")) || initAuthCreds();
  const api = {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(ids.map(async (id) => {
            let value = await engine.readData(`${type}-${id}.json`);
            if (type === "app-state-sync-key" && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
            data[id] = value;
          }));
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category in data) {
            for (const id in data[category]) tasks.push(engine.write(`${category}-${id}.json`, data[category][id]));
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => engine.write("creds.json", creds),
    flush: engine.flush,
    /** Resolves once queued writes and any space-freeing pass have finished. */
    settle: engine.settle,
    unsaved: engine.unsaved,
    stats: engine.stats,
    /** Stop writing (the folder is about to be swapped); unsaved keys are dropped. */
    close: engine.close,
    folder: dir,
  };
  if (!opts.staging) current = api;
  return api;
}
