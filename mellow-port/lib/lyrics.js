// Lyrics fetcher — NO API key required. LRCLIB first (free, wide coverage, plain
// text), then lyrics.ovh as backup. Both timeboxed so a stalled endpoint can't
// hang the command. Returns { text, title, artist, source } or null.
const UA = { 'User-Agent': 'red-flag-bot/2.0' };

function clean(s) {
  return String(s || "")
    .replace(/\((feat|ft|with)\.?[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// LRCLIB synced lyrics carry "[mm:ss.xx] " per line — strip them for plain text.
function stripTimestamps(s) {
  return String(s || "")
    .replace(/^\[\d+:\d+(?:[.:]\d+)?\]\s?/gm, "")
    .replace(/\r/g, "")
    .trim();
}

export async function getLyrics(artist, title, query = "") {
  const a = clean(artist);
  const t = clean(title);
  const q = clean(query);

  // 1) LRCLIB — try "title artist" first, then the raw query as typed.
  for (const term of [`${t} ${a}`.trim(), q].filter(Boolean)) {
    try {
      const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(term)}`, {
        headers: UA,
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) continue;
      const list = await res.json();
      const hit = Array.isArray(list) ? list.find(x => x && (x.plainLyrics || x.syncedLyrics)) : null;
      if (hit) {
        const text = (hit.plainLyrics || stripTimestamps(hit.syncedLyrics)).trim();
        if (text) {
          // LRCLIB sometimes prefixes the artist in trackName ("The Weeknd - Blinding
          // Lights") — strip it so the header isn't "X - Y by X".
          const hitArtist = String(hit.artistName || artist || "").trim();
          let tname = String(hit.trackName || title || "").trim();
          if (hitArtist && tname.toLowerCase().startsWith(`${hitArtist} - `.toLowerCase())) {
            tname = tname.slice(hitArtist.length + 3).trim();
          }
          return { text, title: tname || title, artist: hit.artistName || artist, source: "LRCLIB" };
        }
      }
    } catch { /* try the next term / fallback */ }
  }

  // 2) lyrics.ovh backup — needs both parts, properly URL-encoded (the old code
  // left the song title unencoded, which broke half the lookups).
  if (a && t) {
    try {
      const res = await fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(a)}/${encodeURIComponent(t)}`, {
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const j = await res.json();
        const text = String(j?.lyrics || "").replace(/\r/g, "").trim();
        if (text) return { text, title, artist, source: "lyrics.ovh" };
      }
    } catch { /* nothing left to try */ }
  }

  return null;
}
