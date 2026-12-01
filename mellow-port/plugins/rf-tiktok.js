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
import { BOT_NAME } from "../rf/lib/media-card.js";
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
  const caption = deps.caption || "🎵 TikTok";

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
    const cap = deps.caption || (title ? `🎵 ${title}` : caption);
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

// ── search ───────────────────────────────────────────────────────────────────
// TikTok has no public search API. Sources, in order:
//   1. TikWM's feed search: rich results (title, author, length, direct file),
//      but Cloudflare now challenges it from server IPs ("Just a moment…" 403),
//      so on most hosts it fails fast;
//   2. DuckDuckGo (site:tiktok.com): works from servers, gives video links +
//      titles;
//   3. Bing (site:tiktok.com) as a last resort. Its result links are encoded
//      (bing.com/ck/a?…&u=a1<base64>), so they're decoded first.
// Whatever is found is downloaded by the normal chain above (TikWM's download
// API still works from servers).
const lastSearch = new Map(); // chatId → { at, results }
const SEARCH_TTL_MS = 10 * 60 * 1000;
const fmtDuration = (s) => (Number(s) > 0 ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}` : "");
const cleanCaption = (t) => {
  const text = String(t || "").replace(/\s+/g, " ").trim();
  const noTags = text.replace(/(^|\s)#[^\s#]+/g, "").replace(/\s+/g, " ").trim();
  const out = noTags || text || "TikTok video";
  return out.length > 90 ? `${out.slice(0, 89).replace(/\s+\S*$/, "")}…` : out;
};

export async function tikwmSearch(query, count = 8, { fetchJsonFn = fetchJson } = {}) {
  return serialise(async () => {
    const url = `${TIKWM_API}feed/search?keywords=${encodeURIComponent(query)}&count=${count}&cursor=0&web=1&hd=1`;
    const j = await fetchJsonFn(url, { headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36", referer: "https://www.tikwm.com/" } }, 15000);
    if (j?.code !== 0) throw new Error(j?.msg || "TikWM search failed");
    return (j.data?.videos || []).map((v) => {
      const id = String(v.video_id || v.id || "");
      const user = v.author?.unique_id || "";
      return {
        url: id ? `https://www.tiktok.com/@${user || "tiktok"}/video/${id}` : null,
        play: absoluteTikwm(v.play || v.wmplay || null),
        title: cleanCaption(v.title),
        author: user ? `@${user}` : (v.author?.nickname || ""),
        duration: Number(v.duration) || 0,
        cover: absoluteTikwm(v.origin_cover || v.cover || null),
        images: Array.isArray(v.images) ? v.images.map(absoluteTikwm).filter(Boolean) : [],
      };
    }).filter((v) => v.url);
  });
}

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const TT_VIDEO = /^https?:\/\/(?:www\.|m\.)?tiktok\.com\/@([\w.-]+)\/(video|photo)\/(\d{8,25})/;
const decodeEntities = (t) => String(t || "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/\s+/g, " ").trim();
/** Page titles look like "Dazai Osamu Bungo Stray Dogs Edit | TikTok" or "@user on TikTok". */
const cleanSearchTitle = (t, user) => {
  const x = decodeEntities(t).replace(/\s*[|｜-]\s*TikTok\s*$/i, "").replace(/^TikTok\s*[·-]\s*/i, "").trim();
  return !x || /^@?[\w.-]+ on TikTok$/i.test(x) || x === `@${user}` ? "TikTok video" : cleanCaption(x);
};
function pushHit(out, seen, url, title) {
  const m = String(url || "").match(TT_VIDEO);
  if (!m || seen.has(m[3])) return;
  seen.add(m[3]);
  out.push({ url: `https://www.tiktok.com/@${m[1]}/${m[2]}/${m[3]}`, play: null, title: cleanSearchTitle(title, m[1]), author: `@${m[1]}`, duration: 0, cover: null, images: [] });
}

export async function ddgTikTokSearch(query, count = 8, { fetchFn = fetch } = {}) {
  const res = await fetchFn(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(`site:tiktok.com ${query}`)}`, {
    headers: { "user-agent": BROWSER_UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status !== 200) throw new Error(`DuckDuckGo HTTP ${res.status}`); // 202 = its bot check
  const html = await res.text();
  const seen = new Set(), out = [];
  for (const m of html.matchAll(/class="result__a"[^>]*href="[^"]*?uddg=([^&"]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) {
    let url = "";
    try { url = decodeURIComponent(m[1]); } catch { continue; }
    pushHit(out, seen, url, m[2]);
    if (out.length >= count) break;
  }
  return out;
}

const fromBingLink = (u) => {
  try {
    const b64 = u.replace(/^a1/, "").replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64").toString("utf8");
  } catch { return ""; }
};
export async function bingTikTokSearch(query, count = 8, { fetchFn = fetch } = {}) {
  const res = await fetchFn(`https://www.bing.com/search?q=${encodeURIComponent(`site:tiktok.com ${query}`)}&count=30`, {
    headers: { "user-agent": BROWSER_UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Bing HTTP ${res.status}`);
  const html = (await res.text()).replace(/&amp;/g, "&");
  const seen = new Set(), out = [];
  // Result headings: <h2><a href="…/ck/a?…&u=a1<base64url>…">Title</a></h2> (or a plain link).
  for (const m of html.matchAll(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const u = m[1].match(/[?&]u=(a1[A-Za-z0-9_-]+)/);
    pushHit(out, seen, u ? fromBingLink(u[1]) : m[1], m[2]);
    if (out.length >= count) return out;
  }
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?tiktok\.com\/@[\w.-]+\/(?:video|photo)\/\d{8,25}/g)) {
    pushHit(out, seen, m[0], "");
    if (out.length >= count) break;
  }
  return out;
}

/**
 * Search TikTok: TikWM, then DuckDuckGo, then Bing. An empty result carries
 * `.blocked = true` when neither TikWM nor DuckDuckGo answered at all (the
 * server's IP is being turned away), as opposed to "searched, found nothing".
 */
export async function searchTikTok(query, count = 8, deps = {}) {
  const errors = [];
  let answered = false;
  const sources = [
    ["tikwm", deps.tikwmSearch || tikwmSearch],
    ["duckduckgo", deps.ddgTikTokSearch || ddgTikTokSearch],
    ["bing", deps.bingTikTokSearch || bingTikTokSearch],
  ];
  for (const [name, fn] of sources) {
    try {
      const r = await fn(query, count);
      if (r.length) {
        if (errors.length) console.error(`[RF] tiktok search "${query}": ${errors.join(" | ")} → ${name} found ${r.length}`);
        return r;
      }
      errors.push(`${name}: no results`);
      if (name !== "bing") answered = true; // Bing ignores site: for servers, so its "none" proves little
    } catch (e) { errors.push(`${name}: ${String(e?.message || e).split("\n")[0].slice(0, 120)}`); }
  }
  console.error(`[RF] tiktok search "${query}" found nothing — ${errors.join(" | ")}`);
  const none = [];
  if (!answered) none.blocked = true;
  return none;
}

/** The card sent before a searched video (same style as .play / .ytv). */
export function tiktokCard(v) {
  const rows = [`*${v.title}*`, v.author && `👤 ${v.author}`, v.duration && `⏱️ ${fmtDuration(v.duration)}`].filter(Boolean);
  const box = rows.map((r, i) => `${rows.length === 1 ? "▸" : i === 0 ? "┏" : i === rows.length - 1 ? "┗" : "┣"} ${r}`);
  return ["🎵 *Downloading…*", "", ...box, "", `*© ${BOT_NAME()}*`].join("\n");
}

/** Send one search result: card, then the video (TikWM's direct link first, then the full chain). */
async function sendResult(sock, chatId, msg, v, deps = {}) {
  const card = tiktokCard(v);
  let cover = null;
  if (v.cover) { try { cover = await fetchBuffer(v.cover, 20000, 5 * 1024 * 1024); } catch { cover = null; } }
  await sock.sendMessage(chatId, cover?.length ? { image: cover, caption: card } : { text: card }, { quoted: msg });
  const caption = `*${v.title}*${v.author ? ` · ${v.author}` : ""}`;
  if (v.images?.length && await sendImages(sock, chatId, msg, v.images.slice(0, MAX_IMAGES), caption)) return true;
  if (v.play && await sendVideo(sock, chatId, msg, v.play, caption)) return true;
  return (deps.downloadTikTok || downloadTikTok)(sock, chatId, msg, v.url, { ...deps, caption });
}

export async function handleTiktok(sock, msg, args = [], mellow = {}, deps = {}) {
  const chatId = mellow.chatID || msg.key.remoteJid;
  const quoted = mellow.quotedMessage
    ? (mellow.quotedLink || mellow.quotedMessageText || getText(mellow.quotedMessage))
    : (quotedInfo(msg)?.message ? getText(quotedInfo(msg).message) : "");
  const hinted = args.join(" ").trim();
  const url = extractTikTokUrl(hinted) || extractTikTokUrl(quoted);
  const failText = "🎵 TikTok download failed on every downloader — the post may be private, deleted or region-locked. The console has the exact reason ([RF] tiktok failed …).";

  if (url) {
    const ok = await (deps.downloadTikTok || downloadTikTok)(sock, chatId, msg, url);
    if (!ok) await sock.sendMessage(chatId, { text: failText }, { quoted: msg });
    return;
  }

  // ".tiktok 2" → result #2 of this chat's last search
  if (/^\d{1,2}$/.test(hinted)) {
    const last = lastSearch.get(chatId);
    const v = last && Date.now() - last.at < SEARCH_TTL_MS ? last.results[Number(hinted) - 1] : null;
    if (!v) {
      await sock.sendMessage(chatId, { text: `🎵 No recent search here with a #${hinted}. Try *.tiktok search <words>* first.` }, { quoted: msg });
      return;
    }
    if (!(await sendResult(sock, chatId, msg, v, deps))) await sock.sendMessage(chatId, { text: failText }, { quoted: msg });
    return;
  }

  const listMode = /^(search|find|list|s)$/i.test(args[0] || "");
  const query = (listMode ? args.slice(1).join(" ") : hinted) || (!listMode && !hinted ? String(quoted || "").trim() : "");
  if (!query) {
    await sock.sendMessage(chatId, {
      text: "🎵 *TikTok*\n\n" +
        "┣ `.tiktok <link>` — download (or reply to a link)\n" +
        "┣ `.tiktok <words>` — search and send the top video\n" +
        "┗ `.tiktok search <words>` — list results, then `.tiktok 2` to grab #2",
    }, { quoted: msg });
    return;
  }

  const results = await (deps.searchTikTok || searchTikTok)(query, listMode ? 8 : 5, deps);
  if (!results.length) {
    if (results.blocked && !listMode) {
      // TikTok search turns this server away; the same edits are nearly always on YouTube too.
      await sock.sendMessage(chatId, { text: `🎵 TikTok's search isn't answering this server right now, so here's the closest *YouTube* video for "${query}" instead.` }, { quoted: msg });
      const ytv = deps.ytv || (async (...a) => (await import("./rf-ytv.js")).handleYtv(...a));
      await ytv(sock, msg, query.split(/\s+/), mellow);
      return;
    }
    await sock.sendMessage(chatId, {
      text: results.blocked
        ? `🎵 TikTok's search isn't answering this server right now. Send a TikTok link instead, or try *.ytv ${query}*.`
        : `🎵 No TikToks found for "${query}".`,
    }, { quoted: msg });
    return;
  }
  lastSearch.set(chatId, { at: Date.now(), results });

  if (listMode) {
    const lines = results.map((v, i) => `${i + 1}. *${v.title}*${v.author ? ` · ${v.author}` : ""}${v.duration ? ` · ${fmtDuration(v.duration)}` : ""}`);
    await sock.sendMessage(chatId, {
      text: [`🔎 *TikTok* — "${query}"`, "", ...lines, "", `Send *.tiktok <number>* to download one.`, "", `*© ${BOT_NAME()}*`].join("\n"),
    }, { quoted: msg });
    return;
  }
  // Top result; if it fails to download, try the next two before giving up.
  for (const v of results.slice(0, 3)) {
    if (await sendResult(sock, chatId, msg, v, deps)) return;
  }
  await sock.sendMessage(chatId, { text: failText }, { quoted: msg });
}

const command = {
  name: "tiktok",
  description: "Download a TikTok by link, or search TikTok by words",
  category: "Downloaders",
  usage: "tiktok <link | words> · tiktok search <words> · tiktok <number>",
  aliases: ["ttdl", "tt-dl", "tiktokdl", "tiktokdownload"],
  execute: (sock, msg, args = [], mellow = {}) => handleTiktok(sock, msg, args, mellow),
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
