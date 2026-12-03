import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

// The flight recorder (started by the session guard) writes to a temp file in tests.
process.env.RF_BLACKBOX_FILE = path.join(os.tmpdir(), `rf-blackbox-${process.pid}.log`);


const D = await import(new URL('../rf/services/decrypt-watch.js', import.meta.url));
const R = await import(new URL('../rf/lib/relink.js', import.meta.url));
const G = await import(new URL('../rf/lib/session-guard.js', import.meta.url));

const MIN = 60000;
const quiet = () => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; return () => { console.log = l; console.error = e; }; };
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rf-decrypt-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OWN_PHONE = '2348000000001:0@s.whatsapp.net';
const OWN_LID_DEVICE = '99999999999999:3@lid';
const FRIEND = '2348000000002:0@s.whatsapp.net';

function harness({ failing = new Set(), env = {}, storeFlush = async () => true, bootAt = 0 } = {}) {
  const root = tmpRoot();
  let t = Date.UTC(2026, 11, 1, 13, 2);
  const calls = { deleted: [], asserted: [], prekeys: 0, ended: 0, exits: [], dms: [], relinks: [], janitor: 0 };
  const repo = {
    async decryptMessage({ jid }) { const why = failing.get?.(D.userOf(jid)) ?? (failing.has?.(D.userOf(jid)) ? 'Bad MAC' : null); if (why) throw new Error(why); return Buffer.from('ok'); },
    async decryptGroupMessage({ authorJid }) { if (failing.has?.(D.userOf(authorJid))) throw new Error('No SenderKeyRecord found for decryption'); return Buffer.from('ok'); },
    async deleteSession(jids) { calls.deleted.push(...jids); },
    lidMapping: { async getLIDForPN() { return null; } },
  };
  const sock = {
    user: { id: '2348000000001:7@s.whatsapp.net', lid: '99999999999999:7@lid' },
    signalRepository: repo,
    async assertSessions(jids, force) { calls.asserted.push([jids, force]); },
    async uploadPreKeysToServerIfRequired() { calls.prekeys++; },
    async digestKeyBundle() {},
    end() { calls.ended++; },
  };
  const opts = {
    root, now: () => t, bootAt, debounceMs: 60 * MIN, exitDelayMs: 0, env,
    dm: async (text) => { calls.dms.push(text); }, fmtTime: () => '14:02',
    exit: (c) => calls.exits.push(c),
    relink: async (o) => { calls.relinks.push(o); },
    repairDeps: { store: { flush: storeFlush, stats: () => ({ lastError: null }) }, statfs: () => ({ bavail: 1e9, bsize: 4096 }), runJanitor: async () => { calls.janitor++; } },
  };
  D._resetForTests();
  D.watchDecryption(sock, { creds: {} }, opts);
  const fail = async (jid, n = 1) => { for (let i = 0; i < n; i++) await assert.rejects(repo.decryptMessage({ jid })); };
  return { root, sock, repo, calls, opts, fail, advance: (ms) => { t += ms; }, now: () => t, step: () => G.sessionState(root).decrypt || {} };
}

test('your own phone failing 3 times in a row → keys repaired, you are told to resend; other people and duplicates are ignored', async () => {
  const restore = quiet();
  const h = harness({ failing: new Map([['2348000000002', 'Bad MAC'], ['2348000000001', 'Bad MAC']]) });
  await h.fail(FRIEND, 6);                                    // someone else's broken session: Baileys' own retry handles it
  assert.equal(await D.evaluate(), null);
  assert.equal(await h.repo.decryptMessage({ jid: '2348000000003:0@s.whatsapp.net' }).then(String), 'ok');
  await h.fail(OWN_PHONE, 2);
  assert.equal(await D.evaluate(), null);                     // two could be a hiccup
  await h.fail(OWN_PHONE, 1);
  assert.equal(await D.evaluate(), 'repaired');
  assert.deepEqual(h.calls.deleted, [OWN_PHONE]);
  assert.deepEqual(h.calls.asserted, [[[OWN_PHONE], true]]);  // fresh session built right away
  assert.equal(h.calls.prekeys, 1);
  assert.equal(h.calls.dms.length, 1);
  assert.match(h.calls.dms[0], /I couldn't read 3 of your messages\* since 14:02/);
  assert.match(h.calls.dms[0], /Resend your last command/);
  assert.equal(h.step().step, 1);
  restore();
});

test('duplicates ("Key used already") never count; a LID-addressed device of yours does', async () => {
  const restore = quiet();
  const h = harness({ failing: new Map([['2348000000001', 'Key used already or never filled'], ['99999999999999', 'Bad MAC']]) });
  await h.fail(OWN_PHONE, 5);
  assert.equal(await D.evaluate(), null);
  await h.fail(OWN_LID_DEVICE, 3);
  assert.equal(await D.evaluate(), 'repaired');
  assert.deepEqual(h.calls.deleted, [OWN_LID_DEVICE]);
  restore();
});

test('a success from the same device resets the count', async () => {
  const restore = quiet();
  const failing = new Map([['2348000000001', 'Bad MAC']]);
  const h = harness({ failing });
  await h.fail(OWN_PHONE, 2);
  failing.clear();
  await h.repo.decryptMessage({ jid: OWN_PHONE });
  failing.set('2348000000001', 'Bad MAC');
  await h.fail(OWN_PHONE, 2);
  assert.equal(await D.evaluate(), null);
  restore();
});

test('still failing after the repair → restart (after a short wait); after that restart → re-link by code', async () => {
  const restore = quiet();
  const failing = new Map([['2348000000001', 'Bad MAC']]);
  const h = harness({ failing });
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), 'repaired');
  const repairedAt = h.now();
  h.advance(MIN);
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), 'waiting');                // in-flight messages were sealed before the repair
  h.advance(3 * MIN);
  await h.fail(OWN_PHONE, 1);
  assert.equal(await D.evaluate(), 'restarting');
  await wait(5);
  assert.deepEqual(h.calls.exits, [1]);
  assert.equal(h.step().step, 2);
  assert.equal(h.step().restarts, 1);
  assert.ok(h.step().at > repairedAt);

  // PM2 brings it back up. Messages queued during the restart don't count...
  const bootAt = h.now() + 20000;
  const opts = { ...h.opts, bootAt };
  h.advance(30000);
  D._resetForTests();
  D.watchDecryption(h.sock, { creds: {} }, opts);
  h.sock.signalRepository.__rfWatched = false;               // fresh socket after a restart
  D.watchDecryption(h.sock, { creds: {} }, opts);
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), 'waiting');
  assert.equal(h.calls.relinks.length, 0);
  // ...but new ones failing after it means the link itself is broken.
  h.advance(2 * MIN);
  await h.fail(OWN_PHONE, 1);
  assert.equal(await D.evaluate(), 'relinking');
  await wait(5);
  assert.equal(h.calls.relinks.length, 1);
  assert.equal(h.calls.relinks[0].reason, 'Bad MAC');
  assert.equal(h.step().step, 3);
  // No second code storm while that offer stands.
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), null);
  restore();
});

test('RF_AUTO_RELINK=0 only explains how to re-link', async () => {
  const restore = quiet();
  const h = harness({ failing: new Map([['2348000000001', 'Bad MAC']]), env: { RF_AUTO_RELINK: '0' } });
  G.updateState({ decrypt: { step: 2, at: h.now() - 10 * MIN } }, h.root);
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), 'told');
  assert.equal(h.calls.relinks.length, 0);
  assert.match(h.calls.dms.at(-1), /PAIRING_NUMBER/);
  restore();
});

test('a restart is held back while keys exist only in memory (disk full)', async () => {
  const restore = quiet();
  const h = harness({ failing: new Map([['2348000000001', 'Bad MAC']]), storeFlush: async () => false });
  G.updateState({ decrypt: { step: 1, at: h.now() - 10 * MIN } }, h.root);
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), 'blocked');
  assert.deepEqual(h.calls.exits, []);
  assert.equal(h.calls.janitor, 1);
  assert.match(h.calls.dms.at(-1), /disk is full/);
  restore();
});

test('reading your messages again after a repair closes the episode', async () => {
  const restore = quiet();
  const failing = new Map([['2348000000001', 'Bad MAC']]);
  const h = harness({ failing });
  await h.fail(OWN_PHONE, 3);
  assert.equal(await D.evaluate(), 'repaired');
  failing.clear();
  h.advance(3 * MIN);
  await h.repo.decryptMessage({ jid: OWN_PHONE });
  assert.equal(await D.evaluate(), 'recovered');
  assert.equal(h.step().step, 0);
  assert.equal(h.step().fixedBy, 'key repair');
  assert.equal(D.decryptStatus().broken, false);
  restore();
});

// ── self re-link ─────────────────────────────────────────────────────────────
const fakeBaileys = {
  BufferJSON: { replacer: (_k, v) => v, reviver: (_k, v) => v },
  initAuthCreds: () => ({ noiseKey: { n: 1 }, signedIdentityKey: { public: 'new-pub' }, signedPreKey: { keyId: 1 }, registrationId: 777 }),
  proto: { Message: { AppStateSyncKeyData: { fromObject: (o) => o } } },
};
const oldCreds = () => ({ noiseKey: { n: 0 }, signedIdentityKey: { public: 'old-pub' }, signedPreKey: { keyId: 1 }, registrationId: 111, registered: true, me: { id: '2348000000001:7@s.whatsapp.net' } });

/** WhatsApp, simulated: a code is asked for; `phone` decides what happens next. */
function fakeWhatsApp(phone) {
  const sockets = [];
  const makeWASocket = (o) => {
    const ev = new EventEmitter();
    const s = { ev, o, n: sockets.length + 1, ended: 0, end() { s.ended++; }, async requestPairingCode(num) { s.asked = num; setTimeout(() => phone(s, sockets), 5); return 'ABCD1234'; } };
    sockets.push(s);
    setTimeout(() => (s.n === 1 || !o.auth.creds.account ? ev.emit('connection.update', { qr: 'ref' }) : ev.emit('connection.update', { connection: 'open' })), 5);
    return s;
  };
  return { sockets, makeWASocket };
}
const enterCode = (s) => {
  Object.assign(s.o.auth.creds, { me: { id: '2348000000001:12@s.whatsapp.net' }, account: { details: 'x' } });
  s.ev.emit('creds.update', {});
  s.ev.emit('connection.update', { isNewLogin: true, qr: undefined });
  s.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } });
};

test('self re-link: code DMed through the old link; once entered, the new link replaces the old one', async () => {
  const restore = quiet();
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'session'));
  fs.writeFileSync(path.join(root, 'session', 'creds.json'), JSON.stringify(oldCreds()));
  const dms = [], exits = [];
  let loggedOut = 0;
  const wa = fakeWhatsApp(enterCode);
  const old = { user: { id: '2348000000001:7@s.whatsapp.net' }, async logout() { loggedOut++; } };
  const r = await R.relinkByCode({ sock: old, state: { creds: oldCreds() }, root, reason: 'Bad MAC', dm: async (t) => dms.push(t), exit: (c) => exits.push(c),
    deps: { baileys: fakeBaileys, makeWASocket: wa.makeWASocket, pairingOptions: async () => ({ browser: ['Mac OS', 'Chrome', '14.4.1'] }) } });
  await wait(600);
  restore();
  assert.deepEqual(r, { ok: true });
  assert.equal(wa.sockets[0].asked, '2348000000001');
  assert.deepEqual(wa.sockets[0].o.browser, ['Mac OS', 'Chrome', '14.4.1']);
  assert.match(dms[0], /🔗 \*Re-link code: ABCD-1234\*/);
  assert.match(dms[0], /Link with phone number instead/);
  assert.match(dms[1], /✅ \*Linked\.\*/);
  const live = JSON.parse(fs.readFileSync(path.join(root, 'session', 'creds.json'), 'utf8'));
  assert.equal(live.me.id, '2348000000001:12@s.whatsapp.net');    // the new link is live
  assert.ok(fs.readdirSync(path.join(root, 'session-backups')).some((n) => n.startsWith('relinked-')));
  assert.ok(!fs.existsSync(path.join(root, 'session-relink')));
  assert.ok(G.isDead(oldCreds(), root));                           // the old link is never re-imported
  assert.equal(loggedOut, 1);                                      // and leaves Linked devices
  assert.deepEqual(exits, [1]);                                    // PM2 restarts into the new link
  assert.equal(G.sessionState(root).source, 'relink');
  assert.ok(globalThis.__rfRelinking);
  globalThis.__rfRelinking = null;
});

test('self re-link: no code entered → nothing changes', async () => {
  const restore = quiet();
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'session'));
  fs.writeFileSync(path.join(root, 'session', 'creds.json'), JSON.stringify(oldCreds()));
  const dms = [], exits = [];
  const wa = fakeWhatsApp((s) => s.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } }));
  const r = await R.relinkByCode({ sock: { async logout() { throw new Error('must not log out'); } }, state: { creds: oldCreds() }, root, dm: async (t) => dms.push(t), exit: (c) => exits.push(c), codes: 2,
    deps: { baileys: fakeBaileys, makeWASocket: wa.makeWASocket, pairingOptions: async () => ({}) } });
  restore();
  assert.deepEqual(r, { ok: false, reason: 'no code entered' });
  assert.equal(dms.filter((d) => /Re-link code/.test(d)).length, 2);
  assert.match(dms.at(-1), /No code was entered/);
  assert.deepEqual(exits, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'session', 'creds.json'), 'utf8')).registrationId, 111);
  assert.ok(!fs.existsSync(path.join(root, 'session-relink')));
});

test('the session guard leaves the new link alone when the old one is logged out by a re-link', async () => {
  const restore = quiet();
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'session'));
  fs.writeFileSync(path.join(root, 'session', 'creds.json'), JSON.stringify(oldCreds()));
  const exits = [];
  const sock = { ev: new EventEmitter() };
  G.attachSessionGuard(sock, { creds: oldCreds() }, { root, exit: (c) => exits.push(c) });
  globalThis.__rfRelinking = { at: Date.now() };
  sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await wait(1700);
  globalThis.__rfRelinking = null;
  restore();
  assert.deepEqual(exits, []);
  assert.ok(fs.existsSync(path.join(root, 'session', 'creds.json')));
});

test('self re-link: WhatsApp unreachable → says so (not "no code entered")', async () => {
  const restore = quiet();
  const root = tmpRoot();
  const dms = [];
  const makeWASocket = () => {
    const ev = new EventEmitter();
    setTimeout(() => ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } }), 5);
    return { ev, end() {}, async requestPairingCode() { throw new Error('never asked'); } };
  };
  const r = await R.relinkByCode({ sock: {}, state: { creds: oldCreds() }, root, dm: async (t) => dms.push(t), exit() {}, codes: 2,
    deps: { baileys: fakeBaileys, makeWASocket, pairingOptions: async () => ({}) } });
  restore();
  assert.deepEqual(r, { ok: false, reason: "couldn't reach WhatsApp" });
  assert.equal(dms.length, 1);
  assert.match(dms[0], /couldn't reach WhatsApp/);
});
