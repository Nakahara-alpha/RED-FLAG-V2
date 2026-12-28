import test from 'node:test';
import assert from 'node:assert/strict';
import nodePath from 'node:path';
import crypto from 'node:crypto';
import { loadModule } from './support.mjs';

const CHAT = 'fixture@s.whatsapp.net';

async function harness(over = {}) {
  const replies = [], relays = [], uploads = [], calls = [], sentObjs = [];
  const mod = await loadModule('rf/commands/asticker.js', {
    stubs: {
      '@whiskeysockets/baileys': { downloadContentFromMessage() {}, prepareWAMessageMedia() {}, proto: {} },
      '../lib/helpers.js': {
        PREFIX: () => '.',
        unwrapMessage: (m) => m?.ephemeralMessage?.message || m,
        async reply(_s, _m, c) { replies.push(typeof c === 'string' ? c : c.text); sentObjs.push(c); },
      },
      '../lib/audio-sticker.js': {
        STICKER_SECONDS: 15,
        ensureAudioStickerProto() { calls.push('ensure'); },
        buildAudioSticker: (_p, sticker, audio) => ({ audioStickerMessage: { sticker, audio } }),
        runFfmpeg: async (buf, args) => { calls.push(['ffmpeg', args.slice(0, 2).join(' ')]); return Buffer.from(`trim:${buf}`); },
        toVoiceOpus: async (buf, _ext, seconds) => { calls.push(['opus', seconds]); if (over.opusError) throw new Error(over.opusError); return Buffer.from(`opus:${buf}`); },
        isNoStream: (e) => /does not contain any stream|matches no streams/i.test(String(e?.message || e)),
        videoToAnimatedWebp: async (buf, opts = {}) => { calls.push(['webp', JSON.parse(JSON.stringify(opts))]); return Buffer.from(`webp:${buf}`); },
        imageToCroppedWebp: async (buf, crop, ext) => Buffer.from(`crop${JSON.stringify(crop)}.${ext}:${buf}`),
        hasAudioStream: async () => over.audible ?? true,
        stickerExif: () => Buffer.from('exif'),
        soundStickerOf: (m) => { const st = m?.audioStickerMessage?.message?.stickerMessage || m?.stickerMessage; return st?.audioMessage ? st : null; },
      },
      '../lib/sticker-name.js': { nameSticker: (w, n) => Buffer.from(`${w}+${n?.pack || 'exif'}`) },
      '../services/sound-stickers.js': { rememberSoundSticker() { throw new Error('use deps'); }, recallSoundSticker() { throw new Error('use deps'); }, askPhone() {}, quotedKey() {} },
      './sticker.js': { makeNoCropSticker: async (buf) => Buffer.from(`still:${buf}`) },
    },
    globals: { process: { env: {} } },
  });
  let n = 0;
  const memory = new Map(), asks = [];
  const deps = {
    remember: (_p, id, node) => { memory.set(id, node); },
    recall: (_p, id) => memory.get(id) || null,
    quotedKey: async (_s, remoteJid, ctx) => ({ remoteJid, id: ctx.stanzaId }),
    askPhone: async (_p, key) => { asks.push(key.id); return over.phone?.[key.id] || { node: null, answered: false }; },
    download: async (node, type) => Buffer.from(`${type}:${node.tag || 'x'}`),
    prepareWAMessageMedia: async (content) => {
      uploads.push(content);
      return content.audio ? { audioMessage: { up: String(content.audio) } } : { stickerMessage: { up: String(content.sticker) } };
    },
    ...over.deps,
  };
  const reacts = [];
  const sock = { waUploadToServer() {}, sendMessage: async (_jid, c) => { if (over.noReact) throw new Error('down'); reacts.push(`${c.react.text || 'off'}:${c.react.key.id}`); }, relayMessage: async (jid, content) => { relays.push({ jid, content }); return `SENT${relays.length}`; } };
  const run = (quotedMessage, args = [], sender = 'alice', stanzaId = undefined) =>
    mod.handleAsticker(sock, { key: { remoteJid: CHAT, id: `CMD${++n}` } }, args, { chatID: CHAT, senderID: sender, quotedMessage, ctxInfo: { stanzaId } }, deps);
  const take = (quotedMessage, stanzaId) => mod.resendSticker(sock, { key: { remoteJid: CHAT, id: 'T' } }, { chatID: CHAT, quotedMessage, ctxInfo: { stanzaId } }, { pack: 'New' }, deps);
  return { mod, take, run, memory, asks, reacts, replies, relays, uploads, calls, sentObjs };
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
  assert.deepEqual([h.reacts, h.replies], [['⏳:CMD1'], []]);

  await h.run({ stickerMessage: { url: 'u', contextInfo: { quoted: 1 } } });
  assert.equal(h.relays[0].content.audioStickerMessage.sticker.url, 'u');
  assert.equal(h.relays[0].content.audioStickerMessage.sticker.contextInfo, undefined);
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'opus:audio:vn');

  await h.run({ imageMessage: { tag: 'pic' } });
  assert.equal(h.relays[1].content.audioStickerMessage.sticker.up, 'still:image:pic+exif');

  await h.run({ videoMessage: { tag: 'gif', gifPlayback: true } });
  assert.equal(h.relays[2].content.audioStickerMessage.audio.up, 'opus:audio:vn');

  // Saved sounds are per person.
  await h.run({ stickerMessage: { url: 'u' } }, [], 'bob');
  assert.match(h.replies.at(-1), /No saved sound\. Reply to an audio/);
});

test('"saved" overrides a video\'s own sound; a start time trims first', async () => {
  const h = await harness();
  await h.run({ audioMessage: { tag: 'song', mimetype: 'audio/mpeg' } }, ['1:05']);
  assert.deepEqual(h.calls.find(c => Array.isArray(c)), ['ffmpeg', '-ss 65']);
  await h.run(null, ['status']);
  assert.match(h.replies.at(-1), /saved sound \(audio from 1:05\)/);
  await h.run({ videoMessage: { tag: 'clip' } }, ['saved']);
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'opus:trim:audio:song');
});

test('helpful replies for no reply, silent video without saved sound, clear/status, and errors', async () => {
  const h = await harness({ audible: false, deps: { download: async () => { throw new Error('that file is too big (max 30 MB)'); } } });
  await h.run(undefined);
  assert.match(h.replies[0], /SOUND STICKERS/);
  assert.doesNotMatch(h.replies[0], /\p{Extended_Pictographic}/u, 'no emoji: the owner asked for plain menus');
  await h.run({ videoMessage: {} });
  assert.match(h.replies[1], /too big/);
  const g = await harness({ audible: false });
  await g.run({ videoMessage: { tag: 'silent' } });
  assert.match(g.replies[0], /has no sound/);
  await g.run(undefined, ['status']);
  assert.match(g.replies[1], /No saved sound/);
  await g.run({ audioMessage: {} });
  await g.run(undefined, ['status']);
  assert.match(g.replies[2], /You have a saved sound/);
  await g.run(undefined, ['clear']);
  await g.run({ stickerMessage: {} });
  assert.match(g.replies.at(-1), /No saved sound\. Reply to an audio/);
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
  assert.ok(g.calls.some(c => c[0] === 'opus' && c[1] === 8), 'saved sound is 8s long');
  await g.run({ imageMessage: { tag: 'pic', mimetype: 'image/png' } }, ['crop', '30%']);
  assert.equal(g.relays[0].content.audioStickerMessage.sticker.up, 'crop{"x":0.3,"y":0.3,"zoom":1}.png:image:pic+exif');
  await g.run({ imageMessage: { tag: 'pic' } }, []);
  assert.equal(g.relays[1].content.audioStickerMessage.sticker.up, 'still:image:pic+exif'); // default = whole image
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
  assert.equal(A.addWebpExif(simple, Buffer.from('e')), simple); // broken file left alone
});


// ── working on sound stickers ────────────────────────────────────────────────
const soundSticker = () => ({ audioStickerMessage: { message: { stickerMessage: { tag: 'stk', url: 'u', isAnimated: true, contextInfo: { x: 1 }, audioMessage: { tag: 'snd', mimetype: 'audio/ogg; codecs=opus', ptt: true } } } } });

test('sound sticker → its sound as a voice note, or an mp3 file', async () => {
  const h = await harness();
  await h.run(soundSticker(), ['audio']);
  assert.equal(h.sentObjs[0].audio.toString(), 'audio:snd');
  assert.equal(h.sentObjs[0].ptt, true);
  await h.run(soundSticker(), ['audio', 'mp3']);
  assert.equal(h.sentObjs[1].audio.toString(), 'trim:audio:snd'); // stub ffmpeg output
  assert.equal(h.sentObjs[1].mimetype, 'audio/mpeg');
  assert.ok(h.calls.some(c => Array.isArray(c) && c[0] === 'ffmpeg' && c[1] === '-vn -c:a'));
});

test('sound sticker → silent copy (audio removed)', async () => {
  const h = await harness();
  await h.run(soundSticker(), ['mute']);
  assert.equal(h.sentObjs[0].sticker.toString(), 'sticker:stk');
  assert.equal(h.relays.length, 0);
});

test('grab a sound from a sound sticker or a video, then put it on something else', async () => {
  const h = await harness();
  await h.run(soundSticker(), ['grab']);
  assert.deepEqual(h.reacts, ['⏳:CMD1']);
  await h.run({ imageMessage: { tag: 'pic' } }, []);
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'audio:snd');

  const g = await harness();
  await g.run({ videoMessage: { tag: 'clip', mimetype: 'video/mp4' } }, ['grab', 'sound', '0:20', '5s']);
  assert.deepEqual(g.reacts, ['⏳:CMD1']);
  assert.deepEqual(g.calls.find(c => Array.isArray(c) && c[0] === 'ffmpeg'), ['ffmpeg', '-ss 20']);
  await g.run({ stickerMessage: { url: 's2' } }, []);
  assert.equal(g.relays[0].content.audioStickerMessage.audio.up, 'opus:trim:video:clip');
});

test('swapping a sound sticker\'s sound drops the old one; clear messages otherwise', async () => {
  const h = await harness();
  await h.run(soundSticker(), []);
  assert.match(h.replies[0], /already a sound sticker[\s\S]*asticker audio[\s\S]*asticker mute[\s\S]*asticker grab/);
  await h.run({ audioMessage: { tag: 'new', ptt: true } }, []);
  await h.run(soundSticker(), []);
  const st = h.relays[0].content.audioStickerMessage.sticker;
  assert.equal(st.url, 'u');
  assert.equal(st.audioMessage, undefined);   // old sound gone
  assert.equal(st.contextInfo, undefined);
  assert.equal(h.relays[0].content.audioStickerMessage.audio.up, 'opus:audio:new');

  const g = await harness();
  await g.run({ stickerMessage: { url: 'plain' } }, ['audio']);
  assert.match(g.replies[0], /couldn't get that sticker's sound[\s\S]*Forward/);
  await g.run({ imageMessage: {} }, []);
  assert.match(g.replies[1], /No saved sound\. Reply to an audio/);
  await g.run({ stickerMessage: {} }, []);
  assert.match(g.replies[2], /No saved sound\. Reply to an audio/);
});

test('round video notes (ptv) work like videos', async () => {
  const h = await harness();
  await h.run({ ptvMessage: { tag: 'round', mimetype: 'video/mp4' } }, ['crop']);
  assert.equal(h.relays[0].content.audioStickerMessage.sticker.up, 'webp:video:round+exif');
});

test('an audio with no sound in it gets a plain answer, not ffmpeg\'s "Invalid argument"', async () => {
  const h = await harness({ opusError: 'ffmpeg failed: Output file does not contain any stream' });
  await h.run({ audioMessage: { tag: 'vn', mimetype: 'audio/ogg; codecs=opus', ptt: true } }, []);
  assert.equal(h.replies.at(-1), "Couldn't make the sound sticker: there's no sound in it");
  await h.run({ audioMessage: { tag: 'vn', mimetype: 'audio/ogg; codecs=opus', ptt: true } }, ['1:05']);
  assert.equal(h.replies.at(-1), "Couldn't make the sound sticker: there's no sound at 1:05 in it (is it shorter than that?)");
});


// WhatsApp's quoted copy of a sound sticker is a plain sticker without its sound.
const QUOTE = { stickerMessage: { url: 'u', isAnimated: true } };
test('mute / audio / grab work although the quoted copy has lost its sound', async () => {
  const h = await harness();
  h.memory.set('MSG1', { url: 'u', tag: 'stk', audioMessage: { tag: 'snd', mimetype: 'audio/ogg; codecs=opus' } });
  await h.run(QUOTE, ['audio'], 'alice', 'MSG1');
  assert.equal(h.sentObjs[0].audio.toString(), 'audio:snd');
  await h.run(QUOTE, ['mute'], 'alice', 'MSG1');
  assert.equal(h.sentObjs[1].sticker.toString(), 'sticker:stk');
  await h.run(QUOTE, ['grab'], 'alice', 'MSG1');
  assert.equal(h.reacts.length, 1);
  // Same picture, other message (a silent copy): not mistaken for the sound sticker.
  await h.run(QUOTE, ['audio'], 'alice', 'MSG2');
  assert.match(h.replies.at(-1), /couldn't get that sticker's sound/);
  assert.deepEqual(h.asks, ['MSG2'], 'the phone is only asked when needed');
});

test('sound stickers the bot makes itself are remembered too', async () => {
  const h = await harness();
  await h.run({ videoMessage: { tag: 'clip', mimetype: 'video/mp4' } });
  assert.equal(h.memory.get('SENT1').audioMessage.up, 'opus:video:clip');
  await h.run(QUOTE, ['mp3'], 'alice', 'SENT1');
  assert.equal(h.sentObjs.at(-1).mimetype, 'audio/mpeg');
});

test('a sound sticker the bot never saw is fetched from the phone', async () => {
  const node = { url: 'u', tag: 'stk', audioMessage: { tag: 'snd', mimetype: 'audio/ogg; codecs=opus' } };
  const h = await harness({ phone: { OLD: { node, answered: true }, PLAIN: { node: null, answered: true } } });
  await h.run(QUOTE, ['mute'], 'alice', 'OLD');
  assert.equal(h.sentObjs[0].sticker.toString(), 'sticker:stk');
  await h.run(QUOTE, ['audio'], 'alice', 'PLAIN');
  assert.equal(h.replies.at(-1), 'That sticker has no sound.');
});

test('a saved sound is just a ⏳ that goes away once it is used', async () => {
  const audio = { audioMessage: { tag: 'vn', ptt: true } }, tick = () => new Promise((r) => setImmediate(r));
  const h = await harness();
  await h.run(audio); await tick();
  assert.deepEqual(h.reacts, ['⏳:CMD1']);
  await h.run({ videoMessage: { tag: 'clip', mimetype: 'video/mp4' } }); await tick();
  assert.equal(h.reacts.length, 1, 'a video using its own sound leaves it waiting');
  await h.run({ stickerMessage: { url: 's' } }); await tick();
  assert.deepEqual(h.reacts, ['⏳:CMD1', 'off:CMD1']);
  await h.run({ stickerMessage: { url: 's2' } }); await tick();
  assert.equal(h.relays.length, 3, 'the sound can still be reused');
  assert.equal(h.reacts.length, 2);
  assert.deepEqual(h.replies, [], 'no text at all');

  const g = await harness();
  await g.run(audio); await g.run(audio); await tick();
  assert.deepEqual([...g.reacts].sort(), ['off:CMD1', '⏳:CMD1', '⏳:CMD2']); // a new sound replaces the old one
  await g.run(null, ['clear']); await tick();
  assert.equal(g.reacts.at(-1), 'off:CMD2');

  const f = await harness({ noReact: true });
  await f.run(audio);
  assert.deepEqual(f.replies, ['Saved']);
});

test("someone else's sticker is sent with our name, not theirs", async () => {
  const h = await harness({ deps: { download: async (node, type) => (type === 'sticker' && node.gone ? Promise.reject(new Error('gone')) : Buffer.from(type === 'sticker' ? 'RIFF0000WEBPpic' : 'snd')) } });
  await h.run({ audioMessage: { tag: 'vn' } });
  await h.run({ stickerMessage: { url: 'theirs' } });
  assert.equal(h.relays[0].content.audioStickerMessage.sticker.up, 'RIFF0000WEBPpic+exif');
  await h.run({ stickerMessage: { url: 'theirs', gone: true } });
  assert.equal(h.relays[1].content.audioStickerMessage.sticker.url, 'theirs', 'still sent when the file cannot be fetched');
});

test('.take keeps the sound', async () => {
  const node = (tag) => ({ tag, isAnimated: true, audioMessage: { tag: `${tag}-snd` } });
  const h = await harness({
    phone: { OLD: { node: node('old'), answered: true }, PLAIN: { node: null, answered: true } },
    deps: { download: async (n, type) => (n.gone ? Promise.reject(new Error('gone')) : Buffer.from(type === 'sticker' ? `RIFF0000WEBP${n.tag || 'x'}` : n.tag)) },
  });
  h.memory.set('SEEN', node('seen'));
  const quote = { stickerMessage: { tag: 'q', isAnimated: true } };
  const last = () => { const { sticker, audio } = h.relays.at(-1).content.audioStickerMessage; return [sticker.up, audio.up]; };
  assert.equal(await h.take(quote, 'SEEN'), true);
  assert.deepEqual(last(), ['RIFF0000WEBPseen+New', 'seen-snd']);
  assert.deepEqual(h.asks, [], 'no need to ask the phone');
  await h.take(quote, 'OLD');
  assert.deepEqual(last(), ['RIFF0000WEBPold+New', 'old-snd']);

  await h.take(quote, 'PLAIN');
  await h.take({ stickerMessage: { tag: 'still' } }, 'STILL');
  assert.deepEqual(h.asks, ['OLD', 'PLAIN'], 'a still sticker needs no question');
  assert.equal(h.relays.length, 2);
  assert.deepEqual(h.sentObjs.map((c) => [String(c.sticker), c.keepName]), [['RIFF0000WEBPq+New', true], ['RIFF0000WEBPstill+New', true]]);

  h.memory.set('BAD', { ...node('bad'), audioMessage: { gone: true } });
  await assert.rejects(h.take(quote, 'BAD'), /gone/, 'never quietly sends a silent copy of a sound sticker');
  assert.equal(await h.take({ conversation: 'hi' }, 'T1'), false);
});
