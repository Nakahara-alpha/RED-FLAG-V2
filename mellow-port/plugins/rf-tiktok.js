// TikTok downloader — OVERRIDE plugin. Mellow's stock `plugins/tiktok.js` is
// tracked upstream, so we leave it untouched and register this version after
// load. That means `git pull` / `.update` can restore stock without wiping the
// fix; the delayed registration below wins no matter what order plugins load in.
//
// Uses TikWM's public API (no user key), serialises requests to respect its
// free-tier rate limit, downloads the media through the bot (so WhatsApp gets
// real bytes instead of an expiring hotlink), and supports both video and
// photo-slideshow posts.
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

function extractTikTokUrl(text) {
  const m = String(text || "").match(/https?:\/\/[^\s<>"']+/i);
  if (!m) return null;
  const raw = m[0].replace(/[)\].,!?]+$/g, "");
  let u;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "tiktok.com" && !host.endsWith(".tiktok.com")) return null;
  return raw;
}

async function tikwmLookup(url) {
  return serialise(async () => {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      const endpoint = `${TIKWM_API}?url=${encodeURIComponent(url)}&hd=1`;
      let j;
      try {
        j = await fetchJson(endpoint, {
          headers: {
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
            "accept": "application/json,text/plain,*/*",
            "referer": "https://www.tikwm.com/",
          },
        }, 30000);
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

const command = {
  name: "tiktok",
  description: "Download a TikTok video or photo post",
  category: "Downloaders",
  usage: "tiktok <TikTok URL> (or reply to a message containing the link)",
  aliases: ["ttdl", "tt-dl", "tiktokdl", "tiktokdownload"],
  execute: async (sock, msg, args = [], mellow = {}) => {
    const chatId = mellow.chatID || msg.key.remoteJid;
    const quoted = mellow.quotedMessage
      ? (mellow.quotedMessageText || getText(mellow.quotedMessage))
      : (quotedInfo(msg)?.message ? getText(quotedInfo(msg).message) : "");
    const hinted = args.join(" ").trim();
    const url = extractTikTokUrl(hinted) || extractTikTokUrl(quoted);

    if (!url) {
      await sock.sendMessage(chatId, {
        text: "🎵 Send a TikTok link, or reply to one with *.tiktok*.\nExample: .tiktok https://vm.tiktok.com/xxxxxx/",
      }, { quoted: msg });
      return;
    }

    let data;
    try {
      data = await tikwmLookup(url);
    } catch (e) {
      const fallback = await ruhendLookup(url);
      if (fallback?.video) {
        const ok = await sendVideo(sock, chatId, msg, fallback.video, cleanTitle(fallback));
        if (ok) return;
      }
      console.error("[RF] tiktok lookup failed:", e.message);
      await sock.sendMessage(chatId, {
        text: "🎵 TikTok download failed — the link may be private, region-locked, or the service is busy. Try again in a moment.",
      }, { quoted: msg });
      return;
    }

    const videoUrl = data.hdplay || data.play || data.wmplay;
    const title = cleanTitle(data);
    const caption = title ? `🎵 ${title}` : "🎵 TikTok";

    if (videoUrl) {
      const ok = await sendVideo(sock, chatId, msg, videoUrl, caption);
      if (ok) return;
    }

    const images = (Array.isArray(data.images) ? data.images : [])
      .map((item) => (typeof item === "string" ? item : item?.url))
      .filter(Boolean)
      .slice(0, MAX_IMAGES);
    if (images.length) {
      let sent = 0;
      for (let i = 0; i < images.length; i++) {
        try {
          const buffer = await fetchBuffer(images[i], 60000, 15 * 1024 * 1024);
          await sock.sendMessage(chatId, {
            image: buffer,
            caption: i === 0 ? caption : undefined,
          }, i === 0 ? { quoted: msg } : undefined);
          sent++;
        } catch (e) {
          console.error("[RF] tiktok image failed:", e.message);
        }
      }
      if (sent) return;
    }

    await sock.sendMessage(chatId, {
      text: "🎵 That post has no downloadable video or images (it may be private or region-locked).",
    }, { quoted: msg });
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
