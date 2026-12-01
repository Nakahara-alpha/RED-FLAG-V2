import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModule } from './support.mjs';

const J = await import(new URL('../rf/services/janitor.js', import.meta.url));
const NOW = Date.UTC(2026, 11, 1, 16, 40);
const H = 3600000, MB = 1024 * 1024;
const quiet = () => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; return () => { console.log = l; console.error = e; }; };

function put(p, { ageMs = 0, size = 10, text } = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (text !== undefined) fs.writeFileSync(p, text); else { fs.writeFileSync(p, ''); fs.truncateSync(p, size); }
  const t = (NOW - ageMs) / 1000;
  fs.utimesSync(p, t, t);
}
const exists = (p) => fs.existsSync(p);

function server() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-janitor-'));
  const root = path.join(parent, 'mellow-md'), rf = path.join(root, 'rf');
  const tmp = path.join(parent, 'tmp'), logs = path.join(parent, 'pm2logs');
  const f = {
    keep: [
      put(path.join(root, 'session', 'creds.json'), { text: '{}' }) || path.join(root, 'session', 'creds.json'),
      path.join(root, 'data', 'baileys_store.db'), path.join(root, 'config.env'), path.join(rf, 'data', 'pins', 'p.jpg'),
      path.join(root, 'temp', 'busy.mp4'), path.join(root, 'tmp', 'media', 'recent.jpg'), path.join(tmp, '1764600000002.mp3'),
      path.join(tmp, 'notes.txt'), path.join(rf, 'data', 'viewonce', 'NEW.bin'), path.join(rf, 'data', 'viewonce', 'NEW.json'),
      path.join(logs, 'mellow-error.log'),
    ],
  };
  put(path.join(root, 'data', 'baileys_store.db'), { ageMs: 30 * 24 * H, size: 5 * MB });
  put(path.join(root, 'config.env'), { ageMs: 90 * 24 * H, text: 'SESSION_ID=x' });
  put(path.join(rf, 'data', 'pins', 'p.jpg'), { ageMs: 300 * 24 * H });
  put(path.join(root, 'temp', 'old.mp4'), { ageMs: 2 * H, size: 3 * MB });
  put(path.join(root, 'temp', 'busy.mp4'), { ageMs: 60000 });                      // in use right now
  put(path.join(root, 'tmp', 'download', '1764500000000', 'a.mp4'), { ageMs: 5 * H, size: 2 * MB });
  fs.utimesSync(path.join(root, 'tmp', 'download', '1764500000000'), (NOW - 5 * H) / 1000, (NOW - 5 * H) / 1000);
  put(path.join(root, 'tmp', 'media', 'old.jpg'), { ageMs: 13 * H, size: 4 * MB });
  put(path.join(root, 'tmp', 'media', 'recent.jpg'), { ageMs: H, size: MB });
  put(path.join(tmp, '1764600000000.mp3'), { ageMs: 2 * H, size: 6 * MB });       // yt-dlp leftover
  put(path.join(tmp, '1764600000001.f251.webm.part'), { ageMs: 2 * H, size: MB });
  put(path.join(tmp, 'rf-ast-123-abcd.mp4'), { ageMs: 2 * H });
  put(path.join(tmp, '1764600000002.mp3'), { ageMs: 5 * 60000 });                 // still downloading
  put(path.join(tmp, 'notes.txt'), { ageMs: 48 * H });                              // not ours — never touched
  put(path.join(parent, '.mellow-bootstrap-x1', 'index.js'), { ageMs: 3 * H });
  fs.utimesSync(path.join(parent, '.mellow-bootstrap-x1'), (NOW - 3 * H) / 1000, (NOW - 3 * H) / 1000);
  put(path.join(rf, 'data', 'viewonce', 'OLD.bin'), { ageMs: 50 * H, size: MB });
  put(path.join(rf, 'data', 'viewonce', 'OLD.json'), { ageMs: 50 * H });
  put(path.join(rf, 'data', 'viewonce', 'NEW.bin'), { ageMs: H });
  put(path.join(rf, 'data', 'viewonce', 'NEW.json'), { ageMs: H });
  put(path.join(rf, 'data', 'viewonce', 'ORPHAN.json'), { ageMs: H });
  for (const d of ['20261125', '20261126', '20261127', '20261128', '20261129', '20261130']) put(path.join(rf, 'data', 'backups', `redflag-${d}-0200.db`), { size: 8 * MB });
  put(path.join(logs, 'mellow-out.log'), { size: 25 * MB });
  put(path.join(logs, 'mellow-error.log'), { size: 2 * MB });
  return { parent, root, rf, tmp, logs, keep: f.keep };
}

test('regular cleanup clears junk only — never the session, data, config, pins or busy files', async () => {
  const s = server();
  const restore = quiet();
  const r = await J.runJanitor({ root: s.root, rfDir: s.rf, tmpDir: s.tmp, pm2Logs: s.logs, now: NOW, db: false, env: {} });
  restore();
  for (const p of s.keep) assert.ok(exists(p), `kept ${p}`);
  for (const p of [path.join(s.root, 'temp', 'old.mp4'), path.join(s.root, 'tmp', 'download', '1764500000000'), path.join(s.root, 'tmp', 'media', 'old.jpg'),
    path.join(s.tmp, '1764600000000.mp3'), path.join(s.tmp, '1764600000001.f251.webm.part'), path.join(s.tmp, 'rf-ast-123-abcd.mp4'),
    path.join(s.parent, '.mellow-bootstrap-x1'), path.join(s.rf, 'data', 'viewonce', 'OLD.bin'), path.join(s.rf, 'data', 'viewonce', 'ORPHAN.json')]) {
    assert.ok(!exists(p), `removed ${p}`);
  }
  const backups = fs.readdirSync(path.join(s.rf, 'data', 'backups')).sort();
  assert.deepEqual(backups, ['redflag-20261128-0200.db', 'redflag-20261129-0200.db', 'redflag-20261130-0200.db']); // newest 3
  assert.equal(fs.statSync(path.join(s.logs, 'mellow-out.log')).size, 0);    // emptied, still there
  assert.equal(fs.statSync(path.join(s.logs, 'mellow-error.log')).size, 2 * MB);
  const label = Object.fromEntries(r.items.map((i) => [i.label, i.bytes]));
  assert.equal(label['download leftovers in /tmp'], 7 * MB + 10);
  assert.equal(label['old database backups (kept 3)'], 24 * MB);
  assert.equal(label['PM2 logs emptied'], 25 * MB);
  assert.ok(r.freed > 60 * MB);
});

test('media cache keeps under its size cap (oldest out first)', async () => {
  const s = server();
  for (let i = 0; i < 5; i++) put(path.join(s.root, 'tmp', 'media', `m${i}.jpg`), { ageMs: (i + 2) * H, size: 2 * MB });
  const restore = quiet();
  await J.runJanitor({ root: s.root, rfDir: s.rf, tmpDir: s.tmp, pm2Logs: s.logs, now: NOW, db: false, env: { JANITOR_MEDIA_CAP_MB: '5' } });
  restore();
  const left = fs.readdirSync(path.join(s.root, 'tmp', 'media')).sort();
  assert.deepEqual(left, ['m0.jpg', 'm1.jpg', 'recent.jpg']); // 5 MB cap: the three newest
});

test('deep clean: tighter limits, one backup, database compaction requested', async () => {
  const s = server();
  let asked = null;
  const restore = quiet();
  const r = await J.runJanitor({ root: s.root, rfDir: s.rf, tmpDir: s.tmp, pm2Logs: s.logs, now: NOW, deep: true, env: {},
    deps: { dbMaintenance: async (o) => { asked = o; return { bytes: 40 * MB, count: 1 }; } } });
  restore();
  assert.deepEqual(asked, { compact: true });
  assert.deepEqual(fs.readdirSync(path.join(s.rf, 'data', 'backups')), ['redflag-20261130-0200.db']);
  assert.equal(fs.statSync(path.join(s.logs, 'mellow-error.log')).size, 0); // any log over 1 MB
  assert.ok(exists(path.join(s.root, 'tmp', 'media', 'recent.jpg')));      // 1 h old stays (deep keeps 2 h)
  assert.equal(r.items.find((i) => i.label === 'database tidied').bytes, 40 * MB);

  let regular = null;
  await J.runJanitor({ root: s.root, rfDir: s.rf, tmpDir: s.tmp, pm2Logs: s.logs, now: NOW, env: {}, deps: { dbMaintenance: async (o) => { regular = o; return { bytes: 0, count: 0 }; } } });
  assert.deepEqual(regular, { compact: false });                           // 30-min runs only checkpoint
});

test('disk report lists the biggest space users', async () => {
  const s = server();
  const rep = await J.diskReport({ root: s.root, rfDir: s.rf, pm2Logs: s.logs });
  assert.equal(rep.rows[0].label, 'database backups');
  assert.ok(rep.rows.some((r) => r.label === 'message store (data/)'));
  assert.ok(rep.total > rep.rows[0].bytes);
  assert.equal(J.fmtBytes(1536 * MB), '1.50 GB');
  assert.equal(J.fmtBytes(5 * MB), '5.0 MB');
});

test('.clean reports what it freed and what uses the space', async () => {
  const sent = [];
  const mod = await loadModule('rf/commands/clean.js', { stubs: { '../lib/helpers.js': { reply: async (_s, _m, t) => sent.push(t) } } });
  const fake = {
    runJanitor: async ({ deep }) => ({ freed: 300 * MB, items: [{ label: 'message media cache', bytes: 250 * MB, count: 900 }, { label: 'PM2 logs emptied', bytes: 50 * MB, count: 1 }], deep }),
    diskReport: async () => ({ total: 1800 * MB, rows: [{ label: 'node_modules (bot code — normal)', bytes: 700 * MB }, { label: 'database backups', bytes: 300 * MB }] }),
    fmtBytes: J.fmtBytes,
  };
  await mod.handleClean({}, {}, ['deep'], {}, { janitor: fake });
  assert.match(sent[0], /🧹 \*Cleanup \(deep\) done\* — freed \*300\.0 MB\*\n┣ message media cache: 250\.0 MB \(900\)\n┗ PM2 logs emptied: 50\.0 MB \(1\)\n\n💾 \*Using the most space\* — total 1\.76 GB\n┣ node_modules \(bot code — normal\): 700\.0 MB\n┗ database backups: 300\.0 MB/);
});
