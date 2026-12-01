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

const MAX_DURATION = 10 * 60;
const BOT_NAME = () => process.env.BOT_NAME || "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";

const defaultDeps = {
  search: async (q) => (await import("yt-search")).default(q),
  ytAudio: async (url) => (await import("../lib/yt.js")).ytAudio(url),
  fetchBuffer: async (url) => (await import("../lib/index.js")).fetchBuffer(url),
  writeTags: async (tags, file) => (await import("node-id3")).default.write(tags, file),
  readFile: (f) => fs.readFileSync(f),
  removeFile: (f) => { try { fs.unlinkSync(f); } catch {} },
};

const fmtViews = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
};

/** The details caption everyone sees. */
export function songCaption(video) {
  const lines = [`🎵 *${video.title}*`];
  if (video.author?.name) lines.push(`👤 ${video.author.name}`);
  const meta = [video.timestamp && `⏱️ ${video.timestamp}`, video.views && `👁️ ${fmtViews(video.views)} views`, video.ago && `📅 ${video.ago}`].filter(Boolean);
  if (meta.length) lines.push(meta.join(" · "));
  if (video.url) lines.push(`🔗 ${video.url}`);
  lines.push("", "⬇️ Sending the audio…", `*© ${BOT_NAME()}*`);
  return lines.join("\n");
}

/** First result that is a real video under 10 minutes. */
export function pickVideo(results) {
  return (results?.videos || []).find((v) => v?.url && Number(v.seconds) > 0 && v.seconds <= MAX_DURATION) || null;
}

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
      await deps.writeTags({
        title: video.title,
        artist: video.author?.name,
        description: video.description,
        ...(cover?.length ? { image: { mime: "image/jpeg", type: { id: 3, name: "front cover" }, imageBuffer: cover } } : {}),
      }, file);
    } catch { /* tags are a nicety; never block the song */ }
    const buffer = deps.readFile(file);
    if (!buffer?.length) return sock.sendMessage(chatID, { text: "🎵 The download came back empty. Try again." }, { quoted: msg });
    await sock.sendMessage(chatID, { audio: buffer, mimetype: "audio/mp4" }, { quoted: msg });
  } catch (e) {
    console.error("[RF] play failed:", e?.message || e);
    await sock.sendMessage(chatID, { text: `🎵 Couldn't get that song: ${e?.message || "unknown error"}` }, { quoted: msg });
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
