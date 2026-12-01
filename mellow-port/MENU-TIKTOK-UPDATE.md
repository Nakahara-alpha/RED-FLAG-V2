# Menu / NEXUS command visibility + TikTok fix

## Why .ytv (and other Mellow commands) were invisible
- `.menu` and NEXUS's `get_commands` tool only read the hand-written list in
  `rf/commands/menu.js`. Mellow's own plugins (ytv, yta, fb, insta, twitter,
  tiktok2, kick, promote, …) were never in it.
- NEXUS's live command list (`commandArsenal()` in `rf/services/nexus.js`) was
  written but never called, so its prompt always fell back to that same list.

## What changed
- The menu now ends with **📦 MORE COMMANDS**: every registered command that the
  curated sections don't cover, grouped by its plugin category. New plugins show
  up automatically (refreshed every 5 minutes). `HIDDEN_FROM_MENU` still applies.
- `.help <command>` works for those commands too (description + usage).
- NEXUS: the live command list is now built ~9s after boot and refreshed every
  5 minutes; curated descriptions win for RED FLAG commands. `get_commands` also
  searches the live registry, so "what's the command for YouTube video" finds `.ytv`.
- The registry is read from the command Map directly. Mellow's `getCommands()`
  needs Node 22+, so it isn't used.

## TikTok
Our `.tiktok` override (October) replaced Mellow's stock `.tiktok`, so the server
never ran Mellow's later fixes: gallery-dl for `.tiktok` (4 Nov) and the yt-dlp
based `.tiktok2` (14 Nov). The override now uses the same tools, in Mellow's order:
1. gallery-dl via Mellow's `lib/gallery-dl.js` (videos and photo posts).
2. yt-dlp via Mellow's `lib/yt.js`, the same thing `.tiktok2` and `.ytv` use.
3. TikWM (2 tries, 15s each; images first for slideshows, relative paths fixed).
4. ruhend-scraper.

If gallery-dl isn't installed on the server (older Mellow), step 1 fails instantly
and yt-dlp takes over. Scheme-less links (`vm.tiktok.com/…`) are accepted. Stock
`.tiktok2` still works and shows up in the menu. If every downloader fails, the
console logs one line with each reason:
`[RF] tiktok failed for <url> — gallery-dl: … | yt-dlp: … | tikwm: … | ruhend: …`

## Install
Extract `nexus-powerpack.zip` into `/home/container/mellow-md/` (keep config.env,
session/, databases) and restart.

## Verification
48/48 tests (`node --experimental-vm-modules --test mellow-port/tests/*.test.mjs`).
Not live-tested. TikWM can't be reached from the build sandbox, so the actual
cause of the live failure is unconfirmed. The fallback chain covers it.

## TikTok search
- `.tiktok <words>`: searches TikTok and sends the top match. It shows the same
  card as `.play`/`.ytv` (cover, caption, @user, length) and then the video. If the
  top result won't download, it tries the next two.
- `.tiktok search <words>`: lists up to 8 results. Then `.tiktok 2` downloads #2
  (remembered per chat for 10 minutes).
- Links work exactly as before and are never searched.
- Search source: TikWM's feed search (`/api/feed/search`, keywords + count; free
  tier ~1 request/s, queued). If TikWM fails or is blocked, it falls back to Bing's
  index of `tiktok.com/@user/video/…` links. The found video is sent from TikWM's
  direct file when available, otherwise via the normal gallery-dl → yt-dlp →
  TikWM → ruhend chain.
- NEXUS: "send me a tiktok of …" → `tiktok <words>`.
- If nothing is found, the console logs `[RF] tiktok search "<q>" found nothing — tikwm: … | bing: …`.
- Not live-tested: TikWM and Bing can't be reached from the build sandbox.
