import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModule } from './support.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

const CHAT = 'fixture-chat@s.whatsapp.net';
const GROUP = 'fixture-group@g.us';

function stubs({ config = new Map(), cache = new Map(), relays = [], dms = [], downloads = [], downloadResult, contentDownload } = {}) {
  const key = (c, k) => `${c}\u0000${k}`;
  return {
    fs: { default: fs }, path: { default: nodePath }, url: { fileURLToPath },
    '@whiskeysockets/baileys': {
      async downloadContentFromMessage(node, kind) {
        downloads.push(['content', kind, node]);
        if (contentDownload) return contentDownload(node, kind);
        throw new Error('no fixture');
      },
      generateWAMessageFromContent: (jid, message) => ({ key: { id: `out-${relays.length + 1}`, remoteJid: jid }, message }),
      async downloadMediaMessage(m) {
        downloads.push(m);
        if (downloadResult instanceof Error) throw downloadResult;
        return downloadResult ?? Buffer.from('fixture-media');
      },
    },
    '../lib/helpers.js': {
      PREFIX: () => '.',
      async reply(sock, msg, content) { return sock.sendMessage(msg.key.remoteJid, typeof content === 'string' ? { text: content } : content); },
      async dmOwner(_sock, content) { dms.push(typeof content === 'string' ? { text: content } : content); },
      senderPhoneJid: (m) => m.key.participant || m.key.remoteJid,
      resolvePhoneJid: async (_s, j) => j,
      jidNum: (j) => String(j || '').split('@')[0].split(':')[0],
      groupMeta: async () => ({ subject: 'Fixture Group' }),
      fmtDT: () => 'Tue 01 Dec, 10:00',
    },
    '../db/queries.js': {
      GLOBAL: 'global',
      getConfig: (c, k, d = null) => config.has(key(c, k)) ? config.get(key(c, k)) : d,
      setConfig: (c, k, v) => config.set(key(c, k), String(v)),
      isToggled: (c, k, d = false) => { const v = config.get(key(c, k)); return v == null ? d : ['1', 'on', 'true'].includes(v); },
      getCachedMsg: (id) => cache.get(id) || null,
    },
  };
}

async function harness(opts = {}) {
  const state = { config: new Map(), cache: new Map(), relays: [], dms: [], downloads: [], ...opts };
  const mod = await loadModule('rf/commands/viewonce.js', { stubs: stubs(state), globals: { process: { env: opts.env || {} } } });
  const sent = [];
  const sock = {
    user: { id: '2340000000000:1@s.whatsapp.net' },
    async sendMessage(jid, content) { sent.push({ jid, content }); return { key: { id: 'r' } }; },
    async relayMessage(jid, message, o) { state.relays.push({ jid, message, o }); },
  };
  const cmd = (name) => mod.commands.find(c => c.name === name);
  return { ...state, mod, sock, sent, cmd };
}

const lib = () => loadModule('rf/lib/viewonce.js', { globals: { process: { env: {} } } });

test('viewOnceInfo recognises view-once text in every wire shape', async () => {
  const { viewOnceInfo } = await lib();
  const t = { extendedTextMessage: { text: 'secret', viewOnce: true } };
  for (const m of [
    { viewOnceMessageV2: { message: t } },
    { viewOnceMessage: { message: { extendedTextMessage: { text: 'secret' } } } },
    { viewOnceMessageV2Extension: { message: t } },
    t,
    { ephemeralMessage: { message: { viewOnceMessageV2: { message: t } } } },
  ]) {
    const info = viewOnceInfo(m);
    assert.equal(info.kind, 'text');
    assert.equal(info.viewOnce, true);
    assert.equal(info.text, 'secret');
  }
  assert.equal(viewOnceInfo({ conversation: 'hi' }).viewOnce, false);
  assert.equal(viewOnceInfo({ extendedTextMessage: { text: 'hi' } }).viewOnce, false);
  const img = viewOnceInfo({ imageMessage: { viewOnce: true, caption: 'c' } });
  assert.deepEqual([img.kind, img.viewOnce, img.text], ['image', true, 'c']);
  // WhatsApp sometimes strips the body from quoted view-once copies.
  for (const m of [{ viewOnceMessageV2: {} }, { viewOnceMessageV2: { message: {} } }]) {
    const e = viewOnceInfo(m);
    assert.equal(e.empty, true);
    assert.equal(e.viewOnce, true);
  }
});

test('buildViewOnceText always sets the inner flag; wrapper is configurable', async () => {
  const { buildViewOnceText } = await lib();
  assert.deepEqual(plain(buildViewOnceText('x')), { viewOnceMessageV2: { message: { extendedTextMessage: { text: 'x', viewOnce: true } } } });
  assert.ok(buildViewOnceText('x', { wrapper: 'v1' }).viewOnceMessage);
  assert.ok(buildViewOnceText('x', { wrapper: 'ext' }).viewOnceMessageV2Extension);
  assert.deepEqual(plain(buildViewOnceText('x', { wrapper: 'none' })), { extendedTextMessage: { text: 'x', viewOnce: true } });
});

test('.vo sends a real view-once text and removes the owner command', async () => {
  const h = await harness();
  const msg = { key: { id: 'cmd', remoteJid: CHAT, fromMe: true }, message: { conversation: '.vo meet at 6' } };
  await h.cmd('vo').execute(h.sock, msg, ['meet', 'at', '6']);
  assert.equal(h.relays.length, 1);
  assert.equal(h.relays[0].jid, CHAT);
  assert.deepEqual(plain(h.relays[0].message.viewOnceMessageV2.message.extendedTextMessage), { text: 'meet at 6', viewOnce: true });
  assert.deepEqual(plain(h.sent), [{ jid: CHAT, content: { delete: msg.key } }]);
});

test('.vo re-sends a replied text, targets numbers, and refuses bad input', async () => {
  const h = await harness();
  const base = { key: { id: 'c', remoteJid: CHAT, fromMe: false } };
  await h.cmd('vo').execute(h.sock, { ...base, message: { conversation: '.vo' } }, [], { quotedMessage: { conversation: 'quoted secret' } });
  assert.equal(h.relays[0].message.viewOnceMessageV2.message.extendedTextMessage.text, 'quoted secret');
  assert.equal(h.sent.length, 0); // non-owner sender: command message is left alone

  await h.cmd('vo').execute(h.sock, { ...base, message: { conversation: 'x' } }, ['to', '+234 801 234 5678', 'hello']);
  assert.equal(h.relays[1].jid, '2348012345678@s.whatsapp.net');
  assert.match(h.sent.at(-1).content.text, /sent to \+2348012345678/);

  await h.cmd('vo').execute(h.sock, { ...base, message: { conversation: 'x' } }, ['to', '08012345678', 'hello']);
  assert.match(h.sent.at(-1).content.text, /country code/);
  await h.cmd('vo').execute(h.sock, { ...base, message: { conversation: '.vo' } }, []);
  assert.match(h.sent.at(-1).content.text, /View-once text/);
  await h.cmd('vo').execute(h.sock, { ...base, message: { conversation: 'x' } }, ['y'.repeat(5000)]);
  assert.match(h.sent.at(-1).content.text, /too long/);
  assert.equal(h.relays.length, 2);
});

test('quotedViewOnceText falls back to the live cache only for withheld view-once text', async () => {
  const h = await harness();
  h.cache.set('withheld', { content: 'from cache', type: 'text' });
  h.cache.set('photo', { content: 'a caption', type: 'image' });
  h.cache.set('plain', { content: 'normal text', type: 'text' });
  const f = h.mod.quotedViewOnceText;
  assert.equal(f({ viewOnceMessageV2: { message: { extendedTextMessage: { text: 'inline', viewOnce: true } } } }, 'x').text, 'inline');
  assert.equal(f({ viewOnceMessageV2: {} }, 'withheld').text, 'from cache');
  assert.equal(f({ viewOnceMessageV2: {} }, 'photo').reason, 'withheld');
  assert.equal(f({ viewOnceMessageV2: {} }, 'missing').reason, 'withheld');
  assert.equal(f({ conversation: 'normal text' }, 'plain').reason, 'not-view-once');
  assert.equal(f({ viewOnceMessageV2: { message: { imageMessage: {} } } }, 'x').reason, 'media');
});

const incoming = (message, extra = {}) => ({
  key: { id: extra.id || 'in-1', remoteJid: extra.chat || GROUP, participant: '2348111111111@s.whatsapp.net', fromMe: !!extra.fromMe },
  pushName: 'Tolu', messageTimestamp: 1700000000, message,
});
const voText = { viewOnceMessageV2: { message: { extendedTextMessage: { text: 'only once', viewOnce: true } } } };

test('antivo capture is off by default, then forwards view-once text to the owner DM once', async () => {
  const h = await harness();
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText)), false);
  await h.cmd('antivo').execute(h.sock, { key: { remoteJid: GROUP } }, ['on']);
  assert.match(h.sent.at(-1).content.text, /ON\* in this chat/);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText)), true);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText)), false); // duplicate upsert
  assert.equal(h.dms.length, 1);
  assert.match(h.dms[0].text, /View-once text\*\nFrom: Tolu \(\+2348111111111\)\nChat: Fixture Group/);
  assert.match(h.dms[0].text, /only once$/);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 'mine', fromMe: true })), false);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming({ conversation: 'normal' }, { id: 'n' })), false);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 's', chat: 'status@broadcast' })), false);
});

test('antivo captures media with details, honours text-only mode and global switch', async () => {
  const h = await harness();
  await h.cmd('antivo').execute(h.sock, { key: { remoteJid: CHAT } }, ['global', 'on']);
  const photo = { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, caption: 'look' } } } };
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(photo, { id: 'p1', chat: CHAT })), true);
  assert.equal(h.downloads.length, 1);
  assert.equal(h.dms[0].image.toString(), 'fixture-media');
  assert.match(h.dms[0].caption, /View-once image\*\nFrom: Tolu.*\nChat: DM.*\n\nlook$/s);

  const voice = { viewOnceMessageV2: { message: { audioMessage: { viewOnce: true, ptt: true } } } };
  await h.mod.captureViewOnce(h.sock, incoming(voice, { id: 'a1', chat: CHAT }));
  assert.equal(h.dms[1].ptt, true);
  assert.match(h.dms[2].text, /View-once audio/); // details sent separately for captionless media

  await h.cmd('antivo').execute(h.sock, { key: { remoteJid: CHAT } }, ['mode', 'text']);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(photo, { id: 'p2', chat: CHAT })), false);
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 't2', chat: CHAT })), true);
  await h.cmd('antivo').execute(h.sock, { key: { remoteJid: CHAT } }, []);
  assert.match(h.sent.at(-1).content.text, /Global: \*ON\* · Mode: \*text\*/);
});

test('antivo to: copies go to the number or chat you pick, never back into their own chat; only the owner can change it', async () => {
  const h = await harness();
  h.config.set('global\u0000antivo', '1');
  const to = (args, chat = CHAT, fromMe = true) => h.cmd('antivo').execute(h.sock, { key: { remoteJid: chat, fromMe } }, ['to', ...args]);
  await to(['2348099999999'], CHAT, false);
  assert.match(h.sent.at(-1).content.text, /Only the bot owner's own WhatsApp/);
  await to(['08099999999']);
  assert.match(h.sent.at(-1).content.text, /full international number/);
  await to(['+234', '809', '999', '9999']);
  assert.match(h.sent.at(-1).content.text, /now go to \*\+2348099999999's DM\*/);

  let n = h.sent.length;
  assert.equal(await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 'x1' })), true);
  assert.equal(h.sent[n].jid, '2348099999999@s.whatsapp.net');
  assert.match(h.sent[n].content.text, /View-once text\*\nFrom: Tolu/);
  assert.equal(h.dms.length, 0);

  const VAULT = 'vault@g.us';
  await to(['here'], VAULT);
  assert.match(h.sent.at(-1).content.text, /now go to \*this chat\*\.\n_Everyone in that group will see them/);
  n = h.sent.length;
  await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 'x2' }));                 // from another group
  assert.equal(h.sent[n].jid, VAULT);
  await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 'x3', chat: VAULT }));     // sent IN the vault
  assert.equal(h.sent.length, n + 1);                                                  // …is never reposted there
  assert.equal(h.dms.length, 1);                                                       // it goes to the owner's DM

  const send = h.sock.sendMessage;
  h.sock.sendMessage = async () => { throw new Error('not in that group anymore'); };
  await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 'x4' }));
  assert.equal(h.dms.length, 2);                                                       // a failed delivery falls back to the DM
  h.sock.sendMessage = send;

  await h.cmd('antivo').execute(h.sock, { key: { remoteJid: CHAT, fromMe: true } }, []);
  assert.match(h.sent.at(-1).content.text, /Saved to: \*the group \*Fixture Group\*\*/);
  await to(['here'], '2340000000000@s.whatsapp.net');                                  // "here" in your own chat = your DM
  assert.match(h.sent.at(-1).content.text, /now go to \*your DM\*/);
  await h.mod.captureViewOnce(h.sock, incoming(voText, { id: 'x5' }));
  assert.equal(h.dms.length, 3);
});

test('antivo reports oversized and failed media instead of crashing', async () => {
  const big = await harness();
  big.config.set('global\u0000antivo', '1');
  await big.mod.captureViewOnce(big.sock, incoming({ viewOnceMessageV2: { message: { videoMessage: { viewOnce: true, fileLength: 60 * 1024 * 1024 } } } }));
  assert.equal(big.downloads.length, 0);
  assert.match(big.dms[0].text, /too large/);
  const bad = await harness({ downloadResult: new Error('expired') });
  bad.config.set('global\u0000antivo', '1');
  await bad.mod.captureViewOnce(bad.sock, incoming({ viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } }));
  assert.match(bad.dms[0].text, /couldn't be downloaded \(expired\)/);
});

test('.vv reveals view-once text here or to the owner, and refuses plain text', async () => {
  const cache = new Map([['gone', { content: 'cached secret', type: 'text' }]]);
  const vv = (await loadModule('plugins/vv.js', { stubs: stubs({ cache }), globals: { process: { env: {} } } })).default;
  const sent = [];
  const sock = { sendMessage: async (jid, content) => sent.push({ jid, content }) };
  const msg = (stanzaId) => ({ key: { remoteJid: CHAT }, message: { extendedTextMessage: { text: '.vv', contextInfo: { stanzaId } } } });
  const m = { chatID: CHAT, botID: 'owner@s.whatsapp.net' };

  await vv.execute(sock, msg('x'), [], { ...m, quotedMessage: voText });
  assert.deepEqual([sent[0].jid, /only once$/.test(sent[0].content.text)], [CHAT, true]);
  await vv.execute(sock, msg('gone'), ['me'], { ...m, quotedMessage: { viewOnceMessageV2: {} } });
  assert.equal(sent[1].jid, 'owner@s.whatsapp.net');
  assert.match(sent[1].content.text, /cached secret$/);
  await vv.execute(sock, msg('nope'), [], { ...m, quotedMessage: { viewOnceMessageV2: {} } });
  assert.match(sent[2].content.text, /hid that view-once text/);
  await vv.execute(sock, msg('x'), [], { ...m, quotedMessage: { conversation: 'hello' } });
  assert.match(sent[3].content.text, /not a view-once/);
});


// ── view-once media: saved on arrival, revealed in layers ────────────────────
const tmpDir = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'rf-vv-'));
const voImage = (extra = {}) => ({ viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, caption: 'cap', mimetype: 'image/jpeg', ...extra } } } });
async function* chunks(...parts) { for (const p of parts) yield Buffer.from(p); }

test('view-once media is saved the moment it arrives (not text, not status)', async () => {
  const dir = tmpDir();
  const h = await harness({ env: { VV_CACHE_DIR: dir } });
  const saved = await h.mod.cacheViewOnceMedia(h.sock, incoming(voImage({ mediaKey: Buffer.alloc(32, 1) }), { id: 'VO1', chat: CHAT }));
  assert.equal(saved.buffer.toString(), 'fixture-media');
  assert.equal(fs.readFileSync(nodePath.join(dir, 'VO1.bin'), 'utf8'), 'fixture-media');
  assert.equal(JSON.parse(fs.readFileSync(nodePath.join(dir, 'VO1.json'), 'utf8')).kind, 'image');
  assert.equal(await h.mod.cacheViewOnceMedia(h.sock, incoming(voText, { id: 'T1', chat: CHAT })), null);
  assert.equal(await h.mod.cacheViewOnceMedia(h.sock, incoming(voImage(), { id: 'S1', chat: 'status@broadcast' })), null);
  assert.equal(await h.mod.cacheViewOnceMedia(h.sock, incoming({ imageMessage: {} }, { id: 'P1', chat: CHAT })), null);
  const off = await harness({ env: { VV_CACHE_DIR: dir, VV_CACHE: '0' } });
  assert.equal(await off.mod.cacheViewOnceMedia(off.sock, incoming(voImage(), { id: 'VO2', chat: CHAT })), null);
});

test('.vv reveal order: saved copy → quoted copy with key → stored original (JSON-revived key)', async () => {
  const dir = tmpDir();
  // 1) saved on arrival wins even when the quote has no key at all
  const a = await harness({ env: { VV_CACHE_DIR: dir } });
  await a.mod.cacheViewOnceMedia(a.sock, incoming(voImage(), { id: 'SAVED', chat: CHAT }));
  let r = await a.mod.resolveViewOnceMedia(voImage(), 'SAVED');
  assert.deepEqual([r.ok, r.source, r.kind, r.buffer.toString()], [true, 'cache', 'image', 'fixture-media']);

  // 2) quote still carries a key → download it
  const b = await harness({ env: { VV_CACHE_DIR: dir }, contentDownload: () => chunks('from-', 'quote') });
  r = await b.mod.resolveViewOnceMedia(voImage({ mediaKey: Buffer.alloc(32, 7), directPath: '/x' }), 'NEW1');
  assert.deepEqual([r.ok, r.source, r.buffer.toString()], [true, 'quote', 'from-quote']);

  // 3) new WhatsApp: quote stripped → original from Mellow's store, key stored as {0:..,1:..}
  const stored = { message: { viewOnceMessageV2: { message: { videoMessage: { viewOnce: true, directPath: '/v', mediaKey: Object.fromEntries([...Buffer.alloc(32, 9)].map((v, i) => [i, v])) } } } } };
  const c = await harness({ env: { VV_CACHE_DIR: dir }, contentDownload: (node, kind) => {
    assert.ok(Buffer.isBuffer(node.mediaKey) && node.mediaKey.length === 32 && node.mediaKey[0] === 9);
    assert.equal(kind, 'video');
    return chunks('from-store');
  } });
  r = await c.mod.resolveViewOnceMedia(voImage(), 'NEW2', { getStoredMessage: async (id) => (id === 'NEW2' ? stored : null) });
  assert.deepEqual([r.ok, r.source, r.kind, r.buffer.toString()], [true, 'store', 'video', 'from-store']);
});

test('.vv failures say why: deleted by WhatsApp, no key anywhere, or not a view-once', async () => {
  const dir = tmpDir();
  const gone = await harness({ env: { VV_CACHE_DIR: dir }, contentDownload: () => { throw new Error('Failed to fetch stream: status code 410'); } });
  let r = await gone.mod.resolveViewOnceMedia(voImage({ mediaKey: Buffer.alloc(32, 1) }), 'X1', { getStoredMessage: async () => null });
  assert.equal(r.reason, 'expired');
  assert.match(gone.mod.revealFailureText(r.reason), /already deleted/);

  const none = await harness({ env: { VV_CACHE_DIR: dir } });
  r = await none.mod.resolveViewOnceMedia(voImage(), 'X2', { getStoredMessage: async () => null });
  assert.equal(r.reason, 'no-key');
  assert.match(r.detail, /cache: not saved \| quote: no media key \| store: original not saved/);
  assert.match(none.mod.revealFailureText(r.reason), /hides the key/);

  r = await none.mod.resolveViewOnceMedia({ imageMessage: { mediaKey: Buffer.alloc(32, 1) } }, 'X3', { getStoredMessage: async () => null });
  assert.equal(r.reason, 'not-view-once');
});

test('toBytes revives every way a key can come back from JSON', async () => {
  const { mod } = await harness();
  const want = Buffer.from([1, 2, 3]).toString('hex');
  for (const v of [Buffer.from([1, 2, 3]), new Uint8Array([1, 2, 3]), { type: 'Buffer', data: [1, 2, 3] }, { 0: 1, 1: 2, 2: 3 }, Buffer.from([1, 2, 3]).toString('base64')]) {
    assert.equal(mod.toBytes(v).toString('hex'), want);
  }
  assert.equal(mod.toBytes(null), null);
  assert.equal(mod.toBytes({}), null);
});

test('.vv sends the saved photo even when WhatsApp stripped the quoted copy', async () => {
  const dir = tmpDir();
  const h = await harness({ env: { VV_CACHE_DIR: dir } });
  await h.mod.cacheViewOnceMedia(h.sock, incoming(voImage(), { id: 'PIC1', chat: CHAT }));
  const vv = (await loadModule('plugins/vv.js', { stubs: stubs({}), globals: { process: { env: { VV_CACHE_DIR: dir } } } })).default;
  const sent = [];
  const sock = { sendMessage: async (jid, content) => sent.push({ jid, content }) };
  const msg = { key: { remoteJid: CHAT }, message: { extendedTextMessage: { text: '.vv', contextInfo: { stanzaId: 'PIC1' } } } };
  for (const quoted of [voImage(), { viewOnceMessageV2: {} }, { imageMessage: { mimetype: 'image/jpeg' } }]) {
    sent.length = 0;
    await vv.execute(sock, msg, ['me'], { chatID: CHAT, botID: 'owner@s.whatsapp.net', quotedMessage: quoted });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, 'owner@s.whatsapp.net');
    assert.equal(sent[0].content.image.toString(), 'fixture-media');
    assert.equal(sent[0].content.caption, 'cap');
  }
});
