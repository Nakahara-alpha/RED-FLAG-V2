import test from 'node:test';
import assert from 'node:assert/strict';
import nodePath from 'node:path';
import crypto from 'node:crypto';
import { loadModule } from './support.mjs';

const CHAT = 'fixture@s.whatsapp.net';

async function harness(over = {}) {
  const replies = [], relays = [], uploads = [], calls = [];
  const mod = await loadModule('rf/commands/asticker.js', {
    stubs: {
      '@whiskeysockets/baileys': { downloadContentFromMessage() {}, prepareWAMessageMedia() {}, proto: {} },
      '../lib/helpers.js': {
        PREFIX: () => '.',
        unwrapMessage: (m) => m?.ephemeralMessage?.message || m,
        async reply(_s, _m, c) { replies.push(typeof c === 'string' ? c : c.text); },
      },
      '../lib/audio-sticker.js': {
        STICKER_SECONDS: 15,
        ensureAudioStickerProto() { calls.push('ensure'); },
        buildAudioSticker: (_p, sticker, audio) => ({ audioStickerMessage: { sticker, audio } }),
        runFfmpeg: async (buf, args) => { calls.push(['ffmpeg', args.slice(0, 2).join(' ')]); return Buffer.from(`trim:${buf}`); },
        toVoiceOpus: async (buf) => Buffer.from(`opus:${buf}`),
        videoToAnimatedWebp: async (buf, opts = {}) => { calls.push(['webp', JSON.parse(JSON.stringify(opts))]); return Buffer.from(`webp:${buf}`); },
        imageToCroppedWebp: async (buf, crop, ext) => Buffer.from(`crop${JSON.stringify(crop)}.${ext}:${buf}`),
        hasAudioStream: async () => over.audible ?? true,
        stickerExif: () => Buffer.from('exif'),
        addWebpExif: (w) => Buffer.from(`${w}+exif`),
      },
      './sticker.js': { makeNoCropSticker: async (buf) => Buffer.from(`still:${buf}`) },
    },
    globals: { process: { env: {} } },
  });
  const deps = {
    download: async (node, type) => Buffer.from(`${type}:${node.tag || 'x'}`),
    prepareWAMessageMedia: async (content) => {
      uploads.push(content);
      return content.audio ? { audioMessage: { up: String(content.audio) } } : { stickerMessage: { up: String(content.sticker) } };
    },
    ...over.deps,
  };
  const sock = { waUploadToServer() {}, relayMessage: async (jid, content) => { relays.push({ jid, content }); } };
  const run = (quotedMessage, args = [], sender = 'alice') =>
    mod.handleAsticker(sock, { key: { remoteJid: CHAT } }, args, { chatID: CHAT, senderID: sender, quotedMessage }, deps);
  return { mod, run, replies, relays, uploads, calls };
}

test('a video with sound becomes a sound sticker of its own audio', async () => {
  const h = await harness();
  await h.run({ videoMessage: { tag: 'clip', mimetype: 'video/mp4' } });
  assert.equal(h.relays.length, 1);
  const { sticker, audio } = h.relays[0].content.audioStickerMessage;
  assert.equal(sticker.up, 'webp:video:clip+exif');
  assert.equal(audio.up, 'opus:video:clip');
  assert.ok(h.calls.includes('ensure'));
  assert.equal(h.uploads.find(u => u.audio).ptt, true);
});

test('save a voice note, then put it on a sticker, an image, or a silent video', async () => {
  const h = await harness({ audible: false });
  await h.run({ ephemeralMessage: { message: { audioMessage: { tag: 'vn', ptt: true, mimetype: 'audio/ogg' } } } });
  assert.match(h.replies[0], /Sound saved \(voice note/);

  await h.run({ stickerMessage: { url: 'u', contextInfo: { quoted: 1 } } });
  assert.equal(h.relays[0].content.audioStickerMessage.sticker.url, 'u');
  assert.equal(h.relays[0].content.audioStickerMessage.sticker.contextInfo, undefined);
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'opus:audio:vn');

  await h.run({ imageMessage: { tag: 'pic' } });
  assert.equal(h.relays[1].content.audioStickerMessage.sticker.up, 'still:image:pic');

  await h.run({ videoMessage: { tag: 'gif', gifPlayback: true } });
  assert.equal(h.relays[2].content.audioStickerMessage.audio.up, 'opus:audio:vn');

  // Saved sounds are per person.
  await h.run({ stickerMessage: { url: 'u' } }, [], 'bob');
  assert.match(h.replies.at(-1), /No saved sound yet/);
});

test('"saved" overrides a video\'s own sound; a start time trims first', async () => {
  const h = await harness();
  await h.run({ audioMessage: { tag: 'song', mimetype: 'audio/mpeg' } }, ['1:05']);
  assert.deepEqual(h.calls.find(c => Array.isArray(c)), ['ffmpeg', '-ss 65']);
  assert.match(h.replies[0], /audio from 1:05/);
  await h.run({ videoMessage: { tag: 'clip' } }, ['saved']);
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'opus:trim:audio:song');
});

test('helpful replies for no reply, silent video without saved sound, clear/status, and errors', async () => {
  const h = await harness({ audible: false, deps: { download: async () => { throw new Error('that file is too big (max 30 MB)'); } } });
  await h.run(undefined);
  assert.match(h.replies[0], /Sound stickers/);
  await h.run({ videoMessage: {} });
  assert.match(h.replies[1], /too big/);
  const g = await harness({ audible: false });
  await g.run({ videoMessage: { tag: 'silent' } });
  assert.match(g.replies[0], /has no sound/);
  await g.run(undefined, ['status']);
  assert.match(g.replies[1], /No saved sound/);
  await g.run({ audioMessage: {} });
  await g.run(undefined, ['status']);
  assert.match(g.replies[3], /You have a saved sound/);
  await g.run(undefined, ['clear']);
  await g.run({ stickerMessage: {} });
  assert.match(g.replies.at(-1), /No saved sound yet/);
  assert.equal(g.relays.length, 0);
});

test('crop / position / length / start options reach the video, image and sound', async () => {
  const h = await harness();
  await h.run({ videoMessage: { tag: 'wide' } }, ['crop', 'right', '0:12', '6s']);
  assert.deepEqual(h.calls.find(c => c[0] === 'webp')[1], { seconds: 6, start: 12, crop: { x: 1, y: 0.5, zoom: 1 } }); // picture starts at 0:12 too
  assert.deepEqual(h.calls.find(c => c[0] === 'ffmpeg'), ['ffmpeg', '-ss 12']);               // and so does the sound
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'opus:trim:video:wide');

  const g = await harness();
  await g.run({ audioMessage: { tag: 'vn', ptt: true } }, ['8s']);
  assert.match(g.replies[0], /up to 8s/);
  await g.run({ imageMessage: { tag: 'pic', mimetype: 'image/png' } }, ['crop', '30%']);
  assert.equal(g.relays[0].content.audioStickerMessage.sticker.up, 'crop{"x":0.3,"y":0.3,"zoom":1}.png:image:pic');
  await g.run({ imageMessage: { tag: 'pic' } }, []);
  assert.equal(g.relays[1].content.audioStickerMessage.sticker.up, 'still:image:pic'); // default = whole image
});

test('parseOptions reads any mix of options', async () => {
  const { mod } = await harness();
  const o = (...a) => JSON.parse(JSON.stringify(mod.parseOptions(a)));
  const base = { start: null, videoStart: null, soundStart: null, seconds: 15, crop: null, useSaved: false };
  assert.deepEqual(o(), base);
  const c = (x, y, zoom = 1) => ({ x, y, zoom });
  assert.deepEqual(o('crop'), { ...base, crop: c(0.5, 0.5) });
  assert.deepEqual(o('left'), { ...base, crop: c(0, 0.5) });
  assert.deepEqual(o('crop', 'bottom', '1:05', '20s', 'saved'), { ...base, start: 65, videoStart: 65, soundStart: 65, crop: c(0.5, 1), useSaved: true });
  assert.deepEqual(o('crop', '75%', 'fit'), base);
  assert.deepEqual(o('fit', 'crop'), { ...base, crop: c(0.5, 0.5) }); // last of crop/fit wins
  // Corners: "bottom left" (any order) = that quarter; a zoom overrides.
  assert.deepEqual(o('crop', 'bottom', 'left'), { ...base, crop: c(0, 1, 2) });
  assert.deepEqual(o('left', 'bottom'), { ...base, crop: c(0, 1, 2) });
  assert.deepEqual(o('crop', 'top', 'right', '3x'), { ...base, crop: c(1, 0, 3) });
  assert.deepEqual(o('crop', 'zoom', '2', '0:05'), { ...base, start: 5, videoStart: 5, soundStart: 5, crop: c(0.5, 0.5, 2) });
  assert.deepEqual(o('crop', '30%', '80%'), { ...base, crop: c(0.3, 0.8) });
  assert.deepEqual(o('crop', 'left', '1.5x'), { ...base, crop: c(0, 0.5, 1.5) });
  assert.equal(o('crop', '30%').start, null); // a percentage is never a start time
  // Picture and sound can be moved separately; a bare time moves whichever isn't set.
  assert.deepEqual(o('video', '0:12', 'sound', '1:05'), { ...base, videoStart: 12, soundStart: 65 });
  assert.deepEqual(o('0:30', 'sound', '1:05'), { ...base, start: 30, videoStart: 30, soundStart: 65 });
  assert.deepEqual(o('from', '1:05'), { ...base, start: 65, videoStart: 65, soundStart: 65 });
});

test('picture and sound start can differ on a video with its own sound', async () => {
  const h = await harness();
  await h.run({ videoMessage: { tag: 'clip' } }, ['video', '0:12', 'sound', '1:05']);
  assert.equal(h.calls.find(c => c[0] === 'webp')[1].start, 12);
  assert.deepEqual(h.calls.find(c => c[0] === 'ffmpeg'), ['ffmpeg', '-ss 65']);
});

test('parseStart understands m:ss, seconds and "from"', async () => {
  const { mod } = await harness();
  assert.equal(mod.parseStart(['1:05']), 65);
  assert.equal(mod.parseStart(['from', '90']), 90);
  assert.equal(mod.parseStart(['0:01:30']), 90);
  assert.equal(mod.parseStart(['saved']), null);
});

test('WebP EXIF injection keeps a valid RIFF and sets the EXIF flag', async () => {
  const A = await loadModule('rf/lib/audio-sticker.js', {
    stubs: {
      child_process: { spawn() {}, execFile() {} }, fs: { default: {} }, os: { default: {} },
      path: { default: nodePath }, crypto: { randomBytes: crypto.randomBytes },
    },
  });
  const chunk = (id, data) => { const h = Buffer.alloc(8); h.write(id, 0, 'ascii'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
  const body = Buffer.concat([chunk('VP8X', Buffer.alloc(10)), chunk('ANIM', Buffer.alloc(6)), chunk('EXIF', Buffer.from('old'))]);
  const riff = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), body]);
  riff.writeUInt32LE(riff.length - 8, 4);
  const out = A.addWebpExif(riff, A.stickerExif('P', 'A'));
  assert.equal(out.readUInt32LE(4) + 8, out.length);
  assert.equal(out[20] & 0x08, 0x08);
  assert.equal(out.toString('latin1').split('EXIF').length - 1, 1); // old EXIF replaced
  assert.match(out.toString('utf8'), /"sticker-pack-name":"P"/);
  const simple = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00abcd', 'latin1');
  assert.equal(A.addWebpExif(simple, Buffer.from('e')), simple); // non-extended left alone
});
