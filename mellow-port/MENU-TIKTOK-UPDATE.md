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
`.tiktok` (our override) used only TikWM, then ruhend. It now tries, in order:
1. TikWM: images first for photo slideshows (their `play` link is the music),
   and site-relative media paths are fixed.
2. **yt-dlp through Mellow's `lib/yt.js`**, the same downloader `.ytv` uses on this host.
3. Mellow's gallery-dl (videos and photo posts).
4. ruhend-scraper.

Scheme-less links (`vm.tiktok.com/…`) are accepted. If every downloader fails,
the console logs one line with each reason:
`[RF] tiktok failed for <url> — tikwm: … | yt-dlp: … | gallery-dl: … | ruhend: …`
Send that line if it still fails.

## Install
Extract `nexus-powerpack.zip` into `/home/container/mellow-md/` (keep config.env,
session/, databases) and restart.

## Verification
48/48 tests (`node --experimental-vm-modules --test mellow-port/tests/*.test.mjs`).
Not live-tested. TikWM can't be reached from the build sandbox, so the actual
cause of the live failure is unconfirmed. The fallback chain covers it.
