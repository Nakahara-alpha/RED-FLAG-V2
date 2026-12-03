import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.RF_BLACKBOX_FILE = path.join(os.tmpdir(), `rf-blackbox-test-${process.pid}.log`);
const X = await import(new URL('../rf/services/blackbox.js', import.meta.url));
const { loadModule } = await import('./support.mjs');
const { healthText } = await loadModule('rf/commands/health.js', { stubs: { '../lib/helpers.js': { reply: async () => {}, fmtDT: (t) => String(t) } } });

const MIN = 60000, MB = 1024 * 1024;
const T0 = Date.UTC(2026, 11, 2, 13, 0);
const beat = (t, used, limit = 1024, extra = {}) => ({ t, k: 'beat', rss: 300, heap: 150, cg: { used, limit, anon: null, peak: null, oom: 0 }, ...extra });

test('killed while memory was nearly full → "ran out of memory", with what was running', () => {
  const log = [{ t: T0, k: 'boot' }, beat(T0 + MIN, 420), beat(T0 + 2 * MIN, 990, 1024, { jobs: ['ffmpeg'], cmd: 'ytv' })];
  const r = X.analyzePrevious(log, T0 + 2 * MIN + 2 * 60 * MIN);
  assert.equal(r.verdict, 'memory');
  assert.equal(r.gap, 2 * 60 * MIN);
  assert.match(r.why, /memory was almost full right before \(990 MB of 1024 MB, ffmpeg running, last command \.ytv\)\. So it most likely ran out of memory/);
});

test('died mid-download with normal memory a moment before → still most likely memory (spikes are fast)', () => {
  const r = X.analyzePrevious([{ t: T0, k: 'boot' }, beat(T0 + MIN, 500, 1024, { jobs: ['yt-dlp', 'ffmpeg×2'], cmd: 'play' })], T0 + 30 * MIN);
  assert.equal(r.verdict, 'memory');
  assert.match(r.why, /in the middle of a heavy job \(yt-dlp, ffmpeg×2 running, last command \.play; memory 500 MB of 1024 MB seconds before\)/);
});

test('the system killing processes for memory during the run counts as memory too', () => {
  const r = X.analyzePrevious([{ t: T0, k: 'boot' }, beat(T0 + MIN, 400), { ...beat(T0 + 2 * MIN, 450), cg: { used: 450, limit: 1024, oom: 2 } }], T0 + 60 * MIN);
  assert.equal(r.verdict, 'memory');
  assert.match(r.why, /already killed 2 processes for using too much memory/);
});

test('ended with normal memory and nothing running → stopped from outside (panel / schedule / host)', () => {
  const r = X.analyzePrevious([{ t: T0, k: 'boot' }, beat(T0 + MIN, 410)], T0 + MIN + 45 * MIN);
  assert.equal(r.verdict, 'outside');
  assert.match(r.why, /memory was fine right before \(410 MB of 1024 MB\)\. So it was stopped from outside: the panel \(you or a schedule\) or the host/);
});

test('normal at the last reading but it had spiked near the limit → says when, during what, and how to tell a crash from a stop', () => {
  const b = (t, used, peak, extra = {}) => ({ t, k: 'beat', rss: 300, heap: 150, cg: { used, limit: 1178, anon: null, peak, oom: null }, ...extra });
  const log = [{ t: T0, k: 'boot' },
    b(T0 + MIN, 500, 520),
    b(T0 + 2 * MIN, 610, 640, { jobs: ['yt-dlp'], cmd: 'ytv' }),
    b(T0 + 3 * MIN, 700, 1076, { jobs: ['ffmpeg'], cmd: 'ytv' }),  // the spike happened in here (14:02 WAT)
    b(T0 + 40 * MIN, 637, 1076)];
  const r = X.analyzePrevious(log, T0 + 77 * MIN);
  assert.equal(r.verdict, 'unclear');
  assert.match(r.why, /Memory was fine at the last reading \(637 MB of 1178 MB\), but it had spiked to 1076 MB \(91%\) around 14:03 while yt-dlp, ffmpeg running, last command \.ytv\. If the panel's Activity tab shows no Stop around 14:40, it most likely crashed on a spike like that/);
  assert.deepEqual({ mb: r.spike.mb, pct: r.spike.pct }, { mb: 1076, pct: 91 });
  const h = X.healthReport({ records: [...log.slice(0, 4), { t: T0 + 77 * MIN, k: 'outage', from: r.from, gap: r.gap, verdict: r.verdict, spike: r.spike }, { t: T0 + 77 * MIN, k: 'boot' }, b(T0 + 78 * MIN, 454, 457)],
    cg: null, jobs: [], mem: { rss: 319 * MB, heapUsed: 100 * MB }, uptimeMs: 2 * MIN });
  assert.equal(h.outages[0].spike, '1076 MB (91%) around 14:03 while yt-dlp, ffmpeg running, last command .ytv');
  assert.equal(h.spike, '457 MB (39%) around 15:18');                        // this run so far
});

test('a normal restart says nothing; a restart that never came back says the server was stopped', () => {
  const restarted = [{ t: T0, k: 'boot' }, beat(T0 + MIN, 400), { t: T0 + 2 * MIN, k: 'exit', code: 1, reason: 'automatic restart: scheduled (every 12 h)' }];
  assert.equal(X.analyzePrevious(restarted, T0 + 2 * MIN + 20000), null);
  const r = X.analyzePrevious(restarted, T0 + 3 * 60 * MIN);
  assert.equal(r.verdict, 'stopped');
  assert.match(r.why, /shut down on purpose \(automatic restart: scheduled \(every 12 h\)\) but didn't come back/);
  assert.equal(X.analyzePrevious([], T0), null);                         // first run ever
  assert.equal(X.analyzePrevious([{ t: T0, k: 'boot' }, beat(T0 + MIN, 400)], T0 + MIN + 30000), null); // PM2 restarted it at once, memory fine
});

test('reads the server\'s memory from cgroup v2 or v1', () => {
  const files = (map) => ({ readFileSync: (f) => { if (f in map) return map[f]; throw new Error('ENOENT'); } });
  const v2 = X.readCgroupMemory(files({
    '/c/memory.current': `${900 * MB}\n`, '/c/memory.max': `${1024 * MB}\n`, '/c/memory.peak': `${1000 * MB}\n`,
    '/c/memory.stat': `anon ${700 * MB}\nfile ${200 * MB}\n`, '/c/memory.events': 'low 0\nhigh 0\nmax 4\noom 1\noom_kill 1\n',
  }), '/c');
  assert.deepEqual(v2, { used: 900 * MB, limit: 1024 * MB, peak: 1000 * MB, anon: 700 * MB, oomKills: 1 });
  const v1 = X.readCgroupMemory(files({
    '/c/memory/memory.usage_in_bytes': `${300 * MB}\n`, '/c/memory/memory.limit_in_bytes': '9223372036854771712\n',
    '/c/memory/memory.max_usage_in_bytes': `${600 * MB}\n`, '/c/memory/memory.stat': `cache 1\nrss ${250 * MB}\ntotal_rss ${260 * MB}\n`,
    '/c/memory/memory.oom_control': 'oom_kill_disable 0\nunder_oom 0\noom_kill 0\n',
  }), '/c');
  assert.deepEqual(v1, { used: 300 * MB, limit: null, peak: 600 * MB, anon: 260 * MB, oomKills: 0 }); // "no limit" reads as unknown
  assert.equal(X.readCgroupMemory(files({}), '/c'), null);
});

test('spots heavy helper processes', () => {
  const proc = { '1': 'node', '20': 'ffmpeg', '21': 'ffmpeg', '30': 'yt-dlp_linux', '40': 'bash' };
  const fsx = { readdirSync: () => [...Object.keys(proc), 'self', 'net'], readFileSync: (f) => { const pid = f.split('/')[2]; if (proc[pid]) return `${proc[pid]}\n`; throw new Error('gone'); } };
  assert.deepEqual(X.heavyJobs(fsx, '/proc'), ['ffmpeg×2', 'yt-dlp']);
});

test('recording: an abrupt end is explained on the next start, and DMed once', async () => {
  const file = process.env.RF_BLACKBOX_FILE;
  fs.writeFileSync(file, [{ t: T0, k: 'boot' }, beat(T0 + MIN, 1000, 1024, { cmd: 'ytv' })].map((r) => JSON.stringify(r)).join('\n') + '\n');
  X._resetForTests();
  const prev = X.startBlackbox({ now: T0 + 90 * MIN, intervalMs: 3600000 });
  assert.equal(prev.verdict, 'memory');
  const recs = X.readLog();
  assert.deepEqual(recs.slice(-3).map((r) => r.k), ['outage', 'boot', 'beat']);
  const sent = [];
  assert.equal(await X.reportPreviousStop({}, { dm: async (t) => sent.push(t), fmt: async () => '14:01' }), true);
  assert.equal(await X.reportPreviousStop({}, { dm: async (t) => sent.push(t), fmt: async () => '14:01' }), false);
  assert.match(sent[0], /^⚠️ \*I was offline for 1h 29m\* \(from 14:01\)\.\nIt didn't shut down normally, and memory was almost full/);
  X.noteCommand('.YTV');
  const h = X.healthReport({ records: X.readLog(), cg: { used: 512 * MB, limit: 1024 * MB, peak: 900 * MB, oomKills: 0 }, jobs: [], mem: { rss: 280 * MB, heapUsed: 120 * MB }, uptimeMs: 3 * 60 * MIN });
  assert.equal(h.outages.length, 1);
  assert.equal(h.outages[0].verdict, 'memory');
  X._resetForTests();
});

test('.health reads clearly', () => {
  const text = healthText({ uptime: '3h', rss: 280, heap: 120, cg: { used: 512, limit: 1024, peak: 990, oom: 1 }, jobs: ['ffmpeg'],
    outages: [{ from: 2, gap: '1h 29m', verdict: 'memory' }, { from: 1, gap: '15 min', verdict: 'outside' }] }, (t) => `T${t}`);
  assert.equal(text, [
    '🩺 *Health*', 'Up 3h', 'Memory: server 512 / 1024 MB (50%) · peak 990 MB · bot 280 MB',
    '⚠️ The system has killed 1 process for using too much memory', 'Running now: ffmpeg', '', '*Last stops*',
    '┣ T2 — down 1h 29m — ran out of memory', '┗ T1 — down 15 min — stopped from outside (panel / schedule / host)',
  ].join('\n'));
});
