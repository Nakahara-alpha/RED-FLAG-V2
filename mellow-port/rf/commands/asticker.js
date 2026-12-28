// .asticker — sound stickers (tap to play), WhatsApp Nov 2026.
//
//   reply to a video/GIF with sound    → sticker of the clip with its own sound
//   reply to a voice note / song       → saves that sound (first 15s)
//   reply to a sticker / image / video → adds the saved sound to it
//   options (any order, combine freely):
//     crop | crop left/right/top/bottom/centre             square crop instead of bars
//     crop bottom left                                       just that corner (auto 2x zoom)
//     2x / 3x | zoom 2                                       zoom in tighter
//     crop 30% 80%                                           exact spot: across, down
//     fit                                                    whole frame, transparent bars (default)
//     1:05                                                   start picture AND sound at 1:05
//     video 0:12 / sound 1:05                                move just the picture / just the sound
//     8s                                                     length, 1-15 seconds
//     saved                                                  use the saved sound on a video
//   on a sound sticker: audio [mp3] (its sound) · mute (silent copy) · grab (save its sound)
//   grab on a video / voice note: keep just its sound for later
//   .asticker clear | status
import { downloadContentFromMessage, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';
import { reply, PREFIX, unwrapMessage } from '../lib/helpers.js';
import {
  ensureAudioStickerProto, buildAudioSticker, runFfmpeg, toVoiceOpus, videoToAnimatedWebp, imageToCroppedWebp,
  hasAudioStream, soundStickerOf, STICKER_SECONDS, isNoStream,
} from '../lib/audio-sticker.js';
import { rememberSoundSticker, recallSoundSticker, askPhone, quotedKey } from '../services/sound-stickers.js';
import { nameSticker } from '../lib/sticker-name.js';
import { rows } from '../lib/menu-style.js';
import { makeNoCropSticker } from './sticker.js';

// Teach Baileys to read AND write sound stickers as soon as the plugin loads,
// i.e. before the socket connects, so incoming ones keep their sound.
try { ensureAudioStickerProto(proto); } catch { /* not running inside Mellow (tests) */ }

const MAX_INPUT_BYTES = 30 * 1024 * 1024;
const SAVED_TTL_MS = 60 * 60 * 1000;
const saved = new Map(); // sender → { opus, at, label }

/** "1:05", "65", "0:01:05" or "from 1:05" → seconds; null if not a time. */
export function parseStart(args = []) {
  const raw = args.filter(a => !/^(from|at|start)$/i.test(a)).find(a => /^\d+(:\d{1,2}){0,2}$/.test(a));
  if (!raw) return null;
  return raw.split(':').reduce((t, n) => t * 60 + Number(n), 0);
}

const CROP_AT = { left: 0, top: 0, centre: 0.5, center: 0.5, middle: 0.5, right: 1, bottom: 1 };
const isTime = (t) => /^\d+(:\d{1,2}){0,2}$/.test(t);
const toSec = (t) => t.split(':').reduce((acc, n) => acc * 60 + Number(n), 0);
/**
 * All .asticker options:
 *   { start (both), videoStart, soundStart, seconds, crop (null = fit, 0..1 = square crop position), useSaved }
 * A bare time moves picture AND sound; "video 0:12" / "sound 1:05" move one of them.
 */
export function parseOptions(args = []) {
  const o = { start: null, videoStart: null, soundStart: null, seconds: STICKER_SECONDS, crop: null, useSaved: false };
  let target = null; // 'video' | 'sound' — which start the next time belongs to
  const crop = { on: false, x: 0.5, y: 0.5, zoom: null, wantZoom: false, pct: [], corner: { h: false, v: false } };
  for (const raw of args) {
    const t = String(raw).toLowerCase();
    if (crop.wantZoom && /^\d+(\.\d+)?$/.test(t)) { crop.zoom = parseFloat(t); crop.wantZoom = false; }
    else if (/^(video|pic|picture|clip|visual)$/.test(t)) target = 'video';
    else if (/^(sound|audio|song|music)$/.test(t)) target = 'sound';
    else if (/^(from|at|start)$/.test(t)) continue;
    else if (isTime(t)) {
      const sec = toSec(t);
      if (target === 'video') o.videoStart = sec;
      else if (target === 'sound') o.soundStart = sec;
      else o.start = sec;
      target = null;
    }
    else if (/^(crop|fill|square)$/.test(t)) { crop.on = true; }
    else if (t === 'left' || t === 'right') { crop.on = true; crop.x = t === 'left' ? 0 : 1; crop.corner.h = true; }
    else if (t === 'top' || t === 'bottom') { crop.on = true; crop.y = t === 'top' ? 0 : 1; crop.corner.v = true; }
    else if (/^(centre|center|middle)$/.test(t)) { crop.on = true; }
    else if (/^\d{1,3}%$/.test(t)) { crop.on = true; crop.pct.push(Math.min(100, Number(t.slice(0, -1))) / 100); }
    else if (/^(zoom|x)$/.test(t)) { crop.on = true; crop.wantZoom = true; }
    else if (/^\d+(\.\d+)?x$/.test(t)) { crop.on = true; crop.zoom = parseFloat(t); }
    else if (/^(fit|pad|nocrop|full)$/.test(t)) crop.on = false; // last of crop/fit wins
    else if (/^\d{1,2}(s|sec|secs)$/.test(t)) o.seconds = Math.min(STICKER_SECONDS, Math.max(1, parseInt(t, 10)));
    else if (t === 'saved') o.useSaved = true;
  }
  if (crop.on) {
    if (crop.pct.length === 1) { crop.x = crop.pct[0]; crop.y = crop.pct[0]; }
    if (crop.pct.length >= 2) { crop.x = crop.pct[0]; crop.y = crop.pct[1]; }
    // Naming a corner ("bottom left") means that quarter, unless a zoom was given.
    const zoom = crop.zoom ?? (crop.corner.h && crop.corner.v ? 2 : 1);
    o.crop = { x: crop.x, y: crop.y, zoom: Math.min(8, Math.max(1, zoom)) };
  }
  if (o.videoStart == null) o.videoStart = o.start;
  if (o.soundStart == null) o.soundStart = o.start;
  return o;
}
const fmtTime = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

function unwrapAll(m) {
  for (let i = 0; m && i < 8; i++) { const n = unwrapMessage(m); if (n === m) break; m = n; }
  return m;
}
function quotedOf(msg, mellow) {
  if (mellow?.quotedMessage) return unwrapAll(mellow.quotedMessage);
  const content = unwrapAll(msg?.message);
  const ctx = Object.values(content || {}).find(n => n?.contextInfo?.quotedMessage)?.contextInfo;
  return unwrapAll(ctx?.quotedMessage) || null;
}
/** Reply details (ID and sender of the replied message). */
function quotedCtx(msg, mellow) {
  if (mellow?.ctxInfo?.stanzaId) return mellow.ctxInfo;
  return Object.values(unwrapAll(msg?.message) || {}).find(n => n?.contextInfo?.quotedMessage)?.contextInfo || null;
}
// A saved sound shows as ⏳ on the user's own message, and nothing else is sent.
// It comes off when the sound is used, replaced, cleared or too old.
const react = (sock, waiting, text) => sock.sendMessage(waiting.chatId, { react: { text, key: waiting.msgKey } });
function stopWaiting(sock, entry) {
  if (!entry?.waiting) return;
  const w = entry.waiting;
  entry.waiting = null;
  clearTimeout(w.timer);
  Promise.resolve().then(() => react(sock, w, '')).catch(() => {});
}
async function keepSound(sock, msg, chatId, key, entry, mellow) {
  stopWaiting(sock, saved.get(key));
  saved.set(key, entry);
  const w = { chatId, msgKey: msg.key };
  // Mellow marks every command and unmarks it at the end; ours has to outlive that.
  if (mellow.commandReaction) await Promise.race([mellow.commandReaction, new Promise((r) => setTimeout(r, 3000))]);
  try { await react(sock, w, '⏳'); mellow.keepReaction = true; } catch { return reply(sock, msg, 'Saved'); }
  entry.waiting = w;
  w.timer = setTimeout(() => stopWaiting(sock, entry), SAVED_TTL_MS);
  w.timer.unref?.();
}
const senderKey = (msg, mellow) => mellow?.senderID || msg.key.participant || msg.key.remoteJid;

async function download(node, type) {
  const declared = Number(node?.fileLength?.toString?.() ?? node?.fileLength ?? 0);
  if (declared > MAX_INPUT_BYTES) throw new Error('that file is too big (max 30 MB)');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  let size = 0;
  for await (const c of stream) {
    size += c.length;
    if (size > MAX_INPUT_BYTES) { stream.destroy?.(); throw new Error('that file is too big (max 30 MB)'); }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const extOf = (mime, fallback) => ({ 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/aac': 'aac', 'audio/wav': 'wav', 'video/mp4': 'mp4', 'video/webm': 'webm' })[String(mime || '').split(';')[0].trim()] || fallback;

/** Cut + convert to an opus voice note of `seconds`, optionally starting at `start`. */
async function opusFrom(buffer, ext, start, seconds, deps) {
  try {
    if (!start) return await deps.toVoiceOpus(buffer, ext, seconds);
    // Seek by trimming first so the opus helper stays a single, simple pass.
    const trimmed = await deps.runFfmpeg(buffer, ['-ss', String(start), '-t', String(seconds), '-vn', '-c:a', 'aac', '-f', 'mp4'], ext, 'm4a');
    return await deps.toVoiceOpus(trimmed, 'm4a', seconds);
  } catch (e) {
    if (isNoStream(e)) throw new Error(start ? `there's no sound at ${fmtTime(start)} in it (is it shorter than that?)` : "there's no sound in it");
    throw e;
  }
}
const imageExt = (mime) => ({ 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' })[String(mime || '').split(';')[0]] || 'jpg';

export async function sendSoundSticker(sock, chatId, webpOrNode, opus, deps, name = undefined) {
  ensureAudioStickerProto(deps.proto);
  const upload = sock.waUploadToServer;
  const { audioMessage } = await deps.prepareWAMessageMedia({ audio: opus, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { upload });
  let stickerMessage, webp = webpOrNode;
  if (!Buffer.isBuffer(webp)) {
    // Someone else's sticker: the name is inside the file, so it needs our own copy.
    try { webp = await deps.download(webpOrNode, 'sticker'); }
    catch (e) { console.warn('[RF-AST] could not rename that sticker:', e?.message || e); }
  }
  if (Buffer.isBuffer(webp) && (webp === webpOrNode || webp.toString('ascii', 8, 12) === 'WEBP')) {
    ({ stickerMessage } = await deps.prepareWAMessageMedia({ sticker: nameSticker(webp, name) }, { upload }));
  } else {
    // Couldn't get the file: re-use its upload; drop its reply context and any old sound.
    const { contextInfo, audioMessage: _oldSound, ...rest } = webpOrNode;
    stickerMessage = rest;
  }
  const id = await sock.relayMessage(chatId, buildAudioSticker(deps.proto, stickerMessage, audioMessage), {});
  // Our own sends don't come back as incoming messages, so remember them here.
  try { deps.remember(deps.proto, id, { ...stickerMessage, isAnimated: true, audioMessage }); }
  catch (e) { console.error('[RF-AST] could not remember my own sound sticker:', e?.message || e); }
  return id;
}

export const stickerHelp = (p) => [
  '╭━━〔 *SOUND STICKERS* 〕━━╮',
  '',
  '*FROM A VIDEO*',
  `Reply to it with \`${p}asticker\``,
  '',
  '*WITH YOUR OWN SOUND*',
  `1. Reply to a voice note or song with \`${p}asticker\``,
  `2. Reply to a sticker, image or video with \`${p}asticker\``,
  '',
  `*CROP* (add after ${p}asticker)`,
  ...rows([
    ['crop', 'fills the square'],
    ['crop left', 'or right, top, bottom'],
    ['crop bottom left', 'one corner'],
    ['crop 30% 80%', 'exact spot: across, down'],
    ['2x', 'zoom in (or 3x)'],
    ['fit', 'whole picture, no crop'],
  ]),
  '',
  `*TIME AND SOUND* (add after ${p}asticker)`,
  ...rows([
    ['1:05', 'start at 1:05'],
    ['video 0:12', 'start only the picture there'],
    ['sound 1:05', 'start only the sound there'],
    ['8s', `length, up to ${STICKER_SECONDS}s`],
    ['saved', 'use your saved sound'],
  ]),
  '',
  '*REPLY TO A SOUND STICKER*',
  ...rows([
    [`${p}asticker audio`, 'sends its sound'],
    [`${p}asticker mp3`, 'sends it as an MP3'],
    [`${p}asticker mute`, 'same sticker, no sound'],
    [`${p}asticker grab`, 'saves its sound'],
  ]),
  '',
  '*MIX THEM*',
  ...rows([[`${p}asticker crop right 1:05 6s`]]),
  '',
  '*SAVED SOUND*',
  ...rows([[`${p}asticker status`, 'what you have saved'], [`${p}asticker clear`, 'forget it']]),
].join('\n');

const DEPS = {
  proto, prepareWAMessageMedia, download, runFfmpeg, toVoiceOpus, videoToAnimatedWebp, imageToCroppedWebp, hasAudioStream, makeNoCropSticker,
  remember: rememberSoundSticker, recall: recallSoundSticker, askPhone, quotedKey,
};

/**
 * Send the replied sticker again under `name`, with its sound if it has one.
 * Returns false when the reply isn't a sticker.
 */
export async function resendSticker(sock, msg, mellow, name, injected = {}) {
  const deps = { ...DEPS, ...injected };
  const q = quotedOf(msg, mellow), chatId = mellow?.chatID || msg.key.remoteJid, ctx = quotedCtx(msg, mellow);
  let sound = soundStickerOf(q);
  const plain = sound || q?.stickerMessage || q?.audioStickerMessage?.message?.stickerMessage;
  if (!plain) return false;
  if (!sound) sound = deps.recall(deps.proto, ctx?.stanzaId);
  if (!sound && plain.isAnimated) {
    // WhatsApp leaves the sound out of a reply; the phone has the original.
    try { ({ node: sound } = await deps.askPhone(deps.proto, await deps.quotedKey(sock, chatId, ctx), { waitMs: 8000 })); }
    catch (e) { console.error('[RF-AST] asking the phone failed:', e?.message || e); }
  }
  if (!sound) {
    await reply(sock, msg, { sticker: nameSticker(await deps.download(plain, 'sticker'), name), keepName: true });
    return true;
  }
  const opus = await deps.download(sound.audioMessage, 'audio');
  if (!opus?.length) throw new Error('its sound came back empty');
  await sendSoundSticker(sock, chatId, sound, opus, deps, name);
  return true;
}

export async function handleAsticker(sock, msg, args = [], mellow = {}, injected = {}) {
  const deps = { ...DEPS, ...injected };
  const chatId = mellow.chatID || msg.key.remoteJid;
  const key = senderKey(msg, mellow);
  const p = PREFIX();
  const sub = String(args[0] || '').toLowerCase();
  const opt = parseOptions(args);
  const { videoStart, soundStart, seconds, crop, useSaved } = opt;

  const store = saved.get(key);
  const savedAudio = store && Date.now() - store.at < SAVED_TTL_MS ? store : null;
  if (store && !savedAudio) saved.delete(key);

  if (sub === 'clear') { stopWaiting(sock, store); saved.delete(key); return reply(sock, msg, 'Saved sound cleared.'); }
  if (sub === 'status') {
    return reply(sock, msg, savedAudio
      ? `You have a saved sound (${savedAudio.label}).`
      : `No saved sound.`);
  }

  const q = quotedOf(msg, mellow);
  // WhatsApp leaves the sound out of the quoted copy; the original is remembered.
  let sound = soundStickerOf(q) || (q?.stickerMessage || q?.audioStickerMessage ? deps.recall(deps.proto, quotedCtx(msg, mellow)?.stanzaId) : null);

  // ── working ON a sound sticker: get its sound, strip it, or keep it ──
  const isGrab = /^(grab|steal|save|keep)$/.test(sub);
  // "grab" on a video / round video note: keep just its sound for later.
  const grabVideo = isGrab && !sound && (q?.videoMessage || q?.ptvMessage);
  if (grabVideo) {
    try {
      const buf = await deps.download(grabVideo, 'video');
      const opus = await opusFrom(buf, extOf(grabVideo.mimetype, 'mp4'), soundStart, seconds, deps);
      if (!opus?.length) throw new Error('that video has no sound');
      return await keepSound(sock, msg, chatId, key, { opus, at: Date.now(), label: `from a video${soundStart ? ` at ${fmtTime(soundStart)}` : ''}` }, mellow);
    } catch (err) {
      return reply(sock, msg, `Couldn't take that video's sound: ${err?.message || 'unknown error'}`);
    }
  }
  if (/^(audio|sound|extract|getaudio|mp3)$/.test(sub) || /^(mute|silent|remove|nosound|strip|unsound)$/.test(sub) || (isGrab && !q?.audioMessage)) {
    let answered = false;
    if (!sound && (q?.stickerMessage || q?.audioStickerMessage)) {
      // Never seen it: the phone still has the original.
      try { ({ node: sound, answered } = await deps.askPhone(deps.proto, await deps.quotedKey(sock, chatId, quotedCtx(msg, mellow)))); }
      catch (e) { console.error('[RF-AST] asking the phone failed:', e?.message || e); }
    }
    if (!sound) {
      return reply(sock, msg, answered
        ? 'That sticker has no sound.'
        : q?.stickerMessage || q?.audioStickerMessage
        ? `I couldn't get that sticker's sound. *Forward* it here, then reply to the forwarded one with *${p}asticker ${sub}*.`
        : `Reply to a *sound sticker* with *${p}asticker ${sub}*${isGrab ? ' (or to a video / voice note to keep its sound)' : ''}.`);
    }
    try {
      if (/^(mute|silent|remove|nosound|strip|unsound)$/.test(sub)) {
        const webp = await deps.download(sound, 'sticker');
        return reply(sock, msg, { sticker: webp });
      }
      const opus = await deps.download(sound.audioMessage, 'audio');
      if (!opus?.length) throw new Error('the sound came back empty');
      if (isGrab) {
        return await keepSound(sock, msg, chatId, key, { opus, at: Date.now(), label: 'from a sound sticker' }, mellow);
      }
      if (sub === 'mp3' || args.some(a => /^mp3$/i.test(a))) {
        const mp3 = await deps.runFfmpeg(opus, ['-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3'], 'ogg', 'mp3');
        return reply(sock, msg, { audio: mp3, mimetype: 'audio/mpeg', ptt: false });
      }
      return reply(sock, msg, { audio: opus, mimetype: sound.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: true });
    } catch (err) {
      console.error('[RF] asticker extract failed:', err?.message || err);
      return reply(sock, msg, `Couldn't get that sticker's sound: ${err?.message || 'unknown error'}`);
    }
  }
  const usage = stickerHelp(p);
  if (!q) return reply(sock, msg, usage);

  try {
    if (q.audioMessage) {
      const buf = await deps.download(q.audioMessage, 'audio');
      const opus = await opusFrom(buf, extOf(q.audioMessage.mimetype, 'ogg'), soundStart, seconds, deps);
      if (!opus?.length) throw new Error('no sound came out of that audio');
      const label = `${q.audioMessage.ptt ? 'voice note' : 'audio'}${soundStart ? ` from ${fmtTime(soundStart)}` : ''}`;
      return await keepSound(sock, msg, chatId, key, { opus, at: Date.now(), label }, mellow);
    }

    const video = q.videoMessage || q.ptvMessage; // ptv = round video note
    if (video) {
      const buf = await deps.download(video, 'video');
      const ext = extOf(video.mimetype, 'mp4');
      let opus;
      if (!useSaved) {
        const audible = video.gifPlayback ? false : await deps.hasAudioStream(buf, ext);
        if (audible !== false) {
          try { opus = await opusFrom(buf, ext, soundStart, seconds, deps); } catch (e) { if (audible === true && !/no sound/.test(e.message)) throw e; }
        }
      }
      const ownSound = !!opus?.length;
      if (!ownSound) opus = savedAudio?.opus;
      if (!opus?.length) {
        return reply(sock, msg, `That video has no sound. Save one first: reply to an audio with *${p}asticker*.`);
      }
      const webp = await deps.videoToAnimatedWebp(buf, { seconds, start: videoStart || 0, crop });
      await sendSoundSticker(sock, chatId, webp, opus, deps);
      if (!ownSound) stopWaiting(sock, savedAudio);
      return;
    }

    if (q.stickerMessage || q.imageMessage || sound) {
      if (!savedAudio) {
        if (sound) {
          return reply(sock, msg, `That's already a sound sticker.\n${rows([[`${p}asticker audio`, 'sends its sound'], [`${p}asticker mute`, 'silent copy'], [`${p}asticker grab`, 'saves its sound']]).join('\n')}`);
        }
        return reply(sock, msg, `No saved sound. Reply to an audio with *${p}asticker* first.`);
      }
      let target = sound || q.stickerMessage;
      if (!target) {
        const img = await deps.download(q.imageMessage, 'image');
        target = crop == null ? await deps.makeNoCropSticker(img) : await deps.imageToCroppedWebp(img, crop, imageExt(q.imageMessage.mimetype));
      }
      await sendSoundSticker(sock, chatId, target, savedAudio.opus, deps);
      stopWaiting(sock, savedAudio);
      return;
    }

    return reply(sock, msg, usage);
  } catch (err) {
    console.error('[RF] asticker failed:', err?.message || err);
    return reply(sock, msg, `Couldn't make the sound sticker: ${err?.message || 'unknown error'}`);
  }
}

export const commands = [{ name: 'asticker', aliases: ['astick', 'astik', 'soundsticker', 'ssticker'], execute: handleAsticker }];
