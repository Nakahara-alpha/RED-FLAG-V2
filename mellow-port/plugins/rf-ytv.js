// .ytv — OVERRIDE plugin for Mellow's stock plugins/ytv.js.
//
// Stock .ytv only takes a YouTube link. This version also takes a song/video
// NAME ("ytv あぶく"): it searches YouTube like .play, sends the details card
// (cover photo + caption, visible to everyone), then the video. Downloading and
// re-encoding reuse Mellow's own helpers exactly like stock .ytv
// (lib/yt.js ytVideo = yt-dlp + cookies.txt, lib/ffmpeg.js toVideo).
import fs from "fs";
import { songCaption, mediaCaption, pickVideo, youtubeId } from "../rf/lib/media-card.js";
import { raiseHeaderLimit, searchYouTube, shortError } from "../rf/lib/yt-find.js";

// YouTube's response headers outgrew Node's 16 KB default ("Header overflow").
raiseHeaderLimit();

const MAX_SEARCH_SECONDS = 20 * 60;        // search picks; direct links are not limited
const MAX_INLINE_VIDEO = 64 * 1024 * 1024; // bigger files go as a document

const defaultDeps = {
  search: (q) => searchYouTube(q), // yt-search, then yt-dlp's own search
  ytVideo: async (url) => (await import("../lib/yt.js")).ytVideo(url),
  toVideo: async (buf) => (await import("../lib/ffmpeg.js")).toVideo(buf, "mp4"),
  fetchBuffer: async (url) => (await import("../lib/index.js")).fetchBuffer(url),
  readFile: (f) => fs.readFileSync(f),
  removeFile: (f) => { try { fs.unlinkSync(f); } catch {} },
};

const safeName = (t) => String(t || "video").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "video";

export async function handleYtv(sock, msg, args = [], mellow = {}, injected = {}) {
  const deps = { ...defaultDeps, ...injected };
  const chatID = mellow.chatID || msg.key.remoteJid;
  const input = args.join(" ").trim() || String(mellow.quotedLink || mellow.quotedMessageText || "").trim();
  if (!input) {
    return sock.sendMessage(chatID, { text: "🎬 Give me a YouTube link or a song/video name: *.ytv あぶく*" }, { quoted: msg });
  }

  let file;
  try {
    let video = null;
    let url;
    const id = youtubeId(input);
    if (id) {
      url = `https://www.youtube.com/watch?v=${id}`;
      try { video = await deps.search({ videoId: id }); } catch { video = null; } // details are optional for links
      if (video) video = { ...video, url };
    } else {
      video = pickVideo(await deps.search(input), MAX_SEARCH_SECONDS);
      if (!video) return sock.sendMessage(chatID, { text: `🎬 No video under 20 minutes found for "${input}".` }, { quoted: msg });
      url = video.url;
    }

    if (video?.title) {
      let cover = null;
      const thumb = video.image || video.thumbnail;
      try { cover = thumb ? await deps.fetchBuffer(thumb) : null; } catch { cover = null; }
      const caption = songCaption(video, "video");
      await sock.sendMessage(chatID, cover?.length ? { image: cover, caption } : { text: caption }, { quoted: msg });
    }

    file = await deps.ytVideo(url);
    let buffer = deps.readFile(file);
    if (!buffer?.length) return sock.sendMessage(chatID, { text: "🎬 The download came back empty. Try again." }, { quoted: msg });
    try { buffer = await deps.toVideo(buffer); } catch { /* send the original if re-encoding fails */ }

    const title = video?.title ? mediaCaption(video) : undefined;
    if (buffer.length > MAX_INLINE_VIDEO) {
      await sock.sendMessage(chatID, { document: buffer, mimetype: "video/mp4", fileName: `${safeName(video?.title)}.mp4`, caption: title }, { quoted: msg });
    } else {
      await sock.sendMessage(chatID, { video: buffer, mimetype: "video/mp4", caption: title }, { quoted: msg });
    }
  } catch (e) {
    console.error("[RF] ytv failed:", e?.message || e);
    await sock.sendMessage(chatID, { text: `🎬 Couldn't get that video: ${shortError(e)}` }, { quoted: msg });
  } finally {
    if (file) deps.removeFile(file);
  }
}

const command = {
  name: "ytv",
  aliases: ["video", "ytvideo"],
  description: "YouTube video by link OR by name (search) — details card + the video",
  category: "Downloaders",
  usage: "ytv <YouTube link or song/video name>",
  execute: (sock, msg, args, mellow) => handleYtv(sock, msg, args, mellow),
};

export default command;

// Win over Mellow's stock ytv no matter the plugin load order.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-ytv.js");
  } catch {}
}, 5000);
