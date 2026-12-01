// TikTok downloader — OVERRIDE plugin. Mellow's stock `plugins/tiktok.js` is
// tracked upstream, so we leave it untouched and register this version after
// load. That means `git pull` / `.update` can restore stock without wiping the
// fix; the delayed registration below wins no matter what order plugins load in.
//
// Uses TikWM's public API (no user key), serialises requests to respect its
// free-tier rate limit, downloads the media through the bot (so WhatsApp gets
// real bytes instead of an expiring hotlink), and supports both video and
// photo-slideshow posts.
import fs from "fs";
import path from "path";
import {
  getText, fetchJson, fetchBuffer, quotedInfo,
} from "../rf/lib/helpers.js";

const TIKWM_API = "https://www.tikwm.com/api/";
const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const MAX_IMAGES = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// TikWM allows roughly one free request/second. Queue every lookup so two
// people using .tiktok at once don't trigger "Free Api Limit".
let _queue = Promise.resolve();
function serialise(fn) {
  const run = _queue.then(fn, fn);
  _queue = run.catch(() => {});
  return run;
}

export function extractTikTokUrl(text) {
  const str = String(text || "");
  // Pasted links often lose their scheme ("vm.tiktok.com/xyz").
  const m = str.match(/https?:\/\/[^\s<>"']+/i)
    || str.match(/(?:^|\s)((?:[\w-]+\.)?tiktok\.com\/[^\s<>"']+)/i);
  if (!m) return null;
  let raw = (m[1] || m[0]).trim().replace(/[)\].,!?]+$/g, "");
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "tiktok.com" && !host.endsWith(".tiktok.com")) return null;
  return raw;
}

async function tikwmLookup(url) {
  return serialise(async () => {
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      const endpoint = `${TIKWM_API}?url=${encodeURIComponent(url)}&hd=1`;
      let j;
      try {
        j = await fetchJson(endpoint, {
          headers: {
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
            "accept": "application/json,text/plain,*/*",
            "referer": "https://www.tikwm.com/",
          },
        }, 15000);
      } catch (e) {
        last = e;
        await sleep(800 * (attempt + 1));
        continue;
      }
      if (j?.code === 0 && j.data) return j.data;
      const msg = String(j?.msg || "TikTok lookup failed");
      last = new Error(msg);
      if (/limit|busy|try again/i.test(msg)) await sleep(1400);
      else break;
    }
    throw last || new Error("TikTok lookup failed");
  });
}

async function ruhendLookup(url) {
  try {
    const { ttdl } = await import("ruhend-scraper");
    const d = await ttdl(url);
    const video = d?.video_hd || d?.video || d?.video_sd || d?.hdplay || d?.play;
    if (!video) throw new Error("no video");
    return { video, title: d?.title || "" };
  } catch {
    return null;
  }
}

function cleanTitle(data) {
  const title = String(data?.title || data?.content_desc?.join?.(" ") || "")
    .replace(/\s+/g, " ")
    .trim();
  return title ? title.slice(0, 300) : "";
}

async function sendVideo(sock, chatId, msg, url, caption) {
  try {
    const buffer = await fetchBuffer(url, 90000, MAX_VIDEO_BYTES);
    await sock.sendMessage(chatId, {
      video: buffer,
      mimetype: "video/mp4",
      caption,
      fileName: "tiktok.mp4",
    }, { quoted: msg });
    return true;
  } catch (e) {
    // Some CDNs block unknown clients. Try once with a browser UA before
    // giving up; if even that fails, let Baileys fetch the URL directly.
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          "referer": "https://www.tiktok.com/",
        },
        signal: AbortSignal.timeout(90000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      if (!buffer.length || buffer.length > MAX_VIDEO_BYTES) throw new Error("bad size");
      await sock.sendMessage(chatId, {
        video: buffer,
        mimetype: "video/mp4",
        caption,
        fileName: "tiktok.mp4",
      }, { quoted: msg });
      return true;
    } catch {
      try {
        await sock.sendMessage(chatId, { video: { url }, mimetype: "video/mp4", caption }, { quoted: msg });
        return true;
      } catch {
        return false;
      }
    }
  }
}

// TikWM sometimes returns site-relative media paths ("/video/media/play/…").
export function absoluteTikwm(u) {
  if (!u || typeof u !== "string") return null;
  if (u.startsWith("//")) return `https:${u}`;
  if (u.startsWith("/")) return `https://www.tikwm.com${u}`;
  return u;
}

// Fallback 2: Mellow's own yt-dlp wrapper — the same downloader that makes
// .ytv work on this host (uses bin/yt-dlp + cookies.txt).
async function ytDlpVideo(url) {
  const { ytVideo } = await import("../lib/yt.js");
  const file = await ytVideo(url);
  try { return fs.readFileSync(file); }
  finally { try { fs.unlinkSync(file); } catch {} }
}

// Fallback 3: Mellow's gallery-dl wrapper (handles photo slideshows too).
async function galleryFiles(url) {
  const { galleryDL } = await import("../lib/gallery-dl.js");
  const dir = await galleryDL(url);
  try {
    return fs.readdirSync(dir).sort().map((f) => {
      const buffer = fs.readFileSync(path.join(dir, f));
      const ext = path.extname(f).toLowerCase();
      const kind = [".mp4", ".mov", ".webm", ".mkv"].includes(ext) ? "video"
        : [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? "image"
          : [".mp3", ".m4a", ".aac", ".ogg"].includes(ext) ? "audio" : null;
      return { buffer, kind };
    }).filter((f) => f.kind && f.buffer.length);
  } finally {
    try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch {}
  }
}

async function sendBufferVideo(sock, chatId, msg, buffer, caption) {
  if (!buffer?.length) throw new Error("empty video");
  if (buffer.length > MAX_VIDEO_BYTES) throw new Error("video too large");
  await sock.sendMessage(chatId, { video: buffer, mimetype: "video/mp4", caption, fileName: "tiktok.mp4" }, { quoted: msg });
}

async function sendImages(sock, chatId, msg, urls, caption) {
  let sent = 0;
  for (let i = 0; i < urls.length; i++) {
    try {
      const buffer = await fetchBuffer(urls[i], 60000, 15 * 1024 * 1024);
      await sock.sendMessage(chatId, { image: buffer, caption: sent === 0 ? caption : undefined }, sent === 0 ? { quoted: msg } : undefined);
      sent++;
    } catch (e) {
      console.error("[RF] tiktok image failed:", e.message);
    }
  }
  return sent;
}

/** Try every downloader in order; returns true once something was delivered.
 *  Order follows Mellow upstream: gallery-dl (its .tiktok since 4 Nov), then
 *  yt-dlp (its .tiktok2 / what .ytv uses), then TikWM, then ruhend. */
export async function downloadTikTok(sock, chatId, msg, url, deps = {}) {
  const lookup = deps.tikwmLookup || tikwmLookup;
  const ytdlp = deps.ytDlpVideo || ytDlpVideo;
  const gallery = deps.galleryFiles || galleryFiles;
  const ruhend = deps.ruhendLookup || ruhendLookup;
  const failures = [];
  const caption = "🎵 TikTok";

  // 1) gallery-dl (videos and photo posts).
  try {
    const files = await gallery(url);
    let sent = 0;
    for (const f of files.slice(0, MAX_IMAGES + 1)) {
      const first = sent === 0;
      const payload = f.kind === "video" ? { video: f.buffer, mimetype: "video/mp4", caption: first ? caption : undefined }
        : f.kind === "image" ? { image: f.buffer, caption: first ? caption : undefined }
          : { audio: f.buffer, mimetype: "audio/mpeg" };
      try { await sock.sendMessage(chatId, payload, first ? { quoted: msg } : undefined); sent++; }
      catch (e) { failures.push(`gallery-dl send: ${e.message}`); }
    }
    if (sent) return true;
    failures.push("gallery-dl: no files");
  } catch (e) {
    failures.push(`gallery-dl: ${e.message}`);
  }

  // 2) yt-dlp.
  try {
    await sendBufferVideo(sock, chatId, msg, await ytdlp(url), caption);
    return true;
  } catch (e) {
    failures.push(`yt-dlp: ${e.message}`);
  }

  // 3) TikWM: gives the title and slideshow images.
  try {
    const data = await lookup(url);
    const title = cleanTitle(data);
    const cap = title ? `🎵 ${title}` : caption;
    const images = (Array.isArray(data.images) ? data.images : [])
      .map((item) => absoluteTikwm(typeof item === "string" ? item : item?.url))
      .filter(Boolean)
      .slice(0, MAX_IMAGES);
    if (images.length && await sendImages(sock, chatId, msg, images, cap)) return true;
    const videoUrl = absoluteTikwm(data.hdplay || data.play || data.wmplay);
    if (videoUrl && await sendVideo(sock, chatId, msg, videoUrl, cap)) return true;
    failures.push("tikwm: no deliverable media");
  } catch (e) {
    failures.push(`tikwm: ${e.message}`);
  }

  // 4) ruhend-scraper.
  const fallback = await ruhend(url);
  if (fallback?.video && await sendVideo(sock, chatId, msg, fallback.video, caption)) return true;
  failures.push("ruhend: no video");

  console.error(`[RF] tiktok failed for ${url} — ${failures.join(" | ")}`);
  return false;
}

const command = {
  name: "tiktok",
  description: "Download a TikTok video or photo post",
  category: "Downloaders",
  usage: "tiktok <TikTok URL> (or reply to a message containing the link)",
  aliases: ["ttdl", "tt-dl", "tiktokdl", "tiktokdownload"],
  execute: async (sock, msg, args = [], mellow = {}) => {
    const chatId = mellow.chatID || msg.key.remoteJid;
    const quoted = mellow.quotedMessage
      ? (mellow.quotedLink || mellow.quotedMessageText || getText(mellow.quotedMessage))
      : (quotedInfo(msg)?.message ? getText(quotedInfo(msg).message) : "");
    const hinted = args.join(" ").trim();
    const url = extractTikTokUrl(hinted) || extractTikTokUrl(quoted);

    if (!url) {
      await sock.sendMessage(chatId, {
        text: "🎵 Send a TikTok link, or reply to one with *.tiktok*.\nExample: .tiktok https://vm.tiktok.com/xxxxxx/",
      }, { quoted: msg });
      return;
    }

    const ok = await downloadTikTok(sock, chatId, msg, url);
    if (!ok) {
      await sock.sendMessage(chatId, {
        text: "🎵 TikTok download failed on every downloader — the post may be private, deleted or region-locked. The console has the exact reason ([RF] tiktok failed …).",
      }, { quoted: msg });
    }
  },
};

export default command;

// Win over Mellow's stock tiktok no matter the plugin load order. Stock stays
// tracked upstream, so updates can restore it without losing this fix.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-tiktok.js");
  } catch {}
}, 5000);
