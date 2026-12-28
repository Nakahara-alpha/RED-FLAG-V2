import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './support.mjs';

// Tiny stand-ins: a one-table database and a codec that, like the real one, copies.
function fakeDb() {
  const t = new Map(), log = [];
  return { t, log, prepare: (sql) => ({
    run: (...a) => { log.push(sql); if (/^INSERT/.test(sql)) t.set(a[0], { sticker: a[1], ts: a[2] }); if (/^DELETE/.test(sql)) for (const [k, v] of t) if (v.ts < a[0]) t.delete(k); },
    get: (id) => t.get(id),
  }) };
}
const proto = { Message: { StickerMessage: { encode: (m) => ({ finish: () => Buffer.from(JSON.stringify(m)) }), decode: (b) => JSON.parse(b) } } };
async function load(db) {
  return loadModule('rf/services/sound-stickers.js', { stubs: {
    '../db/queries.js': { getDb: () => db },
    '../lib/helpers.js': { unwrapMessage: (m) => m?.ephemeralMessage?.message || m },
    '../lib/audio-sticker.js': { ensureAudioStickerProto() {}, soundStickerOf: (m) => { const s = m?.audioStickerMessage?.message?.stickerMessage || m?.stickerMessage; return s?.audioMessage ? s : null; } },
  } });
}
const sound = (n) => ({ audioStickerMessage: { message: { stickerMessage: { url: n, contextInfo: { participant: 'x' }, audioMessage: { url: `${n}-snd` } } } } });

test('incoming sound stickers are remembered by message ID and survive a restart; others are ignored', async () => {
  const db = fakeDb(), mod = await load(db);
  let on; mod.watchSoundStickers({ ev: { on: (_e, f) => { on = f; } } }, proto);
  on({ messages: [{ key: { id: 'A' }, message: sound('a') }, { key: { id: 'B' }, message: { stickerMessage: { url: 'b' } } }, { key: { id: 'C' }, message: { ephemeralMessage: { message: sound('c') } } }, {}, null] });
  assert.deepEqual([...db.t.keys()], ['A', 'C']);
  const again = await load(db); // new process, same database
  const got = JSON.parse(JSON.stringify(again.recallSoundSticker(proto, 'A')));
  assert.deepEqual(got, { url: 'a', audioMessage: { url: 'a-snd' } });
  assert.equal(again.recallSoundSticker(proto, 'B'), null);
  assert.equal(again.recallSoundSticker(proto, undefined), null);
});

test('a database problem never breaks a command', async () => {
  const mod = await load({ prepare() { throw new Error('locked'); } });
  assert.equal(mod.recallSoundSticker(proto, 'A'), null);
});
