import test from 'node:test';
import assert from 'node:assert/strict';
import * as N from '../rf/lib/sticker-name.js';
import { loadModule } from './support.mjs';

const chunk = (id, data) => { const h = Buffer.alloc(8); h.write(id, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, Buffer.alloc(data.length & 1)]); };
const webp = (...chunks) => { const b = Buffer.concat(chunks), h = Buffer.alloc(12); h.write('RIFF'); h.writeUInt32LE(b.length + 4, 4); h.write('WEBP', 8); return Buffer.concat([h, b]); };
const lossless = (w, h) => { const d = Buffer.alloc(12); d[0] = 0x2f; d.writeUInt32LE(((w - 1) | ((h - 1) << 14) | (1 << 28)) >>> 0, 1); return webp(chunk('VP8L', d)); };
const lossy = (w, h) => { const d = Buffer.alloc(12); d.set([0x9d, 0x01, 0x2a], 3); d.writeUInt16LE(w, 6); d.writeUInt16LE(h, 8); return webp(chunk('VP8 ', d)); };
const nameOf = (b) => JSON.parse(b.subarray(b.indexOf('{"sticker-pack-id"'), b.lastIndexOf('}') + 1).toString('utf8'));

test('stickers without a name slot get one, with the right size', () => {
  for (const [make, alpha] of [[lossless, 0x10], [lossy, 0]]) {
    const out = N.nameSticker(make(512, 300), { pack: '𝐵𝑌 𝑅𝛯𝐷', author: 'Kazuma' });
    assert.equal(out.readUInt32LE(4) + 8, out.length);
    assert.equal(out.toString('latin1', 12, 16), 'VP8X');
    assert.equal(out[20], 0x08 | alpha);
    assert.deepEqual([out.readUIntLE(24, 3) + 1, out.readUIntLE(27, 3) + 1], [512, 300]);
    assert.equal(nameOf(out)['sticker-pack-name'], '𝐵𝑌 𝑅𝛯𝐷');
    const again = N.nameSticker(out, { pack: 'Two', author: 'B' });
    assert.equal(again.toString('latin1').split('EXIF').length, 2, 'the old name is replaced');
    assert.equal(nameOf(again)['sticker-pack-name'], 'Two');
  }
});

test('every outgoing sticker is named; other messages and chosen names are left alone', () => {
  process.env.STICKER_PACKNAME = 'Bot,Me';
  const theirs = N.nameSticker(lossy(512, 512), { pack: 'Theirs', author: 'X' });
  const sent = N.nameOutgoingSticker({ sticker: theirs, isAnimated: true });
  assert.deepEqual([nameOf(sent.sticker)['sticker-pack-name'], nameOf(sent.sticker)['sticker-pack-publisher'], sent.isAnimated], ['Bot', 'Me', true]);
  assert.deepEqual(N.nameOutgoingSticker({ sticker: theirs, keepName: true }), { sticker: theirs });
  const text = { text: 'hi' };
  assert.equal(N.nameOutgoingSticker(text), text);
  assert.equal(N.nameOutgoingSticker('hi'), 'hi');
  assert.deepEqual(N.nameOutgoingSticker({ sticker: { url: 'x' } }), { sticker: { url: 'x' } });
  delete process.env.STICKER_PACKNAME;
});

test('.take: bot name by default, or the one typed', async () => {
  const names = [], replies = [];
  const mod = await loadModule('rf/commands/take.js', {
    globals: { process: { env: { STICKER_PACKNAME: 'Bot,Me' } } },
    stubs: {
      '../lib/helpers.js': { reply: async (_s, _m, c) => { replies.push(c); }, PREFIX: () => '.' },
      './audio-sticker.js': { stickerExif() {}, addWebpExif() {} },
      './asticker.js': { resendSticker: async (_s, _m, mellow, n) => {
        if (mellow.fail) throw new Error('gone');
        if (!mellow.sticker) return false;
        names.push(`${n.pack}|${n.author}`); return true;
      } },
    },
  });
  for (const args of [[], ['Red', 'Flag'], ['Red', 'Flag', 'gang,', 'Me', 'too']]) await mod.handleTake({}, {}, args, { sticker: 1 });
  assert.deepEqual(names, ['Bot|Me', 'Red|Flag', 'Red Flag gang|Me too']);
  assert.deepEqual(replies, []);
  await mod.handleTake({}, {}, [], {});
  await mod.handleTake({}, {}, [], { fail: true });
  assert.match(replies[0], /Reply to a sticker/);
  assert.match(replies[1], /Couldn't rename that sticker: gone/);
});
