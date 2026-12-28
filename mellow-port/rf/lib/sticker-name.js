// Every sticker the bot sends carries the bot's sticker name (STICKER_PACKNAME,
// "pack,author"), whoever made the original. Applied once, where messages leave
// the bot (rfhooks.js), so new commands get it for free.
import { stickerExif, addWebpExif } from './audio-sticker.js';

export function packInfo(raw = process.env.STICKER_PACKNAME) {
  const [pack, author] = String(raw || '').split(',').map((s) => s.trim());
  return { pack: pack || '𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2', author: author || '𝑅𝛯𝐷 𝐹𝐿𝛥𝐺' };
}

/** Same picture, our name. Anything that isn't a WebP comes back unchanged. */
export function nameSticker(webp, { pack, author } = packInfo()) {
  return addWebpExif(webp, stickerExif(pack, author));
}

/** Outgoing message content: name its sticker, unless the command chose a name itself (keepName). */
export function nameOutgoingSticker(content) {
  if (!content || typeof content !== 'object' || !content.sticker) return content;
  const { keepName, ...rest } = content;
  if (keepName || !ArrayBuffer.isView(rest.sticker)) return rest;
  return { ...rest, sticker: nameSticker(Buffer.from(rest.sticker)) };
}
