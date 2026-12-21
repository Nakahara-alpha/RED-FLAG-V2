// .yta — OVERRIDE for Mellow's stock plugins/yta.js. Same behaviour (YouTube
// link → audio), but stock sent the MP3 labelled "audio/mp4", which many
// phones can't play. This re-encodes to AAC (rf/lib/wa-audio.js) first.
import fs from "fs";
import { toWhatsAppAudio } from "../rf/lib/wa-audio.js";
import { raiseHeaderLimit, shortError } from "../rf/lib/yt-find.js";

raiseHeaderLimit();

const YT_URL = /^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[&?][^\s]*)?$/;
export const isYouTubeUrl = (u) => YT_URL.test(String(u || "").trim());

const defaultDeps = {
  ytAudio: async (url) => (await import("../lib/yt.js")).ytAudio(url),
  readFile: (f) => fs.readFileSync(f),
  removeFile: (f) => { try { fs.unlinkSync(f); } catch {} },
  toWaAudio: (buffer, file) => toWhatsAppAudio(buffer, file),
};

export async function handleYta(sock, msg, args = [], mellow = {}, injected = {}) {
  const deps = { ...defaultDeps, ...injected };
  const chatID = mellow.chatID || msg.key.remoteJid;
  const url = String(args[0] || (mellow.quotedMessage ? (mellow.quotedLink || mellow.quotedMessageText) : "") || "").trim();
  if (!url) return sock.sendMessage(chatID, { text: "Usage: .yta <url> or reply to a YouTube video link with .yta" }, { quoted: msg });
  if (!isYouTubeUrl(url)) return sock.sendMessage(chatID, { text: "Please provide a valid YouTube video URL." }, { quoted: msg });
  let file;
  try {
    file = await deps.ytAudio(url);
    const buffer = deps.readFile(file);
    if (!buffer?.length) return sock.sendMessage(chatID, { text: "🎵 The download came back empty. Try again." }, { quoted: msg });
    const playable = await deps.toWaAudio(buffer, file);
    await sock.sendMessage(chatID, { audio: playable.buffer, mimetype: playable.mimetype }, { quoted: msg });
  } catch (e) {
    console.error("[RF] yta failed:", e?.message || e);
    await sock.sendMessage(chatID, { text: `🎵 Couldn't get that audio: ${shortError(e)}` }, { quoted: msg });
  } finally {
    if (file) deps.removeFile(file);
  }
}

const command = {
  name: "yta",
  description: "Download YouTube audio",
  usage: ".yta <url> or reply to a YouTube video link with .yta",
  category: "Downloaders",
  execute: (sock, msg, args, mellow) => handleYta(sock, msg, args, mellow),
};

export default command;

// Win over Mellow's stock yta no matter the plugin load order.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-yta.js");
  } catch {}
}, 5000);
