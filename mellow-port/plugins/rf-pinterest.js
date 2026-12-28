// RED FLAG — Pinterest (.p): keyword image fetch + stickerizer.
//
// Sources, in order:
//   1. Official Pinterest API (/v5/search/partner/pins) — used the moment
//      PINTEREST_ACCESS_TOKEN, or PINTEREST_APP_ID + PINTEREST_APP_SECRET,
//      is set in the env (client-credentials token, cached ~25 days).
//   2. Pinterest's own public web search (keyless, login-free) — the SAME
//      ranking the Pinterest app/site uses, which is what makes "son meme"
//      return the SON wordplay memes instead of literal family photos.
//   3. Bing's image index of Pinterest — last resort only (poor meme queries).
//
// Never invents results: if every source comes back empty, the command says
// exactly that. If downloads/conversions/sends fail, they are counted and
// reported — no silent "done".
//
// Usage:
//   .p <query> [count] [from <start>]          → send up to `count` images   (default 5,  max 30)
//   .p sticker <query> [count] [from <start>]  → send up to `count` stickers (default 10, max 50)
// `from` is 1-based: "from 51" starts at the 51st ranked result, so a second
// request can move past the first 50 instead of re-sending the same batch.
// Without it, results are picked at random from the best matches.
//
// Sticker name/author come from STICKER_PACKNAME exactly like the stock .s
// command (pack,author — missing author falls back to the stock default), so
// .p stickers look identical to every other sticker the bot makes. Framing is
// not stock: wallpaper-shaped images are REJECTED outright and backfilled from
// the pool, while accepted images are converted with fit: contain (the WHOLE
// picture, no cropping) so wide memes and tall-ish pictures stay intact.
import { StickerTypes } from "stickers-formatter";
import { randomOrder } from "../rf/lib/random-order.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const IMG_DEFAULT = 5;
const IMG_CAP = 30;
const STICKER_DEFAULT = 10;
const STICKER_CAP = 50;
const RANDOM_POOL = 120; // results to pick from
const RANDOM_BEST = 80; // the most relevant of those come first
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
// (/originals/, /1200x/, /736x/, /564x/, /474x/, /236x/...). Bing's `murl`
// entries are often 236x/474x thumbnails; upgrade those to 736x so stickers are
// made from a sharp source instead of being upscaled from a postage stamp.
export function pinimgSized(url) {
  return String(url)
    .split("?")[0]
    .replace(/\/originals\//, "/736x/")
    .replace(/\/orig\//, "/736x/")
    .replace(/\/(?:236x|474x|564x|600x)\//, "/736x/");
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

// EXACTLY the stock sticker.js behavior - .p stickers must match .s stickers.
export const DEFAULT_STICKER_PACK = "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";
export const DEFAULT_STICKER_AUTHOR = "𝑅𝛯𝐷 𝐹𝐿𝛥𝐺";
export function parseStickerPackname(env) {
  const [nameRaw, authorRaw] = String(env || "").split(",");
  return {
    pack: nameRaw || DEFAULT_STICKER_PACK,
    author: authorRaw || DEFAULT_STICKER_AUTHOR,
  };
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

// Pinterest's own web search API — keyless and login-free. This is the SAME
// ranking the Pinterest app/website uses, which is the whole point: Bing's
// "son meme pinterest" index returned literal family-son photos, while
// Pinterest itself returns the SON wordplay memes. Only the PWS handler header
// is required (verified live); no cookies/CSRF/API key. Results are
// `resource_response.data.results`; pagination is `resource_response.bookmark`.
const PWS_HANDLER = "www/index.js";

// Search items carry multiple CDN sizes. Prefer 736x (sharp but not a huge
// original); skip non-WhatsApp image types (HEIC originals) so the download
// path never gets a file WhatsApp can't display.
export function pickSearchImage(item) {
  const images = item?.images || {};
  for (const size of ["736x", "474x", "236x", "orig"]) {
    const u = images[size]?.url;
    if (u && /\.(jpe?g|png|webp)$/i.test(String(u).split("?")[0])) return u;
  }
  return null;
}

// "son meme" needs the SON wordplay memes, not literal family photos. Pinterest's
// own ranking is close, but ads/off-topic pins sneak in. For meme asks, the
// community's own signal is the crying/laughing emoji in the title ("son😭😭😭")
// — the owner confirmed that's the definitive tell. Rank those first, then
// titles that literally say meme/funny, then query-word matches. This only
// reranks Pinterest results; it never invents pins.
const MEME_EMOJI_RE = /[\u{1F62D}\u{1F602}\u{1F923}\u{1F480}\u{1F639}]/u;
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function scoreSearchItem(item, query) {
  const title = String(item?.title || item?.grid_title || "");
  const alt = String(item?.alt_text || item?.auto_alt_text || "");
  const text = `${title} ${alt}`;
  const q = String(query || "").toLowerCase().trim();
  const memeAsk = /\bmeme\b|\bfunny\b/.test(q);
  let score = 0;
  if (MEME_EMOJI_RE.test(text)) score += memeAsk ? 10 : 1;
  if (memeAsk && /\bmeme\b|\bfunny\b/i.test(title)) score += 5;
  for (const t of q.split(/\s+/).filter((w) => w.length >= 2 && !/^(meme|funny)$/.test(w))) {
    const word = new RegExp(`\\b${escRe(t)}\\b`, "i");
    if (word.test(title)) score += 4;
    else if (title.toLowerCase().includes(t)) score += 1;
    if (word.test(alt)) score += 1;
  }
  return score;
}

export const PINTEREST_MAX_POOL = 500; // 20 search pages; enough for 10 sticker batches

export async function pinterestSearchUrls(query, want, seed = [], from = 1) {
  const urls = [...seed];
  const start = Math.max(0, (Number(from) || 1) - 1);
  const need = Math.max(1, Number(want) || 1);
  // Need enough ranked results to reach the requested start point AND return
  // `want` items after it. The seed (official API) still occupies the front.
  const needed = start + need;
  if (urls.length >= needed) return urls.slice(start, start + need);
  const seen = new Set(urls.map((u) => String(u).split("?")[0]));
  const candidates = [];
  const seenBookmarks = new Set();
  let bookmark = "";
  // Always look at ~2 pages for small asks so a high-signal pin on page 2 can
  // outrank a page-1 ad/off-topic pin. Deep `from` requests grow the pool up to
  // a hard 500-result cap instead of silently re-sending the first batch.
  const collectTarget = Math.min(Math.max(needed - urls.length, 50), PINTEREST_MAX_POOL);
  const maxPages = Math.min(20, Math.ceil(collectTarget / 25) + 1);
  const source = `/search/pins/?q=${encodeURIComponent(query)}`;
  const api = `https://www.pinterest.com/resource/BaseSearchResource/get/?source_url=${encodeURIComponent(source)}&data=`;
  for (let page = 0; page < maxPages && candidates.length < collectTarget; page++) {
    const data = {
      options: {
        query,
        scope: "pins",
        bookmarks: [bookmark],
        page_size: 25,
        field_set_key: "unauth_react",
        no_fetch_context_on_resource: false,
      },
      context: {},
    };
    const res = await fetch(api + encodeURIComponent(JSON.stringify(data)), {
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/javascript, */*; q=0.01",
        "X-Pinterest-PWS-Handler": PWS_HANDLER,
        "X-Pinterest-AppState": "active",
        "X-Pinterest-Source-Url": source,
        Referer: `https://www.pinterest.com${source}`,
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) throw new Error(`search HTTP ${res.status}`);
    const j = await res.json().catch(() => ({}));
    const rr = j?.resource_response;
    if (!rr || rr.status !== "success") throw new Error(`search ${rr?.status || "failed"}`);
    for (const item of Array.isArray(rr.data?.results) ? rr.data.results : []) {
      if (item?.type === "story") continue; // stories/ads aren't search pins
      const img = pickSearchImage(item);
      if (!img) continue;
      const key = String(img).split("?")[0];
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ img, score: scoreSearchItem(item, query), order: candidates.length });
    }
    const next = rr.bookmark;
    if (!next || next === "-end-" || seenBookmarks.has(next)) break;
    seenBookmarks.add(next);
    bookmark = next;
  }
  candidates.sort((a, b) => b.score - a.score || a.order - b.order);
  const ranked = [...urls, ...candidates.map((c) => c.img)];
  return ranked.slice(start, start + need);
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
  // Keep paging deeper when a big pool is requested (sticker mode overfetches
  // aggressively because ratio-rejected candidates don't consume a slot). The
  // loop stops as soon as `want` unique URLs exist, so small asks stay cheap.
  for (let first = 36; first <= 350; first += 35) {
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

// Sticker-mode gate. Two rules:
//   1. Wallpapers/posters don't get accepted at all. The width:height ratio
//      must sit in an intentionally ASYMMETRIC window: nothing taller than 4:5
//      (0.8), and nothing wider than ~3:2 (1.55) — that rejects 16:10 and 16:9
//      desktop wallpapers while still letting normal wide memes through, because
//      wider is a little more acceptable than taller here. Outside the window
//      the image is REJECTED and the caller backfills from a deep pool.
//   2. NO cropping. Accepted images are passed through untouched; sticker mode
//      converts them with fit: contain, so the full picture survives.
// Returns the raw bytes for accepted images, null for wallpaper-shaped ones, or
// the raw bytes when sharp is unavailable/can't decode (better unframed than skipped).
export const STICKER_MIN_RATIO = 0.8; // 4:5 — anything taller = wallpaper/poster
export const STICKER_MAX_RATIO = 1.55; // ~3:2 — rejects 16:10/16:9 PC wallpapers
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
        return null; // wallpaper/poster-shaped — not sticker material
      }
    }
    return raw; // accepted: no crop, no resize — the converter fits it in whole
  } catch (err) {
    console.error("pinterest ratio check:", err?.message || err);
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
  usage: ".p <query> [count] [from <start>]  |  .p sticker <query> [count] [from <start>]  (max 30 images / 50 stickers; wallpapers skipped, no cropping)",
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
    // Optional "from <n>" start point (1-based) — must come after the query.
    // Without it, the picks are random.
    let from = 1;
    let random = true;
    let badFrom = false;
    if (rest.length >= 2 && rest[rest.length - 2].toLowerCase() === "from") {
      if (/^\d{1,4}$/.test(rest[rest.length - 1])) {
        from = Math.max(1, parseInt(rest[rest.length - 1], 10) || 1);
        random = false;
        rest.splice(-2, 2);
      } else {
        badFrom = true;
      }
    } else if ((rest[rest.length - 1] || "").toLowerCase() === "from") {
      badFrom = true;
    }
    if (badFrom) {
      return sock.sendMessage(
        chatID,
        { text: `"from" needs a result number, e.g. .p sticker jjba 20 from 51` },
        { quoted: msg },
      );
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
            "• .p <query> [count] [from <start>] — Pinterest images\n" +
            "• .p sticker <query> [count] [from <start>] — stickers; wallpapers/posters skipped (max 50)\n" +
            "Example: .p sticker jjba 20 from 51",
        },
        { quoted: msg },
      );
    }
    if (from > PINTEREST_MAX_POOL) {
      return sock.sendMessage(
        chatID,
        { text: `Pinterest search paging stops at #${PINTEREST_MAX_POOL}.` },
        { quoted: msg },
      );
    }
    const want = stickerMode
      ? Math.min(Math.max(count || STICKER_DEFAULT, 1), STICKER_CAP)
      : Math.min(Math.max(count || IMG_DEFAULT, 1), IMG_CAP);

    // 1) official API when configured, 2) Pinterest's own keyless web search,
    // 3) Bing index only as the last resort. Overfetch candidates: some pinimg
    // URLs are dead or fail conversion, and the command must still deliver the
    // asked-for count instead of coming up short.
    // Sticker mode is far hungrier: ratio-rejected posters/wallpapers consume a
    // candidate without producing a sticker, so ask for ~6x the count + slack.
    // `from` shifts the whole window; it never increases what gets SENT.
    const offset = from - 1;
    const needed = stickerMode
      ? Math.min(want * 6 + 20, 320)
      : Math.min(want + Math.ceil(want / 4) + 4, 80);
    const overfetch = random ? Math.max(needed, RANDOM_POOL) : needed;
    let urls = [];
    // The official API has no offset cursor. For a deep start, go straight to
    // Pinterest's keyless web search, which pages by bookmark; otherwise a
    // "from 51" ask would quietly resend page 1. On from 1, keep the official
    // page as the seed and let the web search fill the pool.
    if (from > 1) {
      try {
        urls = await pinterestSearchUrls(query, overfetch, [], from);
      } catch (err) {
        console.error("pinterest web search:", err?.message || err);
      }
    } else {
      try {
        const api = await pinterestApiUrls(query, overfetch);
        if (api) urls = api;
      } catch (err) {
        console.error("pinterest api:", err?.message || err);
      }
      // Pinterest's own web search is the keyless, zero-config source — and the
      // only one with Pinterest's actual ranking. Use it to fill the pool even
      // when the official API returned a page; Bing is the last resort.
      if (urls.length < overfetch) {
        try {
          urls = await pinterestSearchUrls(query, overfetch, urls, 1);
        } catch (err) {
          console.error("pinterest web search:", err?.message || err);
        }
      }
    }
    if (!urls.length) {
      try {
        // Bing has no real offset cursor; fetch through the window and slice.
        const bingWant = Math.min(offset + overfetch, 350);
        const all = await bingUrls(query, bingWant);
        urls = all.slice(offset, offset + overfetch);
      } catch (err) {
        console.error("pinterest bing:", err?.message || err);
      }
    }
    if (!urls.length) {
      return sock.sendMessage(
        chatID,
        {
          text:
            from > 1
              ? `No Pinterest results from #${from} for *${query}* — that search has no more.`
              : `No results for *${query}* right now — nothing came back.`,
        },
        { quoted: msg },
      );
    }

    if (random) urls = randomOrder(urls, Math.max(RANDOM_BEST, want * 4));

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
              // FULL = fit: contain. The whole image is kept (transparent
              // padding if needed) — never the converter's cover-crop.
              type: StickerTypes.FULL,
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

    const fromLabel = from > 1 ? ` from #${from}` : "";
    if (sent === 0) {
      return sock.sendMessage(
        chatID,
        {
          text: skipped
            ? `All ${urls.length} pins${fromLabel} for *${query}* were wallpapers/posters — nothing sticker-shaped. Try a different search or a later start.`
            : `Found ${urls.length} pins${fromLabel} for *${query}* but couldn't ${
                stickerMode ? "build or send any stickers" : "send the images"
              } this time.`,
        },
        { quoted: msg },
      );
    }
    if (sent < want) {
      const text =
        !failed && skipped
          ? `Only ${sent} sticker-shaped image${sent === 1 ? "" : "s"}${fromLabel} for *${query}* — ${skipped} wallpaper${skipped === 1 ? "" : "s"} skipped.`
          : !failed && idx >= urls.length
            ? `Only ${sent} ${stickerMode ? "stickers" : "images"} available${fromLabel} for *${query}*.`
            : `Done — ${sent} sent, ${failed} failed.`;
      await sock.sendMessage(chatID, { text });
    }
  },
};
