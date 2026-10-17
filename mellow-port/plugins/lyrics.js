// Song metadata + lyrics live in lib/lyrics.js — shared with NEXUS's get_lyrics
// tool, which pulls the same real text so it can romanize/translate on request.
import { getLyrics, songMeta } from "../lib/lyrics.js";

// Comfortably under the caption ceiling of modern WhatsApp (text messages go far
// higher); leaves margin for emoji counting as more than one character.
const CAPTION_LIMIT = 3900;

export default {
  name: "lyrics",
  description: "Get song lyrics",
  category: "Media",
  usage: "Reply to a song name with .lyrics, or use .lyrics <song name>",
  execute: async (sock, msg, args, mellow = {}) => {
    const { chatID, quotedMessageText } = mellow;
    const song = (quotedMessageText || args.join(" ") || "").trim();
    if (!song) {
      return sock.sendMessage(chatID, {
        text: "Provide a song name — *.lyrics <song>* or reply to one. No API key needed.",
      });
    }
    const meta = await songMeta(song);
    const found = await getLyrics(meta.artist, meta.title, song);
    if (!found) {
      return sock.sendMessage(chatID, {
        text: `Couldn't find the lyrics for *${meta.title}*${meta.artist ? ` by ${meta.artist}` : ""}. Try adding the artist — *.lyrics song - artist*.`,
      });
    }
    const title = found.title || meta.title || song;
    const artist = found.artist || meta.artist || "";
    const header = `*${title}*${artist ? ` by ${artist}` : ""}`;
    const full = `${header}\n\n${found.text}`;

    // ONE message: cover image with title + full lyrics as its caption.
    if (meta.cover && full.length <= CAPTION_LIMIT) {
      try {
        return await sock.sendMessage(chatID, { image: { url: meta.cover }, caption: full });
      } catch {
        // Caption refused or image fetch failed — fall through to the safe path.
      }
    }
    // Fallback for enormous lyrics (or a refused caption): cover first, then the
    // lyrics as a normal text message. Content always arrives.
    let imageSent = false;
    if (meta.cover) {
      try {
        await sock.sendMessage(chatID, { image: { url: meta.cover }, caption: header });
        imageSent = true;
      } catch { /* cover is optional */ }
    }
    return sock.sendMessage(chatID, { text: imageSent ? found.text : full });
  },
};
