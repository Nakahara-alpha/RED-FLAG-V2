// Flight recorder — so "the server just stops" leaves evidence behind.
//
// The panel's console only shows the current run: by the time you find the
// server offline and open the page, whatever happened is gone. So every minute
// this appends one line to rf/data/blackbox.log: the bot's memory, the whole
// server's memory against its limit (and the kernel's out-of-memory kill
// counter), heavy jobs running (ffmpeg, yt-dlp…) and the last command.
//
// When the bot starts again it reads the end of the log, works out how long it
// was down and the likely reason, and DMs you:
//   • it ended without a goodbye and memory was near the limit → it ran out
//     of memory and was killed;
//   • it ended without a goodbye and memory was normal → it was stopped from
//     outside (the panel: you or a schedule, or the host);
//   • it exited on purpose (a restart) but stayed down → the server itself was
//     stopped after that.
// .health shows current memory and the last few stops.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const MIN = 60000;
const FAST_MS = 10000;              // while heavy jobs run or memory is high
const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
const LOG = () => process.env.RF_BLACKBOX_FILE || path.join(DATA_DIR, "blackbox.log");
const MAX_BYTES = 512 * 1024;
const KEEP_LINES = 1500;
const OUTAGE_MS = 3 * MIN;          // a longer gap than a restart takes
const HIGH = 0.9;                   // memory this close to the limit = trouble
const MB = 1024 * 1024;
const JOB_NAMES = /^(ffmpeg|ffprobe|yt-dlp|yt-dlp_linux|yt-dlp_linux_aarch64|gallery-dl|python3?|chrome|chromium)$/;

const B = { started: false, timer: null, previous: null, lastCmd: null, reported: false };

// ── readings ─────────────────────────────────────────────────────────────────
function readNum(fsx, file) {
  try {
    const t = String(fsx.readFileSync(file, "utf8")).trim();
    if (t === "max") return Infinity;
    const n = Number(t.split(/\s+/)[0]);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}
function readKeyed(fsx, file) {
  const out = {};
  try {
    for (const line of String(fsx.readFileSync(file, "utf8")).split("\n")) {
      const [k, v] = line.trim().split(/\s+/);
      if (k && v !== undefined && Number.isFinite(Number(v))) out[k] = Number(v);
    }
  } catch { /* not there */ }
  return out;
}

/** The container's memory (cgroup v2 or v1), in bytes. Unknown parts are null. */
export function readCgroupMemory(fsx = fs, base = "/sys/fs/cgroup") {
  const v2 = readNum(fsx, `${base}/memory.current`);
  if (v2 !== null) {
    const stat = readKeyed(fsx, `${base}/memory.stat`);
    const events = readKeyed(fsx, `${base}/memory.events`);
    const max = readNum(fsx, `${base}/memory.max`);
    return { used: v2, limit: max === Infinity ? null : max, peak: readNum(fsx, `${base}/memory.peak`), anon: stat.anon ?? null, oomKills: events.oom_kill ?? null };
  }
  const v1 = `${base}/memory`;
  const used = readNum(fsx, `${v1}/memory.usage_in_bytes`);
  if (used === null) return null;
  const limit = readNum(fsx, `${v1}/memory.limit_in_bytes`);
  const stat = readKeyed(fsx, `${v1}/memory.stat`);
  const oom = readKeyed(fsx, `${v1}/memory.oom_control`);
  return {
    used, limit: limit && limit < 2 ** 60 ? limit : null, peak: readNum(fsx, `${v1}/memory.max_usage_in_bytes`),
    anon: stat.total_rss ?? stat.rss ?? null, oomKills: oom.oom_kill ?? null,
  };
}

/** Heavy helper processes running right now, e.g. ["ffmpeg×2", "yt-dlp"]. */
export function heavyJobs(fsx = fs, procDir = "/proc") {
  const counts = {};
  let pids = [];
  try { pids = fsx.readdirSync(procDir).filter((p) => /^\d+$/.test(p)); } catch { return []; }
  for (const pid of pids) {
    let name = "";
    try { name = String(fsx.readFileSync(`${procDir}/${pid}/comm`, "utf8")).trim(); } catch { continue; }
    if (!JOB_NAMES.test(name)) continue;
    const short = name.startsWith("yt-dlp") ? "yt-dlp" : name;
    counts[short] = (counts[short] || 0) + 1;
  }
  return Object.entries(counts).map(([n, c]) => (c > 1 ? `${n}×${c}` : n));
}

const toMb = (b) => (b === null || b === undefined ? null : Math.round(b / MB));

/** One heartbeat record. */
export function beat({ now = Date.now(), cg = readCgroupMemory(), jobs = heavyJobs(), mem = process.memoryUsage(), lastCmd = B.lastCmd } = {}) {
  const rec = { t: now, k: "beat", rss: toMb(mem.rss), heap: toMb(mem.heapUsed) };
  if (cg) rec.cg = { used: toMb(cg.used), limit: toMb(cg.limit), anon: toMb(cg.anon), peak: toMb(cg.peak), oom: cg.oomKills };
  if (jobs.length) rec.jobs = jobs;
  if (lastCmd && now - lastCmd.at < 10 * MIN) rec.cmd = lastCmd.name;
  return rec;
}

// ── the log ──────────────────────────────────────────────────────────────────
function append(rec, file = LOG()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
    if (fs.statSync(file).size > MAX_BYTES) {
      const keep = fs.readFileSync(file, "utf8").trim().split("\n").slice(-KEEP_LINES).join("\n") + "\n";
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, keep);
      fs.renameSync(tmp, file);
    }
  } catch { /* the recorder must never hurt the bot */ }
}
export function readLog(file = LOG()) {
  try {
    return fs.readFileSync(file, "utf8").trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ── analysis ─────────────────────────────────────────────────────────────────
const dur = (ms) => {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return h < 48 ? `${h}h${r ? ` ${r}m` : ""}` : `${Math.round(h / 24)} days`;
};
const pct = (used, limit) => (used && limit ? Math.round((used / limit) * 100) : null);
const hhmm = (t) => {
  const off = Number.isFinite(Number(process.env.TZ_OFFSET_MIN)) && process.env.TZ_OFFSET_MIN !== "" ? Number(process.env.TZ_OFFSET_MIN) : 60;
  return new Date(t + off * MIN).toISOString().slice(11, 16);
};
const runOf = (records) => {
  let lastBoot = -1;
  records.forEach((r, i) => { if (r.k === "boot") lastBoot = i; });
  return records.slice(lastBoot + 1);
};

/**
 * When memory hit its highest in a run, and what was going on. The kernel's
 * peak is a running maximum, so the first reading that shows the final peak
 * brackets the spike (it happened since the reading before).
 */
export function findSpike(beats) {
  const last = beats[beats.length - 1];
  const peak = last?.cg?.peak, limit = last?.cg?.limit;
  if (!peak || !limit) return null;
  const i = beats.findIndex((b) => b.cg?.peak === peak);
  if (i < 0) return null;
  const b = beats[i], prev = beats[i - 1];
  const jobs = [...new Set([...(prev?.jobs || []), ...(b.jobs || [])])];
  return { mb: peak, limit, pct: Math.round((peak / limit) * 100), at: b.t, jobs, cmd: b.cmd || prev?.cmd || null };
}
const spikeText = (sp) => {
  const doing = [sp.jobs.length ? `${sp.jobs.join(", ")} running` : null, sp.cmd ? `last command .${sp.cmd}` : null].filter(Boolean).join(", ");
  return `${sp.mb} MB (${sp.pct}%) around ${hhmm(sp.at)}${doing ? ` while ${doing}` : ""}`;
};

/**
 * What happened to the previous run. records = the log before this boot.
 * Returns null on a first run or a quick restart that needs no report.
 */
export function analyzePrevious(records, now = Date.now()) {
  const run = runOf(records);
  const last = run[run.length - 1];
  if (!last) return null;
  const gap = now - last.t;
  const beats = run.filter((r) => r.k === "beat");
  const lastBeat = beats[beats.length - 1];
  const clean = last.k === "exit" || last.k === "signal";
  const cg = lastBeat?.cg || {};
  const usedPct = pct(cg.used, cg.limit);
  const anonPct = pct(cg.anon, cg.limit);
  const spike = findSpike(beats);
  const startOom = beats.find((b) => b.cg?.oom !== undefined && b.cg?.oom !== null)?.cg.oom ?? null;
  const oomDuringRun = cg.oom !== undefined && cg.oom !== null && startOom !== null ? cg.oom - startOom : 0;
  const memHigh = (usedPct !== null && usedPct >= HIGH * 100) || (anonPct !== null && anonPct >= 85) || oomDuringRun > 0;
  // ffmpeg / yt-dlp can blow past the limit within seconds of the last reading.
  const heavy = Boolean(lastBeat?.jobs?.length);

  let verdict, why;
  if (clean) {
    if (gap < OUTAGE_MS) return null; // an ordinary restart
    verdict = "stopped";
    why = `It shut down on purpose (${last.reason || (last.k === "signal" ? `got ${last.signal}` : `exit code ${last.code}`)}) but didn't come back, so the server itself was stopped after that.`;
  } else if (memHigh || heavy) {
    verdict = "memory";
    const mem = cg.limit ? `${cg.used} MB of ${cg.limit} MB` : cg.used ? `${cg.used} MB` : "unknown";
    const doing = [lastBeat.jobs?.length ? `${lastBeat.jobs.join(", ")} running` : null, lastBeat.cmd ? `last command .${lastBeat.cmd}` : null].filter(Boolean).join(", ");
    const killed = oomDuringRun > 0 ? `; the system had already killed ${oomDuringRun} process${oomDuringRun === 1 ? "" : "es"} for using too much memory` : "";
    why = memHigh
      ? `It didn't shut down normally, and memory was almost full right before (${mem}${doing ? `, ${doing}` : ""})${killed}. So it most likely ran out of memory and was killed.`
      : `It didn't shut down normally, in the middle of a heavy job (${doing}; memory ${mem} seconds before). Downloads and video conversions can push memory past the limit within seconds, so it most likely ran out of memory.`;
  } else if (spike && spike.pct >= 85) {
    if (gap < OUTAGE_MS) return null;
    // Normal at the last reading, but it had already come close to the limit:
    // another sudden spike between readings, or an outside stop.
    verdict = "unclear";
    const mem = `${cg.used} MB of ${cg.limit} MB`;
    why = `It didn't shut down normally. Memory was fine at the last reading (${mem}), but it had spiked to ${spikeText(spike)}. If the panel's Activity tab shows no Stop around ${hhmm(last.t)}, it most likely crashed on a spike like that; if it does, the panel, a schedule or the host stopped it.`;
  } else {
    if (gap < OUTAGE_MS) return null; // crashed and PM2 brought it straight back: nothing to explain
    verdict = "outside";
    const mem = cg.limit ? `${cg.used} MB of ${cg.limit} MB` : cg.used ? `${cg.used} MB` : "unknown";
    why = `It didn't shut down normally, but memory was fine right before (${mem}). So it was stopped from outside: the panel (you or a schedule) or the host. The panel's Activity tab shows a Stop entry if a person or schedule did it.`;
  }
  return { verdict, why, from: last.t, gap, last, lastBeat: lastBeat || null, spike };
}

// ── lifecycle ────────────────────────────────────────────────────────────────
/** Start recording (idempotent): analyse the previous run, then beat every minute. */
export function startBlackbox({ now = Date.now(), intervalMs = MIN } = {}) {
  if (B.started) return B.previous;
  B.started = true;
  const records = readLog();
  B.previous = analyzePrevious(records, now);
  if (B.previous) {
    append({ t: now, k: "outage", from: B.previous.from, gap: B.previous.gap, verdict: B.previous.verdict, why: B.previous.why, spike: B.previous.spike || null });
    console.error(`[RF-BLACKBOX] was down ${dur(B.previous.gap)}: ${B.previous.why}`);
  }
  append({ t: now, k: "boot", pid: process.pid });
  const tick = () => {
    const rec = beat();
    append(rec);
    // Read faster while heavy jobs run, memory is high, or this run has already spiked near the limit.
    const busy = rec.jobs?.length || (rec.cg?.limit && (rec.cg.used / rec.cg.limit >= 0.7 || (rec.cg.peak || 0) / rec.cg.limit >= 0.85));
    B.timer = setTimeout(tick, busy ? Math.min(FAST_MS, intervalMs) : intervalMs);
    B.timer.unref?.();
  };
  tick();
  process.on("exit", (code) => append({ t: Date.now(), k: "exit", code, reason: globalThis.__rfExitReason || null }));
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      append({ t: Date.now(), k: "signal", signal: sig, reason: globalThis.__rfExitReason || null });
      process.exit(0);
    });
  }
  return B.previous;
}

/** Remember the last command (name only) for the next heartbeat. */
export function noteCommand(name, at = Date.now()) {
  const n = String(name || "").replace(/^[^\p{L}\p{N}]+/u, "").slice(0, 24).toLowerCase();
  if (n) B.lastCmd = { name: n, at };
}

/** Tell the owner what happened last time, once per start (after connecting). */
export async function reportPreviousStop(sock, { dm, fmt } = {}) {
  if (B.reported || !B.previous) return false;
  B.reported = true;
  const p = B.previous;
  const send = dm || (async (text) => (await import("../lib/helpers.js")).dmOwner(sock, text));
  const when = fmt || (async (t) => (await import("../lib/helpers.js")).wat(t).format("HH:mm"));
  const head = p.gap < OUTAGE_MS
    ? `⚠️ *I crashed at ${await when(p.from)} and came straight back.*`
    : `${p.verdict === "memory" ? "⚠️" : "ℹ️"} *I was offline for ${dur(p.gap)}* (from ${await when(p.from)}).`;
  await send(`${head}\n${p.why}\n\n_.health shows memory and the last few stops._`).catch(() => {});
  return true;
}

/** For .health: current readings and the last stops. */
export function healthReport({ now = Date.now(), records = readLog(), cg = readCgroupMemory(), jobs = heavyJobs(), mem = process.memoryUsage(), uptimeMs = process.uptime() * 1000 } = {}) {
  const outages = records.filter((r) => r.k === "outage").slice(-5).reverse();
  const sp = findSpike(runOf(records).filter((r) => r.k === "beat"));
  return {
    uptime: dur(uptimeMs), rss: toMb(mem.rss), heap: toMb(mem.heapUsed),
    cg: cg ? { used: toMb(cg.used), limit: toMb(cg.limit), peak: toMb(cg.peak), oom: cg.oomKills } : null,
    jobs, outages: outages.map((o) => ({ from: o.from, gap: dur(o.gap), verdict: o.verdict, spike: o.spike ? spikeText(o.spike) : null })),
    spike: sp ? spikeText(sp) : null,
  };
}

export function _resetForTests() { clearTimeout(B.timer); Object.assign(B, { started: false, timer: null, previous: null, lastCmd: null, reported: false }); }
