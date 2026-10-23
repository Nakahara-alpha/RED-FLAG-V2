// `.toimg` — convert a WhatsApp sticker (static or animated WebP) back to PNG.
// The first frame of an animated sticker is used; WhatsApp has no reliable way
// to send WebP animation as a normal image without ffmpeg.
import { reply, PREFIX, contentTypeOf, quotedInfo, downloadQuoted, unwrapMessage } from '../lib/helpers.js';

const MAX_STICKER_BYTES = 15 * 1024 * 1024;
let _sharp = null;

async function getSharp() {
  if (!_sharp) _sharp = (await import('sharp')).default;
  return _sharp;
}

/** Convert a WebP sticker buffer to a PNG (first frame for animations). */
export async function stickerToPng(webp) {
  const sharp = await getSharp();
  return sharp(webp, { animated: false, limitInputPixels: 40_000_000 })
    .png()
    .toBuffer();
}

export async function handleToImg(sock, msg, args = []) {
  const q = quotedInfo(msg);
  if (!q || contentTypeOf(q.message) !== 'sticker') {
    return reply(sock, msg, `🖼️ Reply to a *sticker* with *${PREFIX()}toimg*.`);
  }

  const sticker = unwrapMessage(q.message)?.stickerMessage;
  if (!sticker) return reply(sock, msg, '🖼️ That sticker could not be read.');

  const declaredSize = Number(sticker.fileLength?.low ?? sticker.fileLength ?? 0);
  if (declaredSize > MAX_STICKER_BYTES) {
    return reply(sock, msg, '🖼️ That sticker is too large to convert (max 15 MB).');
  }
  if (sticker.isLottie) {
    return reply(sock, msg, '🖼️ That is an animated Lottie sticker — reply with a normal WebP sticker instead.');
  }

  try {
    const webp = await downloadQuoted(msg);
    if (!webp?.length) return reply(sock, msg, '🖼️ WhatsApp did not return the sticker file. Try again.');
    const png = await stickerToPng(webp);
    return reply(sock, msg, {
      image: png,
      mimetype: 'image/png',
      caption: sticker.isAnimated ? '🖼️ First frame of the animated sticker.' : undefined,
    });
  } catch (err) {
    console.error('[RF] toimg failed:', err.message);
    return reply(sock, msg, "🖼️ Couldn't convert that sticker. It may use an unsupported format.");
  }
}

export const commands = [
  {
    name: 'toimg',
    aliases: ['toimage', 'stickerimg'],
    description: 'Convert a replied sticker to an image',
    execute: handleToImg,
  },
];
