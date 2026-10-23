// No-crop sticker: same inputs as .sticker, but the whole image/video is fitted
// into the 512x512 canvas with transparent padding instead of being cropped.
// Primary command: .nsticker. `.n sticker` also works because `n` is an alias.
import crypto from 'crypto';
import { reply, PREFIX } from '../lib/helpers.js';

const MAX_STICKER_BYTES = 500 * 1024;
const DEFAULT_PACK = '𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2';
const DEFAULT_AUTHOR = '𝑅𝛯𝐷 𝐹𝐿𝛥𝐺';

function packInfo() {
  const raw = String(process.env.STICKER_PACKNAME || '').trim();
  const [packRaw, authorRaw] = raw.split(',');
  return {
    pack: (packRaw || '').trim() || DEFAULT_PACK,
    author: (authorRaw || '').trim() || DEFAULT_AUTHOR,
  };
}

function quotedMedia(msg, mellow = {}) {
  const quoted = mellow?.quotedMessage
    || msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage
    || msg?.message?.imageMessage?.contextInfo?.quotedMessage;
  const media = quoted?.imageMessage || quoted?.videoMessage
    || quoted?.stickerMessage || quoted?.documentMessage;
  if (!media) return null;
  const type = quoted.imageMessage ? 'image'
    : quoted.videoMessage ? 'video'
      : quoted.stickerMessage ? 'sticker'
        : 'document';
  return { media, type };
}

/** Build a no-crop WebP sticker from an image/video/sticker buffer. */
export async function makeNoCropSticker(buffer, quality = 80) {
  const { createSticker, StickerTypes } = await import('stickers-formatter');
  const { pack, author } = packInfo();
  let sticker = null;
  for (const q of [quality, 60, 40]) {
    sticker = await createSticker(buffer, {
      pack,
      author,
      type: StickerTypes.FULL,
      id: crypto.randomBytes(16).toString('hex'),
      quality: q,
    });
    if (sticker.length <= MAX_STICKER_BYTES) return sticker;
  }
  throw new Error('Sticker is too large to send, even at low quality.');
}

async function handleNoCropSticker(sock, msg, args, mellow = {}) {
  const chatId = msg.key.remoteJid;
  const picked = quotedMedia(msg, mellow);
  if (!picked) {
    return reply(sock, msg,
      `Reply to an image, video or sticker with *${PREFIX()}nsticker* (or *${PREFIX()}n sticker*).`);
  }

  try {
    const { downloadContentFromMessage } = await import('@whiskeysockets/baileys');
    const stream = await downloadContentFromMessage(picked.media, picked.type);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    let buffer = Buffer.concat(chunks);

    if (picked.type === 'video') {
      try {
        const ff = await import('../../lib/ffmpeg.js');
        const duration = await ff.getDurationFromFile(buffer);
        if (duration > 5) buffer = await ff.trimVideo(buffer, 'mp4', 0, 5);
      } catch { /* ffmpeg unavailable — let the formatter try the original */ }
    }

    const sticker = await makeNoCropSticker(buffer);
    await reply(sock, msg, { sticker });
  } catch (err) {
    return reply(sock, msg, `Could not make the no-crop sticker: ${err.message}`);
  }
}

export const commands = [
  {
    name: 'nsticker',
    aliases: ['nstick', 'stickerfull', 'sfull', 'nocrop', 'n'],
    execute: handleNoCropSticker,
  },
];
