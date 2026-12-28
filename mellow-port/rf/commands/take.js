// .take — resend a sticker under the bot's name, or one you type:
//   .take · .take Name Author · .take Any name, Any author
// Only the name changes: animation, quality and sound stay.
import { reply, PREFIX } from '../lib/helpers.js';
import { packInfo } from '../lib/sticker-name.js';
import { resendSticker } from './asticker.js';

export function chosenName(args = []) {
  const text = args.join(' ').trim(), ours = packInfo();
  if (!text) return ours;
  const [pack, author] = text.includes(',') ? text.split(',').map((s) => s.trim()) : args;
  return { pack: pack || ours.pack, author: author || ours.author };
}

export async function handleTake(sock, msg, args = [], mellow = {}) {
  try {
    if (await resendSticker(sock, msg, mellow, chosenName(args))) return;
    return await reply(sock, msg, `Reply to a sticker with *${PREFIX()}take*.`);
  } catch (err) {
    console.error('[RF] take failed:', err?.message || err);
    return reply(sock, msg, `Couldn't rename that sticker: ${err?.message || 'unknown error'}`);
  }
}
