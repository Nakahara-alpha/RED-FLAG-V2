// YouTube search for .play, .ytv and NEXUS — with a backup path and readable errors.
//
// In late 2026 YouTube started answering with ~18 KB of response headers (a new
// 13 KB "connection-allowlist-report-only" header). Node rejects more than
// 16 KB by default, so every yt-search call died with "Parse Error: Header
// overflow" (and pasted its whole request into the chat). Fixes:
//   1. raiseHeaderLimit(): outgoing http/https requests in this process allow
//      up to 256 KB of headers unless the caller set its own limit.
//   2. searchYouTube(): yt-search first (what Mellow uses), then yt-dlp's own
//      search ("ytsearch8:…" — Mellow already ships the binary) if that fails.
//   3. shortError(): one readable line instead of a JSON dump.
import http from "http";
import https from "https";
import fs from "fs";
import path from "path";
import { spawn } from "child_process";

export const MAX_HEADER_BYTES = 256 * 1024;

function withHeaderLimit(args, limit) {
  const [a, b] = args;
  if (typeof a === "string" || a instanceof URL) {
    if (b && typeof b === "object" && typeof b !== "function") {
      if (b.maxHeaderSize === undefined) args[1] = { ...b, maxHeaderSize: limit };
    } else {
      args.splice(1, 0, { maxHeaderSize: limit });
    }
  } else if (a && typeof a === "object" && a.maxHeaderSize === undefined) {
    const plain = Object.getPrototypeOf(a) === Object.prototype || Object.getPrototypeOf(a) === null;
    if (plain) a.maxHeaderSize = limit; else args[0] = { ...a, maxHeaderSize: limit };
  }
  return args;
}

/** Let outgoing requests accept big response headers (idempotent). */
export function raiseHeaderLimit(limit = MAX_HEADER_BYTES) {
  for (const mod of [http, https]) {
    if (mod.request.__rfHeaderLimit) continue;
    const original = mod.request;
    const request = function request(...args) { return original.apply(this, withHeaderLimit(args, limit)); };
    request.__rfHeaderLimit = true;
    mod.request = request;
    // http(s).get calls the module-internal request, so route it through ours.
    mod.get = function get(...args) { const req = mod.request(...args); req.end(); return req; };
  }
}

/** One readable line from any error (yt-search/dasu append a JSON dump of the request). */
export function shortError(e) {
  let text = String(e?.message || e || "unknown error").split("\n")[0].trim();
  if (/header overflow/i.test(text)) return "YouTube's reply was too large to read";
  if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|socket hang up/i.test(text)) return "couldn't reach YouTube right now";
  text = text.replace(/\s*\{[\s\S]*$/, "").trim();
  return text.length > 160 ? `${text.slice(0, 157)}…` : text || "unknown error";
}

const fmtTime = (s) => {
  const n = Math.max(0, Math.round(Number(s) || 0));
  const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), sec = n % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/** A yt-dlp flat search entry in yt-search's shape (what pickVideo/songCaption read). */
export function fromYtDlpEntry(e) {
  const id = e?.id;
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const seconds = Number(e.duration) || 0;
  const image = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  return {
    type: "video", videoId: id, url: `https://www.youtube.com/watch?v=${id}`,
    title: String(e.title || "").trim(), description: e.description || "",
    seconds, timestamp: seconds ? fmtTime(seconds) : "", duration: { seconds, timestamp: seconds ? fmtTime(seconds) : "" },
    views: Number(e.view_count) || 0, ago: "",
    author: { name: e.channel || e.uploader || "", url: e.channel_url || e.uploader_url || "" },
    image, thumbnail: image,
  };
}

function ytDlpPath(root = process.cwd()) {
  const name = process.platform === "win32" ? "yt-dlp.exe" : process.platform === "darwin" ? "yt-dlp_macos"
    : process.arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
  return path.join(root, "bin", name);
}

/** yt-dlp's own YouTube search (no page scraping on our side). */
export function ytDlpSearch(query, count = 8, { bin = ytDlpPath(), spawnFn = spawn, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(bin)) return reject(new Error("yt-dlp isn't installed"));
    const proc = spawnFn(bin, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--quiet", `ytsearch${count}:${query}`], { shell: false });
    let out = "", err = "";
    const timer = setTimeout(() => { try { proc.kill(); } catch {} reject(new Error("yt-dlp search timed out")); }, timeoutMs);
    proc.stdout.on("data", (d) => { out += d; });
    proc.stderr.on("data", (d) => { err += d; });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`yt-dlp search failed: ${String(err).trim().split("\n").pop() || `exit ${code}`}`));
      try {
        const data = JSON.parse(out);
        resolve({ videos: (data.entries || []).map(fromYtDlpEntry).filter(Boolean) });
      } catch (e) { reject(new Error(`yt-dlp search gave unreadable output: ${e.message}`)); }
    });
  });
}

/**
 * yt-search-compatible search with a backup. `q` is a query string, or
 * { videoId } for one video's details (yt-search only).
 */
export async function searchYouTube(q, deps = {}) {
  raiseHeaderLimit();
  const yts = deps.yts || (async (x) => (await import("yt-search")).default(x));
  if (q && typeof q === "object") return yts(q);
  let first = null;
  try {
    const r = await yts(q);
    if (r?.videos?.length) return r;
    first = new Error("no results");
  } catch (e) { first = e; }
  try {
    const r = await (deps.ytDlpSearch || ytDlpSearch)(q, 8);
    console.error(`[RF] YouTube search via yt-search failed (${shortError(first)}); yt-dlp found ${r.videos.length}`);
    return r;
  } catch (e) {
    throw new Error(`YouTube search failed: ${shortError(first)}; backup: ${shortError(e)}`);
  }
}
