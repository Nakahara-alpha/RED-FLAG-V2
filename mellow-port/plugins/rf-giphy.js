// RED FLAG — Giphy (.gif): keyword GIFs and WhatsApp stickers.
//
// No setup: Giphy's public web client key is embedded in giphy.com's own JS, so
// the owner never supplies a key. We use its search API for real offset paging,
// then fall back to the server-rendered search page if the key stops working.
// The API returns the same ordered /gifs/<slug-ID> (or /stickers/<slug-ID>)
// results, and we still use the stable
// https://media.giphy.com/media/<id>/giphy.{mp4,webp,gif} CDN URLs.
//
// Sources, in order:
//   1. api.giphy.com /v1/{gifs,stickers}/search (offset paging, 5000 deep)
//   2. https://giphy.com/search/<query> (HTML fallback, first 25 only)
// If Giphy's sticker corpus has nothing that actually matches the query (common
// for meme phrases like "son meme"), we fall back to the GIF results and make
// stickers from those — still real Giphy media, just the GIF edition.
//
// Delivery:
//   .gif <query> [count] [from <start>]          → autoplaying MP4 with gifPlayback (default 1, max 10)
//   .gif sticker <query> [count] [from <start>]  → WhatsApp stickers (default 1, max 20)
// `from` is 1-based: "from 21" starts at the 21st ranked result, so a second
// request can move past the first 20 instead of re-sending the same batch.
// Without it, results are picked at random from the top 100.
//
// Honest behavior: every download/conversion/send is checked. We backfill from
// the rest of the result list until the asked-for count is met. If the pool runs
// out or files fail, the command says exactly how many went through — never a
// fake "Done".
import { execFile } from "child_process";
import { createRequire } from "module";
import { promisify } from "util";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { StickerTypes } from "stickers-formatter";
import { randomOrder } from "../rf/lib/random-order.js";

const require = createRequire(import.meta.url);

const execFileP = promisify(execFile);
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const GIF_DEFAULT = 1;
const GIF_CAP = 10;
const RANDOM_POOL = 100; // one API page
const STICKER_DEFAULT = 1;
const STICKER_CAP = 20;
const DOWNLOAD_CAP = 12 * 1024 * 1024; // any larger and WhatsApp delivery gets flaky
const STICKER_ANIM_CAP = 500 * 1024; // WhatsApp animated sticker limit
const STICKER_STATIC_CAP = 100 * 1024; // WhatsApp static sticker limit
const GIPHY_MAX_FROM = 5000; // API pagination caps at 5000 results
// Public key shipped in giphy.com's own web bundle — no registration/config for us.
export const GIPHY_PUBLIC_KEY = "Gc7131jiJuvI7IdN0HZ1D7nh0ow5BU6g";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in the rig)
// ---------------------------------------------------------------------------

export function giphySlug(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

export function buildGiphySearchUrl(query, stickerMode = false) {
  const slug = giphySlug(query);
  if (!slug) return null;
  return `https://giphy.com/search/${encodeURIComponent(slug)}${stickerMode ? "-stickers" : ""}`;
}

export function giphyIdFromSlug(slug) {
  const s = String(slug || "").split("?")[0].split("#")[0].replace(/\/+$/, "");
  const tail = s.split("-").pop();
  if (/^[A-Za-z0-9]{8,}$/.test(tail)) return tail;
  if (/^[A-Za-z0-9]{8,}$/.test(s)) return s;
  return null;
}

export function giphyTitleFromSlug(slug, id = giphyIdFromSlug(slug)) {
  let base = String(slug || "");
  if (id && base.endsWith(id)) base = base.slice(0, -id.length);
  return base.replace(/-+$/g, "").replace(/-/g, " ").trim();
}

// Only the ordered result anchors matter. Giphy usually renders 25 per page.
export function parseGiphyHtml(html, kind = "gifs", limit = 50) {
  const type = kind === "stickers" ? "stickers" : "gifs";
  const out = [];
  const seen = new Set();
  const re = new RegExp(`href="https://giphy\\.com/${type}/([^"]+)"`, "g");
  for (const m of String(html || "").matchAll(re)) {
    let slug = m[1].replace(/&amp;/g, "&").split("?")[0].split("#")[0];
    try {
      slug = decodeURIComponent(slug);
    } catch {
      // keep the raw slug if it has stray percent escapes
    }
    const id = giphyIdFromSlug(slug);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      slug,
      kind: type,
      title: giphyTitleFromSlug(slug, id),
      url: `https://giphy.com/${type}/${slug}`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function giphyMediaUrl(id, file = "giphy.mp4") {
  if (!/^[A-Za-z0-9]+$/.test(String(id || ""))) return null;
  return `https://media.giphy.com/media/${id}/${file}`;
}

// Tokens used for sticker fallback decisions. A sticker result is only trusted
// when EVERY meaningful query token appears in its slug/title; otherwise Giphy's
// sticker corpus has drifted to an unrelated homonym (e.g. "son" → "sonic").
export function giphyTokens(query) {
  return [
    ...new Set(
      (String(query || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((t) => t.length >= 2),
    ),
  ];
}

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function scoreGiphyItem(item, query) {
  const tokens = giphyTokens(query);
  if (!tokens.length) return 0;
  const text = `${item?.title || ""} ${item?.slug || ""}`.toLowerCase();
  let matched = 0;
  let score = 0;
  for (const t of tokens) {
    if (new RegExp(`\\b${escRe(t)}\\b`, "u").test(text)) {
      matched++;
      score += 3;
    } else if (text.includes(t)) {
      matched++;
      score += 1;
    }
  }
  return matched === tokens.length ? score + tokens.length : 0;
}

export function chooseGiphyItems(query, stickerItems, gifItems) {
  const stickers = (Array.isArray(stickerItems) ? stickerItems : [])
    .filter((x) => scoreGiphyItem(x, query) > 0)
    .sort((a, b) => scoreGiphyItem(b, query) - scoreGiphyItem(a, query));
  if (stickers.length) return { items: stickers, fallback: false };
  const gifs = Array.isArray(gifItems) ? gifItems : [];
  if (gifs.length) return { items: gifs, fallback: true };
  return { items: [], fallback: false };
}

export function looksLikeMp4(buf) {
  return Buffer.isBuffer(buf) && buf.length > 12 && buf.toString("ascii", 4, 8) === "ftyp";
}
export function looksLikeWebp(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  );
}

// ---------------------------------------------------------------------------
// Search + download
// ---------------------------------------------------------------------------

export function giphyApiUrl(query, stickerMode = false, limit = 25, offset = 0) {
  const q = String(query || "").trim();
  if (!q) return null;
  const type = stickerMode ? "stickers" : "gifs";
  const u = new URL(`https://api.giphy.com/v1/${type}/search`);
  u.searchParams.set("api_key", GIPHY_PUBLIC_KEY);
  u.searchParams.set("q", q);
  u.searchParams.set("limit", String(Math.min(Math.max(Number(limit) || 25, 1), 100)));
  u.searchParams.set("offset", String(Math.min(Math.max(Number(offset) || 0, 0), GIPHY_MAX_FROM - 1)));
  u.searchParams.set("rating", "pg-13");
  u.searchParams.set("lang", "en");
  return u.toString();
}

export function parseGiphyApi(json, kind = "gifs", limit = 100) {
  const type = kind === "stickers" ? "stickers" : "gifs";
  const rows = Array.isArray(json?.data) ? json.data : [];
  const out = [];
  const seen = new Set();
  for (const x of rows) {
    const id = String(x?.id || "");
    if (!/^[A-Za-z0-9]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const slug = String(x?.slug || id);
    out.push({
      id,
      slug,
      kind: type,
      title: String(x?.title || giphyTitleFromSlug(slug, id)),
      url: String(x?.url || `https://giphy.com/${type}/${slug}`),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export async function giphySearch(query, stickerMode = false, limit = 25, offset = 0) {
  const want = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const start = Math.min(Math.max(Number(offset) || 0, 0), GIPHY_MAX_FROM - 1);
  const kind = stickerMode ? "stickers" : "gifs";
  const apiUrl = giphyApiUrl(query, stickerMode, want, start);
  if (!apiUrl) throw new Error("empty query");
  let apiErr = null;
  try {
    const res = await fetch(apiUrl, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: "https://giphy.com/",
      },
    });
    if (res.ok) return parseGiphyApi(await res.json(), kind, want);
    apiErr = new Error(`search HTTP ${res.status}`);
  } catch (err) {
    apiErr = err;
  }
  // The HTML page only exposes the first 25. Never serve page 1 as if it were
  // page N — a deep request must fail honestly instead of repeating the batch.
  if (start > 0) throw apiErr || new Error("paged search unavailable");
  const url = buildGiphySearchUrl(query, stickerMode);
  if (!url) throw new Error("empty query");
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://giphy.com/",
    },
  });
  if (!res.ok) throw new Error(`search HTTP ${res.status}`);
  const html = await res.text();
  return parseGiphyHtml(html, kind, want);
}

async function fetchBuffer(url, cap = DOWNLOAD_CAP) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Referer: "https://giphy.com/" },
  });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len > cap) throw new Error(`too large (${len} bytes)`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > cap) throw new Error(`too large (${buf.length} bytes)`);
  return buf;
}

// ---------------------------------------------------------------------------
// Sticker conversion (animated where possible)
// ---------------------------------------------------------------------------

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

async function getStickerId() {
  try {
    const m = await import("../lib/id.js");
    if (m?.default) return String(m.default);
  } catch {
    // stock module not present (local test tree) — make our own
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// Same stock split as .p/.s: "pack,author", missing author → stock default.
export const DEFAULT_STICKER_PACK = "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";
export const DEFAULT_STICKER_AUTHOR = "𝑅𝛯𝐷 𝐹𝐿𝛥𝐺";
export function parseStickerPackname(env) {
  const [nameRaw, authorRaw] = String(env || "").split(",");
  return {
    pack: nameRaw || DEFAULT_STICKER_PACK,
    author: authorRaw || DEFAULT_STICKER_AUTHOR,
  };
}

async function addStickerExif(sticker, meta) {
  try {
    // ESM named-export detection misses this CJS package's Exif, but require
    // sees it. Re-add pack/author metadata after ffmpeg rebuilds the animation.
    const { Exif } = require("stickers-formatter");
    if (typeof Exif !== "function") return sticker;
    const out = await new Exif(meta).add(sticker);
    return Buffer.from(out);
  } catch (err) {
    console.error("giphy exif:", err?.message || err);
    return sticker;
  }
}

async function staticSticker(raw, meta) {
  const sharp = await getSharp();
  if (!sharp) return null;
  let png;
  try {
    png = await sharp(raw, { animated: false }).png().toBuffer();
  } catch {
    return null;
  }
  for (const quality of [70, 40, 20]) {
    try {
      const { createSticker } = await import("stickers-formatter");
      const st = await createSticker(png, { ...meta, type: StickerTypes.FULL, quality });
      if (st.length && st.length <= STICKER_STATIC_CAP) return st;
    } catch {
      // try the next quality
    }
  }
  return null;
}

// Animated stickers from Giphy routinely exceed WhatsApp's 500KB cap when they
// are upscaled from 200px to 512px (120 frames can hit ~800KB). ffmpeg rebuilds
// the animation at a sane fps and quality; the first attempt usually lands under
// 300KB. If ffmpeg is unavailable, we still return a real static sticker.
async function ffmpegSticker(raw, meta) {
  const sharp = await getSharp();
  if (!sharp) return null;
  let dir = null;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "rf-giphy-"));
    const gifPath = path.join(dir, "in.gif");
    const gif = await sharp(raw, { animated: true }).gif({ loop: 0 }).toBuffer();
    await fs.writeFile(gifPath, gif);
    const vfFull =
      "fps=10,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000";
    const vfSmall =
      "fps=8,scale=448:448:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000";
    const attempts = [
      { vf: vfFull, q: 40 },
      { vf: vfFull, q: 20 },
      { vf: vfSmall, q: 20 },
    ];
    for (const a of attempts) {
      const outPath = path.join(dir, `out-${a.q}-${a.vf === vfSmall ? "s" : "f"}.webp`);
      try {
        await execFileP(
          "ffmpeg",
          [
            "-y",
            "-loglevel",
            "error",
            "-i",
            gifPath,
            "-vf",
            a.vf,
            "-c:v",
            "libwebp_anim",
            "-quality",
            String(a.q),
            "-loop",
            "0",
            "-an",
            "-t",
            "10",
            outPath,
          ],
          { timeout: 30000, windowsHide: true },
        );
        const out = await fs.readFile(outPath);
        if (out.length && out.length <= STICKER_ANIM_CAP && looksLikeWebp(out)) {
          const withMeta = await addStickerExif(out, meta);
          if (withMeta.length <= STICKER_ANIM_CAP) return withMeta;
        }
      } catch (err) {
        if (err?.code === "ENOENT") break; // no ffmpeg on PATH — go static
        console.error("giphy ffmpeg attempt:", err?.message || err);
      }
    }
  } catch (err) {
    console.error("giphy ffmpeg:", err?.message || err);
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return null;
}

export async function makeGiphySticker(raw, meta) {
  const sharp = await getSharp();
  let pages = 1;
  if (sharp) {
    try {
      const m = await sharp(raw, { animated: true }).metadata();
      pages = Number(m?.pages || 1);
    } catch {
      // fall through: let the converter decide
    }
  }
  if (pages <= 1) return staticSticker(raw, meta);
  // Animated Giphy stickers almost always blow past WhatsApp's 500KB cap when
  // upscaled to 512px (a 120-frame 200px cat = ~840KB), and testing that via
  // createSticker burns ~8s before the rebuild anyway. Go straight to ffmpeg;
  // only fall back to createSticker if ffmpeg isn't available.
  const rebuilt = await ffmpegSticker(raw, meta);
  if (rebuilt) return rebuilt;
  try {
    const { createSticker } = await import("stickers-formatter");
    const st = await createSticker(raw, { ...meta, type: StickerTypes.FULL, quality: 70 });
    if (st.length && st.length <= STICKER_ANIM_CAP) return st;
  } catch (err) {
    console.error("giphy sticker:", err?.message || err);
  }
  return staticSticker(raw, meta);
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export default {
  name: "gif",
  aliases: ["giphy"],
  description: "Giphy GIFs & stickers by keyword (.gif cat / .gif sticker cat 5)",
  category: "Media",
  usage: ".gif <query> [count] [from <start>]  |  .gif sticker <query> [count] [from <start>]  (max 10 GIFs / 20 stickers)",
  // Same reason as .p: a 20-sticker/10-GIF flood shouldn't be open to the whole
  // group, and run_command re-enters with fromMe: true — enforce locally.
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const chatID = mellow?.chatID || msg?.key?.remoteJid;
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
        { text: `"from" needs a result number, e.g. .gif sticker cat 20 from 21` },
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
            "• .gif <query> [count] [from <start>] — autoplaying Giphy GIFs (max 10)\n" +
            "• .gif sticker <query> [count] [from <start>] — WhatsApp stickers (max 20)\n" +
            "Example: .gif sticker cat 20 from 21",
        },
        { quoted: msg },
      );
    }
    if (from > GIPHY_MAX_FROM) {
      return sock.sendMessage(
        chatID,
        { text: `Giphy search paging stops at #${GIPHY_MAX_FROM}.` },
        { quoted: msg },
      );
    }
    const want = stickerMode
      ? Math.min(Math.max(count || STICKER_DEFAULT, 1), STICKER_CAP)
      : Math.min(Math.max(count || GIF_DEFAULT, 1), GIF_CAP);
    const start = from - 1;
    // Fetch extra so download/conversion failures can be backfilled without
    // re-sending the previous batch. `from` itself never increases what is sent.
    const searchLimit = random ? RANDOM_POOL : stickerMode
      ? Math.min(want * 2 + 10, 60)
      : Math.min(want + 5, 30);

    let items = [];
    let usedGifFallback = false;
    let searchError = null;
    try {
      if (stickerMode) {
        let stickerItems = [];
        try {
          stickerItems = await giphySearch(query, true, searchLimit, start);
        } catch (err) {
          console.error("giphy sticker search:", err?.message || err);
        }
        const relevant = stickerItems.filter((x) => scoreGiphyItem(x, query) > 0);
        if (relevant.length) {
          items = random ? randomOrder(relevant) : relevant;
          // If the sticker corpus only has a few real matches, top up from the
          // GIF results at the same offset so the count is still honest.
          if (items.length < want) {
            try {
              const gifItems = await giphySearch(query, false, searchLimit, start);
              const seen = new Set(items.map((x) => x.id));
              const extra = gifItems.filter((x) => !seen.has(x.id) && scoreGiphyItem(x, query) > 0);
              if (extra.length) {
                items = items.concat(random ? randomOrder(extra) : extra);
                usedGifFallback = true;
              }
            } catch (err) {
              console.error("giphy gif top-up:", err?.message || err);
            }
          }
        } else {
          const gifItems = await giphySearch(query, false, searchLimit, start);
          const picked = chooseGiphyItems(query, stickerItems, gifItems);
          items = random ? randomOrder(picked.items) : picked.items;
          usedGifFallback = picked.fallback;
        }
      } else {
        items = await giphySearch(query, false, searchLimit, start);
        if (random) items = randomOrder(items);
      }
    } catch (err) {
      searchError = err;
      console.error("giphy search:", err?.message || err);
    }
    if (!items.length) {
      const where = from > 1 ? ` from #${from}` : "";
      const text = searchError && from > 1
        ? `Giphy's paged search isn't available right now — couldn't load results${where}. Try from 1.`
        : `No Giphy ${stickerMode ? "stickers" : "GIFs"} found${where} for *${query}* right now.`;
      return sock.sendMessage(chatID, { text }, { quoted: msg });
    }

    let pack = "";
    let author = "";
    let stickerId = "";
    if (stickerMode) {
      ({ pack, author } = parseStickerPackname(process.env.STICKER_PACKNAME));
      stickerId = await getStickerId();
    }

    let sent = 0;
    let failed = 0;
    let quotedOnce = false;
    // Download/convert a few at a time (ffmpeg sticker rebuilds are the slow
    // part) but SEND strictly in order, one by one — exact count, no gaps.
    const batchSize = stickerMode ? 3 : 2;
    for (let idx = 0; idx < items.length && sent < want; idx += batchSize) {
      const slice = items.slice(idx, idx + Math.min(batchSize, want - sent));
      const built = await Promise.all(
        slice.map(async (item) => {
          try {
            if (stickerMode) {
              let raw = null;
              try {
                raw = await fetchBuffer(giphyMediaUrl(item.id, "giphy.webp"));
              } catch (err) {
                console.error("giphy webp:", err?.message || err);
                raw = await fetchBuffer(giphyMediaUrl(item.id, "giphy.gif"));
              }
              if (!raw) throw new Error("no source");
              const sticker = await makeGiphySticker(raw, { pack, author, id: stickerId });
              if (!sticker || !looksLikeWebp(sticker)) throw new Error("sticker conversion failed");
              return { sticker };
            }
            const mp4 = await fetchBuffer(giphyMediaUrl(item.id, "giphy.mp4"));
            if (!looksLikeMp4(mp4)) throw new Error("not an mp4");
            return { video: mp4, gifPlayback: true, mimetype: "video/mp4" };
          } catch (err) {
            console.error("giphy build:", err?.message || err);
            return null;
          }
        }),
      );
      for (const payload of built) {
        if (!payload || sent >= want) {
          if (!payload) failed++;
          continue;
        }
        try {
          await sock.sendMessage(chatID, payload, quotedOnce ? undefined : { quoted: msg });
          quotedOnce = true;
          sent++;
        } catch (err) {
          console.error("giphy send:", err?.message || err);
          failed++;
        }
      }
      if (sent < want) await sleep(250);
    }

    const fromLabel = from > 1 ? ` from #${from}` : "";
    if (sent === 0) {
      return sock.sendMessage(
        chatID,
        {
          text: `Found ${items.length} Giphy ${stickerMode ? "stickers" : "GIFs"}${fromLabel} for *${query}* but couldn't ${
            stickerMode ? "build or send any stickers" : "send the GIFs"
          } this time.`,
        },
        { quoted: msg },
      );
    }
    if (sent < want) {
      const text =
        usedGifFallback
          ? `Giphy had no matching stickers${fromLabel} for *${query}* — made ${sent} from its GIF results instead.`
          : `Only ${sent} ${stickerMode ? "sticker" : "GIF"}${sent === 1 ? "" : "s"}${fromLabel} available for *${query}*.`;
      await sock.sendMessage(chatID, { text });
    }
  },
};
