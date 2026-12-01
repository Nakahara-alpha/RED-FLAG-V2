// Shared YouTube "details card" for .play and .ytv. Sent as a normal photo
// with a caption: WhatsApp hides externalAdReply ad cards from recipients, so
// this is the only form everyone sees.
export const BOT_NAME = () => process.env.BOT_NAME || "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";

// Tags that describe the upload, not the song. Bracketed groups containing
// these are dropped; "(Live)", "(feat. X)", "(Remix)" etc. are kept.
const JUNK = /\b(official|music\s*video|lyric(?:s)?(?:\s*video)?|visuali[sz]er|audio|video\s*clip|m\/?v|hd|hq|4k|1080p|720p)\b/i;

/**
 * Clean title + an honest credit line.
 *   🎤 artist  — only when we're confident: "Artist - Title" on a music upload,
 *               or an official artist channel (VEVO, "- Topic", "… Official")
 *   📺 channel — otherwise: it's just who uploaded it
 * music: true for .play (audio); for .ytv a title is only split into
 * artist/title when the upload itself looks like music (official/lyric/audio
 * tags or an artist channel), so "Naruto vs Sasuke - Final Battle" stays whole.
 */
export function parseSong(video = {}, { music = true } = {}) {
  const rawTitle = String(video.title || "").replace(/\s+/g, " ").trim();
  const rawChannel = String(video.author?.name || "").trim();
  const artistChannel = /\s*-\s*Topic$/i.test(rawChannel) || /VEVO$/.test(rawChannel) || /\s+official$/i.test(rawChannel);
  const channel = rawChannel.replace(/\s*-\s*Topic$/i, "").replace(/VEVO$/, "").replace(/\s+official$/i, "").trim();
  let musicTags = false;
  let title = rawTitle.replace(/\s*[|｜].*$/, "");
  title = title.replace(/\s*[([【]([^)\]】]*)[)\]】]/g, (m, inner) => (JUNK.test(inner) ? ((musicTags = true), "") : m)).trim();
  let artist = "";
  const dash = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash && (music || musicTags || artistChannel)) { artist = dash[1].trim(); title = dash[2].trim(); }
  if (!artist && artistChannel) artist = channel;
  title = title.replace(/^["“'‘]|["”'’]$/g, "").trim() || rawTitle || "Untitled";
  const credit = artist ? { icon: "🎤", name: artist } : channel ? { icon: "📺", name: channel } : null;
  return { title, artist, channel, credit };
}

/**
 * The card shown before a download. `what` = "audio" | "video".
 *
 *   🎧 *Downloading…*
 *
 *   ┏ *Ignite and Rising Hope (Live)*
 *   ┣ 🎤 LiSA x EIR AOI      (📺 <channel> when it isn't clearly the artist)
 *   ┗ ⏱️ 5:48
 *
 *   *© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*
 */
export function songCaption(video, what = "audio") {
  const { title, credit } = parseSong(video, { music: what !== "video" });
  const head = what === "video" ? "🎬 *Downloading…*" : "🎧 *Downloading…*";
  const rows = [`*${title}*`, credit && `${credit.icon} ${credit.name}`, video.timestamp && `⏱️ ${video.timestamp}`].filter(Boolean);
  const box = rows.map((r, i) => `${i === 0 ? "┏" : i === rows.length - 1 ? "┗" : "┣"} ${r}`);
  if (rows.length === 1) box[0] = `▸ ${rows[0]}`;
  return [head, "", ...box, "", `*© ${BOT_NAME()}*`].join("\n");
}

/** Short caption for the delivered video itself. */
export function mediaCaption(video) {
  const { title, credit } = parseSong(video, { music: false });
  return credit ? `*${title}* · ${credit.name}` : `*${title}*`;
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
