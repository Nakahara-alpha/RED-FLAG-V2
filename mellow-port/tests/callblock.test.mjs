import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './support.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const OWNER = '2348000000001';

async function rig() {
  const store = new Map(), sent = [], dms = [];
  const mod = await loadModule('rf/commands/callblock.js', {
    stubs: {
      '../lib/helpers.js': {
        PREFIX: () => '.',
        async reply(sock, msg, text) { sent.push({ chat: msg.key.remoteJid, text }); },
        async dmOwner(_sock, text) { dms.push(text); },
        async resolvePhoneJid(_sock, jid) { return jid === '777000111@lid' ? '2348000000002@s.whatsapp.net' : jid; },
      },
      '../db/queries.js': {
        GLOBAL: 'global',
        getConfig: (_c, k, d) => (store.has(k) ? store.get(k) : d),
        setConfig: (_c, k, v) => store.set(k, String(v)),
      },
    },
  });
  const rejected = [], messaged = [];
  const sock = {
    user: { id: `${OWNER}:7@s.whatsapp.net`, lid: '99999:7@lid' },
    signalRepository: { lidMapping: { async getLIDForPN(pn) { return pn === '2348000000002@s.whatsapp.net' ? '777000111@lid' : null; } } },
    async rejectCall(id, from) { rejected.push([id, from]); },
    async sendMessage(to, c) { messaged.push([to, c.text]); },
    async groupMetadata() { return { subject: 'Class Rep GC' }; },
  };
  const run = (chat, args = [], ctx = {}, fromMe = true) =>
    mod.handleCallblock(sock, { key: { remoteJid: chat, fromMe }, message: { extendedTextMessage: { contextInfo: ctx } } }, args, { ctxInfo: ctx });
  const cfg = () => mod.loadCallblock();
  const call = (o) => ({ status: 'offer', id: `C${Math.random()}`, date: new Date(), from: '2348000000002:5@s.whatsapp.net', isVideo: false, isGroup: false, ...o });
  return { mod, sock, run, cfg, sent, dms, rejected, messaged, call, store };
}

test('.callblock in someone\'s chat blocks them; their calls are ended, voice or video, by number or LID', async () => {
  const h = await rig();
  await h.run('2348000000002@s.whatsapp.net');
  assert.match(h.sent.at(-1).text, /Calls from \*\+2348000000002\* will be ended automatically/);
  assert.deepEqual(plain(h.cfg().list[0].ids), ['pn:2348000000002', 'lid:777000111']);

  // Rings by phone number…
  let out = await h.mod.handleCalls(h.sock, [h.call({ id: 'A1' })]);
  assert.deepEqual(plain(h.rejected), [['A1', '2348000000002:5@s.whatsapp.net']]);
  // …or addressed by LID only (WhatsApp increasingly does this) → still them.
  out = await h.mod.handleCalls(h.sock, [h.call({ id: 'A2', from: '777000111:3@lid', isVideo: true })]);
  assert.equal(h.rejected.at(-1)[0], 'A2');
  // The same offer twice, the end of a call, or someone else: left alone.
  await h.mod.handleCalls(h.sock, [h.call({ id: 'A2' }), h.call({ id: 'A3', status: 'terminate' }), h.call({ id: 'A4', from: '2348000000003:1@s.whatsapp.net' })]);
  assert.deepEqual(plain(h.rejected.map((r) => r[0])), ['A1', 'A2']);
  assert.equal(h.cfg().list[0].declined, 2);
  assert.equal(h.cfg().declined, 2);
  // One note to you per caller per hour, with how to undo.
  assert.equal(h.dms.length, 1);
  assert.match(h.dms[0], /📵 Declined a call from \*\+2348000000002\*\.\n_\.callblock off 1 to let calls through/);
  assert.equal(out.length, 1);
});

test('reply / mention / number targets; group calls; list; unblock', async () => {
  const h = await rig();
  await h.run('grp@g.us', [], { participant: '2348000000003@s.whatsapp.net' });  // reply in a group
  await h.run(`${OWNER}@s.whatsapp.net`, ['2348000000004']);                     // a number, from your own chat
  await h.run('grp@g.us', ['group']);
  assert.match(h.sent.at(-1).text, /Group calls in \*Class Rep GC\* will be declined/);
  assert.deepEqual(plain(h.cfg().list.map((e) => e.label)), ['+2348000000003', '+2348000000004', 'Class Rep GC']);
  await h.run('grp@g.us', [], { participant: '2348000000003@s.whatsapp.net' });
  assert.match(h.sent.at(-1).text, /already declined/);

  // A group call started in that group by anyone → ended.
  await h.mod.handleCalls(h.sock, [h.call({ id: 'G1', from: '2348000000009:2@s.whatsapp.net', isGroup: true, groupJid: 'grp@g.us' })]);
  assert.equal(h.rejected.at(-1)[0], 'G1');

  await h.run(`${OWNER}@s.whatsapp.net`, ['list']);
  assert.match(h.sent.at(-1).text, /1\. 👤 \*\+2348000000003\*\n2\. 👤 \*\+2348000000004\*\n3\. 👥 \*Class Rep GC\* · 1 declined/);
  await h.run(`${OWNER}@s.whatsapp.net`, ['off', '2']);
  assert.match(h.sent.at(-1).text, /\+2348000000004\* can call you again/);
  await h.run('grp@g.us', ['off']);                                                // bare off in a group = the group
  assert.deepEqual(plain(h.cfg().list.map((e) => e.label)), ['+2348000000003']);
  await h.run(`${OWNER}@s.whatsapp.net`, ['off', `${OWNER}`]);
  assert.match(h.sent.at(-1).text, /isn't on your call block list/);
});

test('all on = decline every call; auto-reply message; notes can be turned off; owner only', async () => {
  const h = await rig();
  await h.run(`${OWNER}@s.whatsapp.net`, ['all', 'on']);
  assert.match(h.sent.at(-1).text, /All calls will be declined/);
  await h.run(`${OWNER}@s.whatsapp.net`, ['msg', "Can't", 'talk,', 'text', 'me']);
  await h.run(`${OWNER}@s.whatsapp.net`, ['notify', 'off']);
  await h.mod.handleCalls(h.sock, [h.call({ id: 'Z1', from: '2348000000005:1@s.whatsapp.net' })]);
  await h.mod.handleCalls(h.sock, [h.call({ id: 'Z2', from: '2348000000005:1@s.whatsapp.net' })]);
  assert.deepEqual(plain(h.rejected.map((r) => r[0])), ['Z1', 'Z2']);
  assert.deepEqual(plain(h.messaged), [['2348000000005@s.whatsapp.net', "Can't talk, text me"]]); // once per 10 min each
  assert.equal(h.dms.length, 0);
  // A call replayed after a reconnect (long over) is ignored.
  await h.mod.handleCalls(h.sock, [h.call({ id: 'Z3', offline: true, date: new Date(Date.now() - 5 * 60000) })]);
  assert.equal(h.rejected.length, 2);
  await h.run(`${OWNER}@s.whatsapp.net`, ['all', 'off']);
  await h.mod.handleCalls(h.sock, [h.call({ id: 'Z4', from: '2348000000005:1@s.whatsapp.net' })]);
  assert.equal(h.rejected.length, 2);
  await h.run('x@s.whatsapp.net', ['all', 'on'], {}, false);
  assert.match(h.sent.at(-1).text, /only works from the bot owner/);
  assert.equal(h.cfg().all, false);
});

test('a decline WhatsApp never answers does not hang the hook', async () => {
  const h = await rig();
  await h.run('2348000000002@s.whatsapp.net');
  h.sock.rejectCall = () => new Promise(() => {});
  const out = await h.mod.handleCalls(h.sock, [h.call({ id: 'H1' })], { timeoutMs: 20 });
  assert.deepEqual(plain(out), []);
});
