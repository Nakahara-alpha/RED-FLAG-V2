// Shared YouTube "details card" for .play and .ytv. Sent as a normal photo
// with a caption: WhatsApp hides externalAdReply ad cards from recipients, so
// this is the only form everyone sees.
export const BOT_NAME = () => process.env.BOT_NAME || "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";

export const fmtViews = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
};

/** Caption for a yt-search video. `what` = "audio" | "video". */
export function songCaption(video, what = "audio") {
  const lines = [`🎵 *${video.title}*`];
  if (video.author?.name) lines.push(`👤 ${video.author.name}`);
  const meta = [video.timestamp && `⏱️ ${video.timestamp}`, video.views && `👁️ ${fmtViews(video.views)} views`, video.ago && `📅 ${video.ago}`].filter(Boolean);
  if (meta.length) lines.push(meta.join(" · "));
  if (video.url) lines.push(`🔗 ${video.url}`);
  lines.push("", `⬇️ Sending the ${what}…`, `*© ${BOT_NAME()}*`);
  return lines.join("\n");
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
