// .take — resend a sticker under the bot's name, or one you type:
//   .take · .take Name Author · .take Any name, Any author
// Only the name changes, so animated stickers keep their quality and speed.
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { reply, PREFIX, unwrapMessage } from '../lib/helpers.js';
import { packInfo, nameSticker } from '../lib/sticker-name.js';

export function chosenName(args = []) {
  const text = args.join(' ').trim(), ours = packInfo();
  if (!text) return ours;
  const [pack, author] = text.includes(',') ? text.split(',').map((s) => s.trim()) : args;
  return { pack: pack || ours.pack, author: author || ours.author };
}

export async function handleTake(sock, msg, args = [], mellow = {}) {
  const sticker = unwrapMessage(mellow.quotedMessage)?.stickerMessage;
  if (!sticker) return reply(sock, msg, `Reply to a sticker with *${PREFIX()}take*.`);
  try {
    const chunks = [];
    for await (const c of await downloadContentFromMessage(sticker, 'sticker')) chunks.push(c);
    return await reply(sock, msg, { sticker: nameSticker(Buffer.concat(chunks), chosenName(args)), keepName: true });
  } catch (err) {
    console.error('[RF] take failed:', err?.message || err);
    return reply(sock, msg, `Couldn't rename that sticker: ${err?.message || 'unknown error'}`);
  }
}
