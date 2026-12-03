import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadModule } from './support.mjs';

// The flight recorder (started by the session guard) writes to a temp file in tests.
process.env.RF_BLACKBOX_FILE = path.join(os.tmpdir(), `rf-blackbox-${process.pid}.log`);


const G = await import(new URL('../rf/lib/session-guard.js', import.meta.url));

const quiet = () => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; return () => { console.log = l; console.error = e; }; };
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rf-session-test-'));
const creds = (n = '2348000000001', reg = 1234, extra = {}) => JSON.stringify({
  noiseKey: { private: { type: 'Buffer', data: 'AA==' }, public: { type: 'Buffer', data: 'AQ==' } },
  signedIdentityKey: { private: { type: 'Buffer', data: 'Ag==' }, public: { type: 'Buffer', data: `pub-${n}-${reg}` } },
  signedPreKey: { keyId: 1 }, registrationId: reg, registered: true, me: { id: `${n}:7@s.whatsapp.net`, name: 'RF' }, ...extra,
});
function writeSession(root, files, dir = 'session') {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(root, dir, f), t);
}
const read = (root, f) => fs.readFileSync(path.join(root, 'session', f), 'utf8');
function withEnv(env, fn) {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] == null) delete process.env[k]; else process.env[k] = env[k]; }
  return Promise.resolve().then(fn).finally(() => { for (const k of Object.keys(env)) { if (saved[k] == null) delete process.env[k]; else process.env[k] = saved[k]; } });
}
const noFetch = async () => { throw new Error('network must not be used'); };
const env0 = { PAIRING_NUMBER: null, OWNER_NUMBER: null, SESSION_GIST_OWNER: null };

test('a valid local session is used as-is and never overwritten', () => withEnv(env0, async () => {
  const root = tmpRoot(), restoreLog = quiet();
  writeSession(root, { 'creds.json': creds(), 'pre-key-1.json': '{}' });
  const r = await G.prepareSession('Mellow~0123456789abcdef0123', { root, fetchFn: noFetch });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'local' });
  assert.equal(read(root, 'creds.json'), creds());
  assert.equal(fs.readFileSync(path.join(root, 'session-backups', '.gitignore'), 'utf8'), '*\n'); // never committed
}));

test('a corrupt creds.json is restored from the newest full snapshot, not re-downloaded', () => withEnv(env0, async () => {
  const root = tmpRoot(), restoreLog = quiet();
  writeSession(root, { 'creds.json': creds(), 'session-123.0.json': '{"s":1}', 'app-state-sync-key-AAA=.json': '{"k":1}', 'pre-key-9.json': '{"half' });
  const snap = G.snapshot(root);
  assert.equal(snap.ok, true);
  assert.equal(snap.skipped, 1); // half-written key file is never preserved
  fs.writeFileSync(path.join(root, 'session', 'creds.json'), '{"noiseKey": {"priv'); // crash mid-write
  const r = await G.prepareSession('0123456789abcdef0123', { root, fetchFn: noFetch });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'snapshot' });
  assert.equal(read(root, 'creds.json'), creds());
  assert.equal(read(root, 'session-123.0.json'), '{"s":1}');
  assert.ok(fs.readdirSync(path.join(root, 'session-backups')).some(n => n.startsWith('corrupt-')));
}));

test('snapshots keep only the newest 3', () => withEnv(env0, async () => {
  const root = tmpRoot();
  writeSession(root, { 'creds.json': creds() });
  for (let i = 0; i < 5; i++) { G.snapshot(root); await new Promise(r => setTimeout(r, 5)); }
  assert.equal(G.listSnapshots(root).length, 3);
}));

test('RF~ session IDs round-trip creds + app-state keys and import without any network', () => withEnv(env0, async () => {
  const src = tmpRoot();
  writeSession(src, { 'creds.json': creds(), 'app-state-sync-key-AB+c=.json': '{"keyData":1}', 'pre-key-1.json': '{}', 'session-9.0.json': '{}' });
  const { files } = G.exportFiles(src);
  assert.deepEqual(Object.keys(files).sort(), ['app-state-sync-key-AB+c=.json', 'creds.json']);
  const id = G.encodeSessionId(files);
  assert.match(id, /^RF~[A-Za-z0-9_-]+$/);
  assert.doesNotMatch(id, /mellow/i);
  assert.deepEqual(G.decodeSessionId(id), files);
  const root = tmpRoot(), restoreLog = quiet();
  const r = await G.prepareSession(id, { root, fetchFn: noFetch });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'session-id' });
  assert.equal(read(root, 'app-state-sync-key-AB+c=.json'), '{"keyData":1}');
  assert.equal(G.sessionState(root).source, 'session-id:rf');
}));

test('SESSION_ID shapes are recognised', () => {
  const hex = 'a3f1c2d4e5f60718293a4b5c6d7e8f90';
  assert.deepEqual(G.parseSessionId(hex), { kind: 'gist', owner: null, id: hex });
  assert.deepEqual(G.parseSessionId(`Mellow~${hex}`), { kind: 'gist', owner: null, id: hex });
  assert.deepEqual(G.parseSessionId(`https://gist.github.com/someone/${hex}`), { kind: 'gist', owner: 'someone', id: hex });
  assert.equal(G.parseSessionId(Buffer.from(creds()).toString('base64')).kind, 'creds');
  assert.equal(G.parseSessionId(`Bot!${zlib.gzipSync(creds()).toString('base64')}`).kind, 'creds');
  assert.equal(G.parseSessionId('RF~abc').kind, 'rf');
  assert.equal(G.parseSessionId('').kind, 'none');
  assert.equal(G.parseSessionId('hello world').kind, 'unknown');
});

test('gist import: any account via the API, raw fallback, transient errors retry later', () => withEnv(env0, async () => {
  const hex = 'a3f1c2d4e5f60718293a4b5c6d7e8f90';
  const ok = (body, json = true) => ({ ok: true, status: 200, json: async () => body, text: async () => (json ? JSON.stringify(body) : body) });
  const restoreLog = quiet();
  // API returns the full gist (creds + key file from a full-session generator).
  let root = tmpRoot();
  let r = await G.prepareSession(hex, { root, delays: [0], fetchFn: async (u) => {
    assert.match(u, /api\.github\.com\/gists\//);
    return ok({ files: { 'creds.json': { content: creds() }, 'app-state-sync-key-Z.json': { content: '{"z":1}' }, '../evil.json': { content: 'x' } } });
  } });
  assert.equal(r.source, 'session-id');
  assert.equal(read(root, 'app-state-sync-key-Z.json'), '{"z":1}');
  assert.ok(!fs.existsSync(path.join(root, 'evil.json')));
  // API rate-limited → raw URL under the generator account.
  root = tmpRoot();
  const seen = [];
  r = await G.prepareSession(hex, { root, delays: [0], fetchFn: async (u) => {
    seen.push(u);
    if (u.includes('api.github.com')) return { ok: false, status: 403 };
    return ok(creds(), false);
  } });
  assert.equal(r.source, 'session-id');
  assert.ok(seen.some(u => u === `https://gist.githubusercontent.com/DemmyJay-99/${hex}/raw/creds.json`));
  // Network down → not fatal, not pairing: wait and retry the same ID.
  root = tmpRoot();
  await withEnv({ PAIRING_NUMBER: '2348000000001' }, async () => {
    r = await G.prepareSession(hex, { root, delays: [0], fetchFn: async () => { throw new Error('getaddrinfo EAI_AGAIN'); } });
  });
  restoreLog();
  assert.equal(r.ok, false);
  assert.equal(r.retryMs, 60000);
  assert.match(r.reason, /EAI_AGAIN/);
}));

test('a deleted gist falls back to pairing, or explains what to do', () => withEnv(env0, async () => {
  const hex = 'a3f1c2d4e5f60718293a4b5c6d7e8f90';
  const gone = async () => ({ ok: false, status: 404 });
  const restoreLog = quiet();
  let r = await G.prepareSession(hex, { root: tmpRoot(), delays: [0], fetchFn: gone });
  assert.equal(r.ok, false);
  assert.match(r.reason, /SESSION_ID .*PAIRING_NUMBER/);
  await withEnv({ PAIRING_NUMBER: '+234 800 000 0001' }, async () => {
    r = await G.prepareSession(hex, { root: tmpRoot(), delays: [0], fetchFn: gone });
  });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'pairing' });
}));

test('logged-out sessions are never reused: not from disk, snapshots, or the same SESSION_ID', () => withEnv(env0, async () => {
  const root = tmpRoot(), restoreLog = quiet();
  writeSession(root, { 'creds.json': creds() });
  G.snapshot(root);
  G.markDead(JSON.parse(creds()), root);
  const id = G.encodeSessionId({ 'creds.json': creds() });
  let r = await G.prepareSession(id, { root, fetchFn: noFetch });
  assert.equal(r.ok, false);
  assert.ok(fs.readdirSync(path.join(root, 'session-backups')).some(n => n.startsWith('logged-out-')));
  // A NEW session (different registration) imports fine.
  r = await G.prepareSession(G.encodeSessionId({ 'creds.json': creds('2348000000001', 999) }), { root, fetchFn: noFetch });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'session-id' });
}));

test('a SESSION_ID for another number is refused when OWNER_NUMBER is set', () => withEnv({ ...env0, OWNER_NUMBER: '2348111111111' }, async () => {
  const restoreLog = quiet();
  const r = await G.prepareSession(G.encodeSessionId({ 'creds.json': creds('2349999999999') }), { root: tmpRoot(), fetchFn: noFetch });
  restoreLog();
  assert.equal(r.ok, false);
}));

test('a confirmed link (creds.account) counts even without Mellow\'s "registered" flag', () => withEnv(env0, async () => {
  const root = tmpRoot(), restoreLog = quiet();
  writeSession(root, { 'creds.json': creds('2348000000001', 1, { registered: false, account: { details: 'x' } }) });
  const r = await G.prepareSession('', { root, fetchFn: noFetch });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'local' });
}));

test('half-finished pairing folders are cleared instead of blocking boot', () => withEnv({ ...env0, PAIRING_NUMBER: '2348000000001' }, async () => {
  const root = tmpRoot(), restoreLog = quiet();
  // requestPairingCode() writes a placeholder me before the code is entered.
  writeSession(root, { 'creds.json': creds('2348000000001', 1, { registered: false, me: { id: '2348000000001@s.whatsapp.net', name: '~' } }) });
  const r = await G.prepareSession('', { root, fetchFn: noFetch, fetchVersion: async () => ({ version: [2, 3000, 1099999999] }) });
  restoreLog();
  assert.deepEqual(r, { ok: true, source: 'pairing' });
  assert.ok(!fs.existsSync(path.join(root, 'session')));
  // The pairing socket looks like desktop Chrome on the current WhatsApp Web.
  assert.deepEqual(globalThis.__rfPairing, { browser: ['Mac OS', 'Chrome', '14.4.1'], version: [2, 3000, 1099999999] });
  // ...and the override is cleared once a real session exists.
  writeSession(root, { 'creds.json': creds() });
  await G.prepareSession('', { root, fetchFn: noFetch });
  assert.equal(globalThis.__rfPairing, null);
}));

test('pairing: a local-format number is refused clearly; version lookup failure is harmless', () => withEnv({ ...env0, PAIRING_NUMBER: '08012345678' }, async () => {
  const restoreLog = quiet();
  const bad = await G.prepareSession('', { root: tmpRoot(), fetchFn: noFetch });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /international number .*no leading 0/);
  await withEnv({ PAIRING_NUMBER: '2348012345678', PAIRING_BROWSER: 'safari' }, async () => {
    const r = await G.prepareSession('', { root: tmpRoot(), fetchFn: noFetch, fetchVersion: async () => { throw new Error('offline'); } });
    assert.deepEqual(r, { ok: true, source: 'pairing' });
    assert.deepEqual(globalThis.__rfPairing, { browser: ['Mac OS', 'Safari', '14.4.1'] });
  });
  restoreLog();
}));

function fakeSock() {
  const ev = new EventEmitter();
  const codes = [];
  return { ev, codes, requestPairingCode: async (n) => { codes.push(n); return 'ABCD1234'; } };
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('live guard: snapshot on connect, retire + restart on logout, a replaced copy stands down, pairing code once', () => withEnv(env0, async () => {
  const restoreLog = quiet();
  const root = tmpRoot();
  writeSession(root, { 'creds.json': creds() });
  const exits = [];
  const sock = fakeSock();
  const state = { creds: JSON.parse(creds()) };
  G.attachSessionGuard(sock, state, { root, exit: (c) => exits.push(c) });
  sock.ev.emit('connection.update', { connection: 'open' });
  assert.equal(G.listSnapshots(root).length, 1);
  sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await wait(1600);
  assert.deepEqual(exits, [1]);
  assert.ok(G.isDead(state.creds, root));
  assert.ok(!fs.existsSync(path.join(root, 'session')));

  const s2 = fakeSock(), exits2 = [];
  G.attachSessionGuard(s2, state, { root, exit: (c) => exits2.push(c) });
  for (let i = 0; i < 4; i++) s2.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } });
  await wait(600);
  assert.deepEqual(exits2, [1]);
  // The restart PM2 does next must stand down instead of fighting again.
  writeSession(root, { 'creds.json': creds('2348000000001', 4321) });
  const paused = await G.prepareSession('', { root, fetchFn: noFetch });
  assert.equal(paused.ok, false);
  assert.match(paused.reason, /standing down/);
  assert.ok(paused.retryMs > 14 * 60 * 1000 && paused.retryMs <= 15 * 60 * 1000);

  await withEnv({ PAIRING_NUMBER: '+234 800 000 0001' }, async () => {
    const s3 = fakeSock();
    G.attachSessionGuard(s3, { creds: { registered: false } }, { root, exit() {} }); // not linked yet
    s3.ev.emit('connection.update', { qr: 'q1' });
    s3.ev.emit('connection.update', { qr: 'q2' });
    await wait(20);
    assert.deepEqual(s3.codes, ['2348000000001']);
  });
  restoreLog();
}));

test('waitAndExit never runs npm stop; it exits 1 for PM2 to retry', async () => {
  const restoreLog = quiet();
  const exits = [];
  void G.waitAndExit({ reason: 'x', retryMs: 10 }, { exit: (c) => exits.push(c) });
  await wait(30);
  restoreLog();
  assert.deepEqual(exits, [1]);
});

test('.session id goes only to the owner\'s own chat; non-owner devices are refused', async () => {
  const sent = [], written = [];
  const mod = await loadModule('rf/commands/session.js', {
    stubs: {
      fs: { default: { mkdirSync() {} } }, path: { default: path },
      '../lib/helpers.js': { PREFIX: () => '.', ownerJid: () => 'self@s.whatsapp.net', fmtDT: () => 'now',
        async reply(sock, msg, c) { return sock.sendMessage(msg.key.remoteJid, { text: c }); } },
      '../lib/session-guard.js': {
        sessionStatus: () => ({ ok: true, account: '2348000000001', state: { source: 'snapshot' }, snapshots: 2, sessionIdKind: 'gist', pairing: false, loggedOut: 0 }),
        snapshot: () => ({ ok: true, files: 12, skipped: 0 }),
        exportFiles: () => ({ files: { 'creds.json': '{}' }, creds: { me: { id: '2348000000001:3@s.whatsapp.net' } } }),
        encodeSessionId: () => 'RF~fixture', rootDir: () => '/fixture',
      },
    },
  });
  const sock = { sendMessage: async (jid, content) => { sent.push({ jid, text: content.text }); } };
  const run = (args, fromMe = true, chat = 'group@g.us') =>
    mod.handleSession(sock, { key: { remoteJid: chat, fromMe } }, args, {}, { writeFile: (f, t) => written.push([f, t]) });

  await run(['id'], false);
  assert.match(sent[0].text, /only work from the bot owner/);
  await run(['id']);
  assert.deepEqual(sent.slice(1).map(s => s.jid), ['self@s.whatsapp.net', 'self@s.whatsapp.net', 'group@g.us']);
  assert.equal(sent[2].text, 'RF~fixture');
  assert.match(sent[3].text, /Not posted here/);
  assert.ok(!sent.some(s => s.jid === 'group@g.us' && /RF~/.test(s.text)));
  assert.deepEqual(written[0], ['/fixture/session-backups/SESSION_ID.txt', 'RF~fixture\n']);
  await run([]);
  assert.match(sent.at(-1).text, /Account: \+2348000000001 · ✅ healthy\nCame from: snapshot/);
  await run(['backup']);
  assert.match(sent.at(-1).text, /snapshot saved \(12 files\)/);
});

test('.session shows whether your messages decrypt; .session repair / relink run on demand', async () => {
  const sent = [];
  const mod = await loadModule('rf/commands/session.js', {
    stubs: {
      fs: { default: { mkdirSync() {} } }, path: { default: path },
      '../lib/helpers.js': { PREFIX: () => '.', ownerJid: () => 'self@s.whatsapp.net', fmtDT: (t) => `T${t}`,
        async reply(sock, msg, c) { return sock.sendMessage(msg.key.remoteJid, { text: c }); } },
      '../lib/session-guard.js': {
        sessionStatus: () => ({ ok: true, account: '2348000000001', state: { lastOpenAt: 5 }, snapshots: 1, sessionIdKind: 'rf', pairing: false, loggedOut: 0 }),
        snapshot() {}, exportFiles() {}, encodeSessionId() {}, rootDir: () => '/fixture',
      },
    },
  });
  const sock = { sendMessage: async (jid, content) => { sent.push({ jid, text: content.text }); } };
  const run = (args, deps = {}) => mod.handleSession(sock, { key: { remoteJid: 'self@s.whatsapp.net', fromMe: true } }, args, {}, deps);

  await run([], { health: async () => ({ decrypt: { broken: true, fails: 4, since: 7, reason: 'Bad MAC', step: 1, stepAt: 9 }, store: { unsaved: 3, lastError: 'ENOSPC' } }) });
  assert.match(sent.at(-1).text, /Reading your messages: ⚠️ 4 failed since T7 \(Bad MAC\) · keys repaired T9/);
  assert.match(sent.at(-1).text, /⚠️ 3 session key\(s\) not on disk yet \(ENOSPC\)/);
  assert.match(sent.at(-1).text, /\.session relink\* — move me to a fresh link/);
  await run([], { health: async () => ({ decrypt: { broken: false, step: 0, fixedAt: 11, fixedBy: 're-link' }, store: { unsaved: 0 } }) });
  assert.match(sent.at(-1).text, /Reading your messages: ✅ fine \(last fix: re-link, T11\)/);
  await run([], { health: async () => null });            // health unavailable → status still works
  assert.match(sent.at(-1).text, /✅ healthy/);

  let asked = null;
  await run(['repair'], { repair: async (v, why) => { asked = why; return { done: ['pending keys saved', 'pre-keys checked'] }; } });
  assert.equal(asked, 'manual');
  assert.match(sent.at(-1).text, /Session check done:\* pending keys saved, pre-keys checked/);

  const started = [];
  const relink = { relinkRunning: () => started.length > 0, startRelink: async (o) => { started.push(o); await o.dm('code here'); } };
  await run(['relink'], { relink });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(started.length, 1);
  assert.equal(started[0].manual, true);
  assert.ok(sent.some((s) => s.jid === 'self@s.whatsapp.net' && s.text === 'code here'));
  assert.match(sent.find((s) => /Sending a link code/.test(s.text)).text, /Link with phone number instead/);
  await run(['relink'], { relink });
  assert.match(sent.at(-1).text, /already waiting for its code/);
});
