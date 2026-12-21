// .play — OVERRIDE plugin for Mellow's stock plugins/play.js.
//
// Stock .play announces the song with a text message carrying an
// `externalAdReply` card. WhatsApp no longer shows that ad-style card from
// personal/bot accounts: the sender's own phone shows it, everyone else's hides
// the whole message, so they only ever got the audio. This version sends the
// details as a normal photo (cover art) with a caption, which every client
// renders, then the tagged audio. Download/tagging reuse Mellow's own helpers
// (lib/yt.js ytAudio = yt-dlp, node-id3), exactly what stock .play uses.
import fs from "fs";

import { songCaption, pickVideo, parseSong } from "../rf/lib/media-card.js";
import { raiseHeaderLimit, searchYouTube, shortError } from "../rf/lib/yt-find.js";
import { toWhatsAppAudio } from "../rf/lib/wa-audio.js";

// YouTube's response headers outgrew Node's 16 KB default ("Header overflow").
raiseHeaderLimit();

export { songCaption, pickVideo };

const defaultDeps = {
  search: (q) => searchYouTube(q), // yt-search, then yt-dlp's own search
  ytAudio: async (url) => (await import("../lib/yt.js")).ytAudio(url),
  fetchBuffer: async (url) => (await import("../lib/index.js")).fetchBuffer(url),
  writeTags: async (tags, file) => (await import("node-id3")).default.write(tags, file),
  readFile: (f) => fs.readFileSync(f),
  removeFile: (f) => { try { fs.unlinkSync(f); } catch {} },
  // ytAudio hands back an MP3; re-encode to AAC so every phone can play it.
  toWaAudio: (buffer, file) => toWhatsAppAudio(buffer, file),
};

export async function handlePlay(sock, msg, args = [], mellow = {}, injected = {}) {
  const deps = { ...defaultDeps, ...injected };
  const chatID = mellow.chatID || msg.key.remoteJid;
  const query = args.join(" ").trim() || String(mellow.quotedMessageText || "").trim();
  if (!query) {
    return sock.sendMessage(chatID, { text: "🎵 Give me a song name: *.play burna boy last last*" }, { quoted: msg });
  }

  let file;
  try {
    const video = pickVideo(await deps.search(query));
    if (!video) return sock.sendMessage(chatID, { text: `🎵 No song under 10 minutes found for "${query}".` }, { quoted: msg });

    let cover = null;
    try { cover = video.image ? await deps.fetchBuffer(video.image) : null; } catch { cover = null; }
    const caption = songCaption(video);
    // Plain image+caption (or plain text) — no externalAdReply, so everyone sees it.
    await sock.sendMessage(chatID, cover?.length ? { image: cover, caption } : { text: caption }, { quoted: msg });

    file = await deps.ytAudio(video.url);
    try {
      const song = parseSong(video);
      await deps.writeTags({
        title: song.title,
        artist: song.artist || song.channel || video.author?.name,
        description: video.description,
        ...(cover?.length ? { image: { mime: "image/jpeg", type: { id: 3, name: "front cover" }, imageBuffer: cover } } : {}),
      }, file);
    } catch { /* tags are a nicety; never block the song */ }
    const buffer = deps.readFile(file);
    if (!buffer?.length) return sock.sendMessage(chatID, { text: "🎵 The download came back empty. Try again." }, { quoted: msg });
    const playable = await deps.toWaAudio(buffer, file);
    await sock.sendMessage(chatID, { audio: playable.buffer, mimetype: playable.mimetype }, { quoted: msg });
  } catch (e) {
    console.error("[RF] play failed:", e?.message || e);
    await sock.sendMessage(chatID, { text: `🎵 Couldn't get that song: ${shortError(e)}` }, { quoted: msg });
  } finally {
    if (file) deps.removeFile(file);
  }
}

const command = {
  name: "play",
  aliases: ["song", "music"],
  description: "Search YouTube and send a song (details card + audio)",
  category: "Downloaders",
  usage: "play <song name>",
  execute: (sock, msg, args, mellow) => handlePlay(sock, msg, args, mellow),
};

export default command;

// Win over Mellow's stock play no matter the plugin load order.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-play.js");
  } catch {}
}, 5000);
