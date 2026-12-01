// Shared YouTube "details card" for .play and .ytv. Sent as a normal photo
// with a caption: WhatsApp hides externalAdReply ad cards from recipients, so
// this is the only form everyone sees.
export const BOT_NAME = () => process.env.BOT_NAME || "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";

// Tags that describe the upload, not the song. Bracketed groups containing
// these are dropped; "(Live)", "(feat. X)", "(Remix)" etc. are kept.
const JUNK = /\b(official|music\s*video|lyric(?:s)?(?:\s*video)?|visuali[sz]er|audio|video\s*clip|m\/?v|hd|hq|4k|1080p|720p)\b/i;

/** Split a YouTube upload into a clean song title and the real artist. */
export function parseSong(video = {}) {
  let title = String(video.title || "").replace(/\s+/g, " ").trim();
  // Drop "| channel stuff" tails and bracketed upload tags.
  title = title.replace(/\s*[|｜].*$/, "");
  title = title.replace(/\s*[([【]([^)\]】]*)[)\]】]/g, (m, inner) => (JUNK.test(inner) ? "" : m)).trim();
  let artist = "";
  const dash = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) { artist = dash[1].trim(); title = dash[2].trim(); }
  if (!artist) {
    artist = String(video.author?.name || "").replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/, "").replace(/\s+official$/i, "").trim();
  }
  title = title.replace(/^["“'‘]|["”'’]$/g, "").trim() || String(video.title || "Untitled");
  return { title, artist };
}

/**
 * The card shown before a download. `what` = "audio" | "video".
 *
 *   🎧 *Your audio is on the way…*
 *
 *   ┏ *Ignite and Rising Hope (Live)*
 *   ┣ 🎤 LiSA x EIR AOI
 *   ┗ ⏱️ 5:48
 *
 *   🚩 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2
 */
export function songCaption(video, what = "audio") {
  const { title, artist } = parseSong(video);
  const head = what === "video" ? "🎬 *Your video is on the way…*" : "🎧 *Your audio is on the way…*";
  const rows = [`*${title}*`, artist && `🎤 ${artist}`, video.timestamp && `⏱️ ${video.timestamp}`].filter(Boolean);
  const box = rows.map((r, i) => `${i === 0 ? "┏" : i === rows.length - 1 ? "┗" : "┣"} ${r}`);
  if (rows.length === 1) box[0] = `▸ ${rows[0]}`;
  return [head, "", ...box, "", `🚩 ${BOT_NAME()}`].join("\n");
}

/** Short caption for the delivered video itself. */
export function mediaCaption(video) {
  const { title, artist } = parseSong(video);
  return artist ? `*${title}* · ${artist}` : `*${title}*`;
}

/** First search result that is a real video no longer than `maxSeconds`. */
export function pickVideo(results, maxSeconds = 600) {
  return (results?.videos || []).find((v) => v?.url && Number(v.seconds) > 0 && v.seconds <= maxSeconds) || null;
}

const YT_ID = /(?:youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i;
/** The 11-char video id if `text` contains a YouTube link, else null. */
export function youtubeId(text) {
  return String(text || "").match(YT_ID)?.[1] || null;
}
