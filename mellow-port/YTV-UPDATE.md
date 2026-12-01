# .ytv by name ("video of a song")

`plugins/rf-ytv.js` overrides Mellow's stock `.ytv`, which only took links.

- `.ytv あぶく` / `.video burna boy last last` searches YouTube (first result up to
  20 min), sends a details card (cover photo + caption, visible to everyone), then
  the video.
- `.ytv <link>` still works with any YouTube link shape (watch, youtu.be, shorts,
  live, m.youtube, extra params). The card is sent when the details can be looked up.
- Replying to a message with `.ytv` uses its link or text.
- Download and re-encode use Mellow's own `lib/yt.js` (yt-dlp + cookies.txt) and
  `lib/ffmpeg.js` `toVideo`, same as stock. Videos over 64 MB go as an MP4 document.
- NEXUS: "get me the video for あぶく" → `ytv あぶく`. A video ask never falls back to
  `play` (audio). Shown in the menu under DOWNLOADS. Aliases: `.video`, `.ytvideo`.
- `.play` and `.ytv` share the card code in `rf/lib/media-card.js`.

Tests 63/63. The sandbox can't reach YouTube, so search was not live-tested. `.play`
already uses the same search on the server.
