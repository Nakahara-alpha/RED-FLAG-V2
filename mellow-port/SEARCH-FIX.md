# YouTube and TikTok search fixed

## What broke
- **YouTube (.ytv, .play, NEXUS):** "Parse Error: Header overflow".
  - YouTube recently added a 13 KB header (`connection-allowlist-report-only`) to every page, so its replies now carry about 18 KB of headers. Node only accepts 16 KB by default, so yt-search (what Mellow searches with) failed on every search. It also pasted its whole request into the chat.
  - Reproduced here with the same yt-search version and Node 22.
- **TikTok search:** "No TikToks found".
  - TikWM's *search* now sits behind a Cloudflare check for server IPs ("Just a moment…", HTTP 403). TikWM's *download* API still works.
  - The Bing fallback now ignores `site:tiktok.com` for servers, so it found nothing either.

## What changed
- **YouTube:**
  - The bot accepts bigger headers (`rf/lib/yt-find.js`). With that, yt-search works again (tested live).
  - If yt-search ever fails anyway, the bot searches with yt-dlp itself (Mellow already ships it), which gives the same card and download.
- **Errors:** one readable line, never a dump.
- **TikTok search, in order:**
  1. TikWM. It fails fast on servers.
  2. DuckDuckGo. Plain results page; returned real TikTok videos for "bungo stray dogs edit" here.
  3. Bing, now with its encoded links decoded.
- **If TikTok's search won't answer the server at all,** `.tiktok <words>` says so and sends the closest YouTube video instead. Edits are nearly always there too.
- NEXUS is told not to chain `.ytv` after `.tiktok` for the same ask.

DuckDuckGo can still refuse a server now and then (its own bot check). The bot doesn't try to get around that; it moves on to the next source.

Install: extract `nexus-powerpack.zip` into `/home/container/mellow-md/` and restart.
