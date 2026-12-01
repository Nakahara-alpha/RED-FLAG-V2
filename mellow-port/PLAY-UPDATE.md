# .play details visible to everyone

**Problem:** stock Mellow `.play` sent the "Downloading: title | artist" message
with an `externalAdReply` (ad-style link card). WhatsApp hides that format from
personal/bot accounts on recipients' phones, so only the sender saw it and
everyone else got just the audio.

**Fix:** `plugins/rf-play.js` overrides `.play`:
1. A normal photo message: cover art + caption (title, artist, duration, views,
   upload age, YouTube link). No ad card, so every phone shows it.
2. The song audio, ID3-tagged with title/artist/cover as before.

The download still uses Mellow's own `lib/yt.js` (yt-dlp + cookies.txt), the same
as stock. If the cover can't be fetched, the details go out as plain text. Both
messages quote your `.play`. Replying to a message with `.play` searches its text.
Aliases: `.song`, `.music`.

Mellow's stock `.repo` uses the same ad card, so its details are hidden from
others too. It's not changed here.

Install: extract `nexus-powerpack.zip` into `/home/container/mellow-md/`, restart.
Tests: 58/58 (4 new). Not live-tested.
