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
//   .asticker clear | status
import { downloadContentFromMessage, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';
import { reply, PREFIX, unwrapMessage } from '../lib/helpers.js';
import {
  ensureAudioStickerProto, buildAudioSticker, runFfmpeg, toVoiceOpus, videoToAnimatedWebp, imageToCroppedWebp,
  hasAudioStream, stickerExif, addWebpExif, STICKER_SECONDS,
} from '../lib/audio-sticker.js';
import { makeNoCropSticker } from './sticker.js';

const MAX_INPUT_BYTES = 30 * 1024 * 1024;
const SAVED_TTL_MS = 60 * 60 * 1000;
const saved = new Map(); // sender → { opus, at, label }

function packInfo() {
  const [pack, author] = String(process.env.STICKER_PACKNAME || '').split(',').map(s => s.trim());
  return { pack: pack || '𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2', author: author || '𝑅𝛯𝐷 𝐹𝐿𝛥𝐺' };
}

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
  if (!start) return deps.toVoiceOpus(buffer, ext, seconds);
  // Seek by trimming first so the opus helper stays a single, simple pass.
  const trimmed = await deps.runFfmpeg(buffer, ['-ss', String(start), '-t', String(seconds), '-vn', '-c:a', 'aac', '-f', 'mp4'], ext, 'm4a');
  return deps.toVoiceOpus(trimmed, 'm4a', seconds);
}
const imageExt = (mime) => ({ 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' })[String(mime || '').split(';')[0]] || 'jpg';

async function sendSoundSticker(sock, chatId, webpOrNode, opus, deps) {
  ensureAudioStickerProto(deps.proto);
  const upload = sock.waUploadToServer;
  const { audioMessage } = await deps.prepareWAMessageMedia({ audio: opus, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { upload });
  let stickerMessage;
  if (Buffer.isBuffer(webpOrNode)) {
    ({ stickerMessage } = await deps.prepareWAMessageMedia({ sticker: webpOrNode }, { upload }));
  } else {
    // Re-use an existing sticker's upload; drop its reply context.
    const { contextInfo, ...rest } = webpOrNode;
    stickerMessage = rest;
  }
  return sock.relayMessage(chatId, buildAudioSticker(deps.proto, stickerMessage, audioMessage), {});
}

export async function handleAsticker(sock, msg, args = [], mellow = {}, injected = {}) {
  const deps = {
    proto, prepareWAMessageMedia, download, runFfmpeg, toVoiceOpus, videoToAnimatedWebp, imageToCroppedWebp, hasAudioStream, makeNoCropSticker,
    ...injected,
  };
  const chatId = mellow.chatID || msg.key.remoteJid;
  const key = senderKey(msg, mellow);
  const p = PREFIX();
  const sub = String(args[0] || '').toLowerCase();
  const opt = parseOptions(args);
  const { videoStart, soundStart, seconds, crop, useSaved } = opt;

  const store = saved.get(key);
  const savedAudio = store && Date.now() - store.at < SAVED_TTL_MS ? store : null;
  if (store && !savedAudio) saved.delete(key);

  if (sub === 'clear') { saved.delete(key); return reply(sock, msg, '🔊 Saved sound cleared.'); }
  if (sub === 'status') {
    return reply(sock, msg, savedAudio
      ? `🔊 You have a saved sound (${savedAudio.label}), kept for an hour. Reply to a sticker, image or video with *${p}asticker*.`
      : `🔊 No saved sound. Reply to a voice note or song with *${p}asticker* to save one.`);
  }

  const q = quotedOf(msg, mellow);
  const usage =
    `🔊 *Sound stickers*\n\n` +
    `• Reply to a *video/GIF with sound* → sticker that plays its sound\n` +
    `• Reply to a *voice note or song* → saves that sound\n` +
    `• Then reply to a *sticker, image or video* → adds the saved sound\n\n` +
    `*Options* (mix freely):\n` +
    `• *crop* — fill the square instead of bars · *crop left / right / top / bottom*\n` +
    `• *crop bottom left* — just that corner (a quarter) · *2x / 3x* — zoom in tighter · *crop 30% 80%* — exact spot (across, down)\n` +
    `• *1:05* — start picture + sound at 1:05 · *video 0:12* / *sound 1:05* — move just one\n` +
    `• *8s* — length (max ${STICKER_SECONDS}s)\n` +
    `• *saved* — use your saved sound on a video · *fit* — whole frame (default)\n\n` +
    `e.g. *${p}asticker crop right video 0:12 sound 1:05 6s* · *${p}asticker clear*`;
  if (!q) return reply(sock, msg, usage);

  try {
    if (q.audioMessage) {
      const buf = await deps.download(q.audioMessage, 'audio');
      const opus = await opusFrom(buf, extOf(q.audioMessage.mimetype, 'ogg'), soundStart, seconds, deps);
      if (!opus?.length) throw new Error('no sound came out of that audio');
      const label = `${q.audioMessage.ptt ? 'voice note' : 'audio'}${soundStart ? ` from ${fmtTime(soundStart)}` : ''}`;
      saved.set(key, { opus, at: Date.now(), label });
      return reply(sock, msg, `🔊 Sound saved (${label}, up to ${seconds}s). Now reply to a *sticker, image or video* with *${p}asticker*.`);
    }

    if (q.videoMessage) {
      const buf = await deps.download(q.videoMessage, 'video');
      const ext = extOf(q.videoMessage.mimetype, 'mp4');
      let opus;
      if (!useSaved) {
        const audible = q.videoMessage.gifPlayback ? false : await deps.hasAudioStream(buf, ext);
        if (audible !== false) {
          try { opus = await opusFrom(buf, ext, soundStart, seconds, deps); } catch (e) { if (audible === true) throw e; }
        }
      }
      if (!opus?.length) opus = savedAudio?.opus;
      if (!opus?.length) {
        return reply(sock, msg, `🔊 That video has no sound. Save one first: reply to a voice note or song with *${p}asticker*, then try again.`);
      }
      const { pack, author } = packInfo();
      const webp = addWebpExif(await deps.videoToAnimatedWebp(buf, { seconds, start: videoStart || 0, crop }), stickerExif(pack, author));
      await sendSoundSticker(sock, chatId, webp, opus, deps);
      return;
    }

    if (q.stickerMessage || q.imageMessage) {
      if (!savedAudio) {
        return reply(sock, msg, `🔊 No saved sound yet. Reply to a voice note or song with *${p}asticker* first, then reply to this again.`);
      }
      let target = q.stickerMessage;
      if (!target) {
        const img = await deps.download(q.imageMessage, 'image');
        target = crop == null ? await deps.makeNoCropSticker(img) : await deps.imageToCroppedWebp(img, crop, imageExt(q.imageMessage.mimetype));
      }
      await sendSoundSticker(sock, chatId, target, savedAudio.opus, deps);
      return;
    }

    return reply(sock, msg, usage);
  } catch (err) {
    console.error('[RF] asticker failed:', err?.message || err);
    return reply(sock, msg, `🔊 Couldn't make the sound sticker: ${err?.message || 'unknown error'}`);
  }
}

export const commands = [{ name: 'asticker', aliases: ['astick', 'astik', 'soundsticker', 'ssticker'], execute: handleAsticker }];
