import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const A = await import(new URL('../rf/lib/auth-state.js', import.meta.url));

// Minimal stand-ins for Baileys' helpers (the real ones are checked against
// Baileys itself in the release check; here we test the storage behaviour).
const baileys = {
  BufferJSON: {
    replacer: (_k, v) => (v?.type === 'Buffer' && Array.isArray(v.data) ? { type: 'Buffer', data: Buffer.from(v.data).toString('base64') } : v),
    reviver: (_k, v) => (v?.type === 'Buffer' && typeof v.data === 'string' ? Buffer.from(v.data, 'base64') : v),
  },
  initAuthCreds: () => ({ fresh: true }),
  proto: { Message: { AppStateSyncKeyData: { fromObject: (o) => ({ ...o, decoded: true }) } } },
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rf-auth-'));
const files = (dir) => fs.readdirSync(dir).sort();

/** fs.promises wrapper whose writes can be made to fail like a full disk. */
function faultyFs() {
  const real = fs.promises;
  const f = { full: false, writes: 0 };
  const fail = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  f.api = {
    ...real,
    stat: real.stat, mkdir: real.mkdir, readdir: real.readdir, rm: real.rm, readFile: real.readFile, unlink: real.unlink,
    writeFile: async (file, data, o) => {
      f.writes++;
      if (f.full) { await real.writeFile(file, String(data).slice(0, 3), o); throw fail(); } // like a real ENOSPC: partial temp file
      return real.writeFile(file, data, o);
    },
    rename: real.rename,
  };
  return f;
}

test('same files and format as Baileys; nothing left half-written', async () => {
  const dir = tmp();
  const s = await A.useSafeMultiFileAuthState(dir, { baileys, log() {} });
  assert.deepEqual(s.state.creds, { fresh: true });
  s.state.creds.me = { id: '2348000000001:7@s.whatsapp.net' };
  await s.saveCreds();
  await s.state.keys.set({ session: { '2348000000002.0': { chain: Buffer.from('abc') } }, 'pre-key': { 5: { pub: 1 } }, 'app-state-sync-key': { 'AAA/B=': { keyData: 1 } } });
  assert.deepEqual(files(dir), ['app-state-sync-key-AAA__B=.json', 'creds.json', 'pre-key-5.json', 'session-2348000000002.0.json']);
  const got = await s.state.keys.get('session', ['2348000000002.0', 'missing']);
  assert.equal(got['2348000000002.0'].chain.toString(), 'abc');
  assert.equal(got.missing, null);
  assert.deepEqual((await s.state.keys.get('app-state-sync-key', ['AAA/B=']))['AAA/B='], { keyData: 1, decoded: true });
  await s.state.keys.set({ 'pre-key': { 5: null } });
  assert.ok(!files(dir).includes('pre-key-5.json'));
  // A fresh load reads back what was saved.
  const again = await A.useSafeMultiFileAuthState(dir, { baileys, log() {} });
  assert.deepEqual(again.state.creds, { fresh: true, me: { id: '2348000000001:7@s.whatsapp.net' } });
});

test('a full disk never empties a key file, keeps the newest keys in memory, and saves them once space is back', async () => {
  const dir = tmp();
  const f = faultyFs();
  let freed = 0;
  const s = await A.useSafeMultiFileAuthState(dir, { baileys, fs: f.api, retryMs: 60000, log() {}, freeSpace: async () => { freed++; return { freed: 1 }; } });
  await s.state.keys.set({ session: { peer: { v: 1 } } });
  const onDisk = fs.readFileSync(path.join(dir, 'session-peer.json'), 'utf8');

  f.full = true;
  await s.state.keys.set({ session: { peer: { v: 2 } } });          // must not throw (Baileys' own store rejects here)
  s.state.creds.counter = 9;
  await s.saveCreds();
  await s.settle();
  assert.equal(fs.readFileSync(path.join(dir, 'session-peer.json'), 'utf8'), onDisk); // old version intact, not truncated
  assert.deepEqual((await s.state.keys.get('session', ['peer'])).peer, { v: 2 });     // the live socket gets the NEW keys
  assert.equal(s.unsaved(), 2);
  assert.equal(freed, 1);                                              // janitor asked to free space
  assert.ok(!files(dir).some(n => n.endsWith('.rf-tmp')));             // partial temp files cleaned up

  f.full = false;
  assert.equal(await s.flush(), true);
  assert.equal(s.unsaved(), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session-peer.json'), 'utf8')), { v: 2 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8')).counter, 9);
  assert.ok(s.stats().failed >= 2); // the first tries plus the retry after freeing space
});

test('a removal that cannot land yet still reads as removed', async () => {
  const dir = tmp();
  const f = faultyFs();
  const s = await A.useSafeMultiFileAuthState(dir, { baileys, fs: { ...f.api, unlink: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } }, retryMs: 60000, log() {} });
  await s.state.keys.set({ 'pre-key': { 7: { k: 1 } } });
  await s.state.keys.set({ 'pre-key': { 7: null } });
  assert.equal((await s.state.keys.get('pre-key', ['7']))['7'], null);
  assert.equal(s.unsaved(), 1);
});

test('rapid writes to one key end with the last value; crash leftovers are cleared at start', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'session-x.json.123.4.rf-tmp'), '{"half');
  fs.writeFileSync(path.join(dir, 'session-bad.json'), '');                // emptied by an old in-place write
  const s = await A.useSafeMultiFileAuthState(dir, { baileys, log() {} });
  assert.ok(!files(dir).some(n => n.endsWith('.rf-tmp')));
  assert.equal((await s.state.keys.get('session', ['bad'])).bad, null);    // unreadable = missing, like Baileys
  await Promise.all([1, 2, 3, 4, 5].map(v => s.state.keys.set({ session: { x: { v } } })));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'session-x.json'), 'utf8')), { v: 5 });
  assert.equal(A.liveAuthStore(), s);
});

test('refuses a session path that is a file, like Baileys', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'session'), 'x');
  await assert.rejects(A.useSafeMultiFileAuthState(path.join(dir, 'session'), { baileys, log() {} }), /not a directory/);
});

test('a reconnect in the same process still sees keys that have not reached the disk', async () => {
  const dir = tmp();
  const f = faultyFs();
  const first = await A.useSafeMultiFileAuthState(dir, { baileys, fs: f.api, retryMs: 60000, log() {}, freeSpace: async () => ({}) });
  first.state.creds.nextPreKeyId = 1;
  await first.saveCreds();
  f.full = true;
  first.state.creds.nextPreKeyId = 31;
  await first.saveCreds();
  await first.state.keys.set({ 'pre-key': { 30: { k: 30 } } });
  await first.settle();
  const second = await A.useSafeMultiFileAuthState(dir, { baileys, fs: f.api, log() {} }); // Mellow's startBot() after a drop
  assert.equal(second.state.creds.nextPreKeyId, 31);
  assert.deepEqual((await second.state.keys.get('pre-key', ['30']))['30'], { k: 30 });
});

test('once the folder is swapped out (re-link), the old identity never writes into the new one', async () => {
  const parent = tmp();
  const dir = path.join(parent, 'session');
  const s = await A.useSafeMultiFileAuthState(dir, { baileys, log() {} });
  s.state.creds.me = { id: 'old:1@s.whatsapp.net' };
  await s.saveCreds();
  fs.renameSync(dir, path.join(parent, 'relinked-old'));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'creds.json'), '{"me":{"id":"new:2@s.whatsapp.net"}}');
  s.state.creds.lastAccountSyncTimestamp = 5;
  await s.saveCreds();                              // a late creds.update from the old socket
  await s.state.keys.set({ session: { peer: { old: true } } });
  assert.equal(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8'), '{"me":{"id":"new:2@s.whatsapp.net"}}');
  assert.deepEqual(files(dir), ['creds.json']);
  assert.equal(s.stats().closed, true);
});
