// .asticker — sound stickers (tap to play), WhatsApp Nov 2026.
//
//   reply to a video/GIF with sound   → sticker of the clip with its own sound
//   reply to a voice note / song      → saves that sound (first 15s)
//   reply to a sticker / image / video → adds the saved sound to it
//   .asticker 1:05 (while replying)    → start the sound at 1:05
//   .asticker saved (reply to a video) → use the saved sound instead of the video's
//   .asticker clear | status
import { downloadContentFromMessage, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';
import { reply, PREFIX, unwrapMessage } from '../lib/helpers.js';
import {
  ensureAudioStickerProto, buildAudioSticker, runFfmpeg, toVoiceOpus, videoToAnimatedWebp, hasAudioStream,
  stickerExif, addWebpExif, STICKER_SECONDS,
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

/** Cut + convert to a ≤15s opus voice note, optionally starting at `start` seconds. */
async function opusFrom(buffer, ext, start, deps) {
  if (!start) return deps.toVoiceOpus(buffer, ext, STICKER_SECONDS);
  // Seek by trimming first so the opus helper stays a single, simple pass.
  const trimmed = await deps.runFfmpeg(buffer, ['-ss', String(start), '-t', String(STICKER_SECONDS), '-vn', '-c:a', 'aac', '-f', 'mp4'], ext, 'm4a');
  return deps.toVoiceOpus(trimmed, 'm4a', STICKER_SECONDS);
}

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
    proto, prepareWAMessageMedia, download, runFfmpeg, toVoiceOpus, videoToAnimatedWebp, hasAudioStream, makeNoCropSticker,
    ...injected,
  };
  const chatId = mellow.chatID || msg.key.remoteJid;
  const key = senderKey(msg, mellow);
  const p = PREFIX();
  const sub = String(args[0] || '').toLowerCase();
  const start = parseStart(args);
  const useSaved = args.some(a => /^saved$/i.test(a));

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
    `• Then reply to a *sticker, image or video* → adds the saved sound\n` +
    `• Add a time to start later: *${p}asticker 1:05*\n` +
    `• *${p}asticker saved* on a video uses your saved sound · *${p}asticker clear*\n\n` +
    `Max ${STICKER_SECONDS}s of sound.`;
  if (!q) return reply(sock, msg, usage);

  try {
    if (q.audioMessage) {
      const buf = await deps.download(q.audioMessage, 'audio');
      const opus = await opusFrom(buf, extOf(q.audioMessage.mimetype, 'ogg'), start, deps);
      if (!opus?.length) throw new Error('no sound came out of that audio');
      const label = `${q.audioMessage.ptt ? 'voice note' : 'audio'}${start ? ` from ${args.find(a => /:|^\d+$/.test(a))}` : ''}`;
      saved.set(key, { opus, at: Date.now(), label });
      return reply(sock, msg, `🔊 Sound saved (${label}, up to ${STICKER_SECONDS}s). Now reply to a *sticker, image or video* with *${p}asticker*.`);
    }

    if (q.videoMessage) {
      const buf = await deps.download(q.videoMessage, 'video');
      const ext = extOf(q.videoMessage.mimetype, 'mp4');
      let opus;
      if (!useSaved) {
        const audible = q.videoMessage.gifPlayback ? false : await deps.hasAudioStream(buf, ext);
        if (audible !== false) {
          try { opus = await opusFrom(buf, ext, start, deps); } catch (e) { if (audible === true) throw e; }
        }
      }
      if (!opus?.length) opus = savedAudio?.opus;
      if (!opus?.length) {
        return reply(sock, msg, `🔊 That video has no sound. Save one first: reply to a voice note or song with *${p}asticker*, then try again.`);
      }
      const { pack, author } = packInfo();
      const webp = addWebpExif(await deps.videoToAnimatedWebp(buf, STICKER_SECONDS), stickerExif(pack, author));
      await sendSoundSticker(sock, chatId, webp, opus, deps);
      return;
    }

    if (q.stickerMessage || q.imageMessage) {
      if (!savedAudio) {
        return reply(sock, msg, `🔊 No saved sound yet. Reply to a voice note or song with *${p}asticker* first, then reply to this again.`);
      }
      const target = q.stickerMessage
        ? q.stickerMessage
        : await deps.makeNoCropSticker(await deps.download(q.imageMessage, 'image'));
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
