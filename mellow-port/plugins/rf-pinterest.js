// RED FLAG — Pinterest (.p): keyword image fetch + stickerizer.
//
// Sources, in order:
//   1. Official Pinterest API (/v5/search/partner/pins) — used the moment
//      PINTEREST_ACCESS_TOKEN, or PINTEREST_APP_ID + PINTEREST_APP_SECRET,
//      is set in the env (client-credentials token, cached ~25 days).
//   2. Bing's image index of Pinterest (no key; real i.pinimg.com images) —
//      the day-one source while the API app/beta access is pending.
//
// Never invents results: if every source comes back empty, the command says
// exactly that. If downloads/conversions/sends fail, they are counted and
// reported — no silent "done".
//
// Usage:
//   .p <query> [count]          → send up to `count` images   (default 5,  max 30)
//   .p sticker <query> [count]  → send up to `count` stickers (default 10, max 50)
//
// Sticker name/author come from STICKER_PACKNAME exactly like the stock .s
// command (pack,author — missing author falls back to the stock default), so
// .p stickers look identical to every other sticker the bot makes. Framing is
// not stock: wallpaper-shaped images (extreme aspect ratios) are REJECTED
// outright and backfilled from the pool, and accepted images are pre-squared
// with sharp's ATTENTION crop (subject in frame, not the dead centre).
import { StickerTypes } from "stickers-formatter";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const IMG_DEFAULT = 5;
const IMG_CAP = 30;
const STICKER_DEFAULT = 10;
const STICKER_CAP = 50;
const BATCH = 5; // sends per burst
const BATCH_GAP_MS = 1200; // pause between bursts
const DOWNLOAD_CAP = 8 * 1024 * 1024; // don't pull 50MB originals
const STICKER_BYTE_CAP = 500 * 1024; // WhatsApp's practical sticker limit (stock parity)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in the rig)
// ---------------------------------------------------------------------------

// Bing result pages carry the true pin URLs as `murl` entries (html-encoded in
// the initial page, plain in the async fragments). Keep image types only —
// pinimg also hosts .mp4 for video pins, which we can't stickerize.
export function extractPinimgUrls(html) {
  const decoded = String(html).replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const out = new Set();
  for (const m of String(html).matchAll(/murl&quot;:&quot;(https:\/\/i\.pinimg\.com[^&]+?)&quot;/gi)) {
    out.add(m[1]);
  }
  for (const m of decoded.matchAll(/"murl":"(https:\/\/i\.pinimg\.com[^"]+?)"/gi)) {
    out.add(m[1]);
  }
  return [...out].filter((u) => /\.(jpe?g|png|webp)$/i.test(u.split("?")[0]));
}

// Same pin, smaller file: the CDN serves any size segment for a given hash
// (/originals/, /1200x/, /736x/, /564x/, /236x/...).
export function pinimgSized(url) {
  return String(url)
    .split("?")[0]
    .replace(/\/originals\//, "/736x/")
    .replace(/\/orig\//, "/736x/");
}

// Official API items: single image or multiple_images → first usable image URL.
export function pickApiImage(item) {
  const media = item?.media || {};
  let images = media.images;
  if (!images && Array.isArray(media.items)) {
    images = media.items.find((x) => x?.images)?.images;
  }
  if (!images) return null;
  for (const size of ["1200x", "600x", "400x", "orig"]) {
    if (images[size]?.url) return images[size].url;
  }
  return null;
}

// EXACTLY the stock sticker.js behavior — .p stickers must match .s stickers.
export function parseStickerPackname(env) {
  const [nameRaw, authorRaw] = String(env || "").split(",");
  return { pack: nameRaw || "Mellow MD", author: authorRaw || "Mellow" };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

let _token = { value: "", at: 0 };

async function pinterestToken() {
  const direct = (process.env.PINTEREST_ACCESS_TOKEN || "").trim();
  if (direct) return direct;
  const appId = (process.env.PINTEREST_APP_ID || "").trim();
  const secret = (process.env.PINTEREST_APP_SECRET || "").trim();
  if (!appId || !secret) return null; // API not configured — Bing path only
  if (_token.value && Date.now() - _token.at < 25 * 24 * 3600 * 1000) return _token.value;
  const res = await fetch("https://api.pinterest.com/v5/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${appId}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials&scope=boards:read,pins:read",
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`token HTTP ${res.status}`);
  _token = { value: j.access_token, at: Date.now() };
  return _token.value;
}

async function pinterestApiUrls(query, want) {
  const token = await pinterestToken();
  if (!token) return null;
  const country = (process.env.PINTEREST_COUNTRY_CODE || "NG").trim().toUpperCase();
  const urls = [];
  let bookmark = null;
  for (let page = 0; page < 6 && urls.length < want; page++) {
    const u = new URL("https://api.pinterest.com/v5/search/partner/pins");
    u.searchParams.set("term", query);
    u.searchParams.set("country_code", country);
    if (bookmark) u.searchParams.set("bookmark", bookmark);
    const res = await fetch(u, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`search HTTP ${res.status}`);
    const j = await res.json();
    for (const item of Array.isArray(j.items) ? j.items : []) {
      const img = pickApiImage(item);
      if (img) urls.push(img);
      if (urls.length >= want) break;
    }
    bookmark = j.bookmark || null;
    if (!bookmark) break;
  }
  return urls;
}

export async function bingUrls(query, want) {
  const q = encodeURIComponent(`${query} pinterest`);
  const urls = [];
  const seen = new Set();
  const pages = [`https://www.bing.com/images/search?q=${q}&form=HDRSC2&first=1`];
  for (let first = 36; first <= 176; first += 35) {
    pages.push(`https://www.bing.com/images/async?q=${q}&first=${first}&count=35&mmasync=1`);
  }
  for (const url of pages) {
    if (urls.length >= want) break;
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": UA,
          "Accept-Language": "en-US,en;q=0.9",
          Accept: "text/html,application/xhtml+xml",
        },
      });
      if (!res.ok) continue;
      for (const u of extractPinimgUrls(await res.text())) {
        if (seen.has(u)) continue;
        seen.add(u);
        urls.push(u);
        if (urls.length >= want) break;
      }
    } catch {
      // try the next page — one bad page shouldn't kill the command
    }
  }
  return urls;
}

async function fetchImage(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Referer: "https://www.pinterest.com/" },
  });
  if (!res.ok) throw new Error(`image HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error("empty image");
  if (buf.length > DOWNLOAD_CAP) throw new Error("image too large");
  return buf;
}

// Sticker-mode framing. Two rules:
//   1. Wallpapers don't get accepted at all. Only images whose width:height
//      ratio sits in the sticker window (0.8–1.6 — 4:5 through 8:5) qualify;
//      everything else (9:16 phone walls at 0.56, 2:3 posters at 0.67, 16:9
//      desktops at 1.78, 21:9 ultrawides…) is REJECTED — the caller skips it
//      and backfills from the overfetched pool.
//   2. Accepted images are pre-squared with sharp's ATTENTION crop (locks onto
//      the busiest region — usually the subject/face) so the converter's own
//      centre cover-crop becomes a no-op.
// Returns a square JPEG buffer, null for wallpaper-shaped images, or the raw
// bytes when sharp is unavailable/can't decode (better unframed than skipped).
export const STICKER_MIN_RATIO = 0.8; // 4:5 — anything taller = wallpaper/poster
export const STICKER_MAX_RATIO = 1.6; // 8:5 — anything wider = wallpaper
let _sharp = null;
async function getSharp() {
  if (_sharp !== null) return _sharp || null;
  try {
    const m = await import("sharp");
    _sharp = m.default || m;
  } catch {
    _sharp = false;
  }
  return _sharp || null;
}
export async function squareForSticker(raw) {
  const sharp = await getSharp();
  if (!sharp) return raw;
  try {
    const meta = await sharp(raw).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (w && h) {
      const ratio = w / h;
      if (ratio < STICKER_MIN_RATIO || ratio > STICKER_MAX_RATIO) {
        return null; // wallpaper-shaped — not sticker material
      }
    }
    return await sharp(raw)
      .resize(512, 512, { fit: "cover", position: sharp.strategy.attention })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch (err) {
    console.error("pinterest smart-crop:", err?.message || err);
    return raw;
  }
}

async function getStickerId() {
  try {
    const m = await import("../lib/id.js");
    if (m?.default) return String(m.default);
  } catch {
    // stock module not present (local test tree) — make our own
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export default {
  name: "p",
  aliases: ["pinterest", "pint"],
  description: "Pinterest images & stickers by keyword (.p jjba / .p sticker jjba 50)",
  category: "Media",
  usage: ".p <query> [count]  |  .p sticker <query> [count]  (max 30 images / 50 stickers; wallpapers skipped)",
  // Owner/sudo only for now: a 50-sticker flood open to a whole group is a
  // fast way to get the number rate-limited. Flip this one line to open it.
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const chatID = mellow?.chatID || msg?.key?.remoteJid;
    // run_command can dispatch plugins without Mellow's owner gate — enforce the
    // owner-only rule here too (a member asking NEXUS for a 50-sticker flood
    // would otherwise bypass it).
    if (mellow?.fromMe === false) {
      return sock.sendMessage(chatID, { text: "That one's owner-only." }, { quoted: msg });
    }
    const words = (Array.isArray(args) ? args : String(args || "").split(/\s+/)).filter(Boolean);
    let rest = words.slice();
    let stickerMode = false;
    if ((rest[0] || "").toLowerCase() === "sticker") {
      stickerMode = true;
      rest = rest.slice(1);
    }
    let count = null;
    if (rest.length > 1 && /^\d{1,3}$/.test(rest[rest.length - 1])) {
      count = parseInt(rest.pop(), 10);
    }
    const query = rest.join(" ").trim();
    if (!query) {
      return sock.sendMessage(
        chatID,
        {
          text:
            "Usage:\n" +
            "• .p <query> [count] — Pinterest images\n" +
            "• .p sticker <query> [count] — stickers; wallpapers/posters skipped (max 50)",
        },
        { quoted: msg },
      );
    }
    const want = stickerMode
      ? Math.min(Math.max(count || STICKER_DEFAULT, 1), STICKER_CAP)
      : Math.min(Math.max(count || IMG_DEFAULT, 1), IMG_CAP);

    // 1) official API when configured, 2) Bing index of Pinterest, else say so.
    // Overfetch candidates: some pinimg URLs are dead or fail conversion, and the
    // command must still deliver the asked-for count instead of coming up short.
    const sourceWanted = Math.min(want + Math.ceil(want / 4) + 4, 80);
    let urls = [];
    try {
      const api = await pinterestApiUrls(query, sourceWanted);
      if (api) urls = api;
    } catch (err) {
      console.error("pinterest api:", err?.message || err);
    }
    if (!urls.length) {
      try {
        urls = await bingUrls(query, sourceWanted);
      } catch (err) {
        console.error("pinterest bing:", err?.message || err);
      }
    }
    if (!urls.length) {
      return sock.sendMessage(
        chatID,
        { text: `No results for *${query}* right now — nothing came back.` },
        { quoted: msg },
      );
    }

    let createSticker = null;
    let pack = "";
    let author = "";
    let stickerId = "";
    if (stickerMode) {
      ({ createSticker } = await import("stickers-formatter"));
      ({ pack, author } = parseStickerPackname(process.env.STICKER_PACKNAME));
      stickerId = await getStickerId();
    }

    let sent = 0;
    let failed = 0;
    let skipped = 0; // wallpaper-shaped images rejected in sticker mode
    let quotedOnce = false;
    let idx = 0;
    while (idx < urls.length && sent < want) {
      // only fetch what's still needed — dead URLs get backfilled from the
      // overfetched pool by later batches instead of shrinking the result
      const batch = urls.slice(idx, idx + Math.min(BATCH, want - sent));
      idx += batch.length;
      const raws = [];
      const got = await Promise.all(
        batch.map((u) =>
          fetchImage(pinimgSized(u)).catch((err) => {
            console.error("pinterest image:", err?.message || err);
            return null;
          }),
        ),
      );
      for (const b of got) {
        if (b) raws.push(b);
        else failed++; // dead URL — the pool backfills it
      }
      for (const raw of raws) {
        if (sent >= want) break;
        let payload = null;
        if (stickerMode) {
          let sticker = null;
          try {
            const squared = await squareForSticker(raw);
            if (!squared) {
              skipped++; // wallpaper-shaped — backfill from the pool instead
              continue;
            }
            sticker = await createSticker(squared, {
              pack,
              author,
              type: StickerTypes.CROPPED,
              id: stickerId,
              quality: 50,
            });
          } catch (err) {
            console.error("pinterest sticker:", err?.message || err);
          }
          if (!sticker || sticker.length > STICKER_BYTE_CAP) {
            failed++;
            continue;
          }
          payload = { sticker };
        } else {
          payload = { image: raw };
        }
        try {
          await sock.sendMessage(chatID, payload, quotedOnce ? undefined : { quoted: msg });
          quotedOnce = true;
          sent++;
        } catch (err) {
          console.error("pinterest send:", err?.message || err);
          failed++;
        }
      }
      if (idx < urls.length && sent < want) await sleep(BATCH_GAP_MS);
    }

    if (sent === 0) {
      return sock.sendMessage(
        chatID,
        {
          text: skipped
            ? `All ${urls.length} pins for *${query}* were wallpapers/posters — nothing sticker-shaped. Try a different search.`
            : `Found ${urls.length} pins for *${query}* but couldn't ${
                stickerMode ? "build or send any stickers" : "send the images"
              } this time.`,
        },
        { quoted: msg },
      );
    }
    if (sent < want) {
      const text =
        !failed && skipped
          ? `Only ${sent} sticker-shaped image${sent === 1 ? "" : "s"} for *${query}* — ${skipped} wallpaper${skipped === 1 ? "" : "s"} skipped.`
          : !failed && idx >= urls.length
            ? `Only ${sent} ${stickerMode ? "stickers" : "images"} available for *${query}*.`
            : `Done — ${sent} sent, ${failed} failed.`;
      await sock.sendMessage(chatID, { text });
    }
  },
};
