# Disk cleanup (janitor)

The server was filling up mainly because of:
- **Nightly database backups:** 7 kept, each a full copy of the database with 30 days of chat text.
- **Downloaded message media:** for anti-delete, Mellow saves every image, video, sticker and voice note from every chat and keeps them a day.
- **PM2 logs:** only emptied at boot, and the Bad MAC spam grows them fast.
- **Failed downloads:** yt-dlp deletes the wrong filename when it times out, so partial files pile up in `/tmp`, and gallery-dl leaves its folder behind.
- **The database file never shrinks** after old rows are deleted.

`rf/services/janitor.js` now cleans exactly those spots:

| What | Rule |
|---|---|
| ffmpeg temp (`temp/`), gallery-dl leftovers (`tmp/download/`), yt-dlp + our partial files in `/tmp`, old launcher staging | deleted after 30 min (`JANITOR_TEMP_MINUTES`). Anything newer may still be in use, so it's left alone |
| message media cache (`tmp/media`, used by anti-delete) | older than 12 h (`JANITOR_MEDIA_HOURS`) or over 300 MB (`JANITOR_MEDIA_CAP_MB`), oldest first |
| view-once cache (`rf/data/viewonce`) | older than 48 h (`VV_CACHE_HOURS`) |
| database backups (`rf/data/backups`) | newest 3 kept (`BACKUP_KEEP`, was 7) |
| PM2 logs | emptied when over 20 MB (`JANITOR_LOG_MAX_MB`) |
| RED FLAG database | WAL checkpoint every run. Nightly at 03:xx WAT it VACUUMs when ≥20 MB is free inside the file (tested on real SQLite: 59 MB → 2.9 MB, rows intact) |

**Never touched:**
- the session, session backups (the session guard manages those), `config.env`
- Mellow's `data/` (message store, sudo, groups), your pins, `node_modules`
- anything in `/tmp` that isn't a recognised leftover

**When it runs:**
- every 30 min from the bot's scheduler (in the background)
- nightly with compaction
- at boot from the launcher, files only, if you upload the new `container-index.js` as `/home/container/index.js` (optional)

**Commands (owner only):**
- `.clean`: clean now, show what was freed and what's using the most space
- `.clean deep`: tighter limits (media 2 h, 1 backup, every log over 1 MB, compact the database)

**For even less disk use:**
- `TEXT_RETENTION_DAYS=14` in `config.env`: chat text NEXUS can see (default 30)
- `MSG_MAX_AGE`: how long Mellow's message store keeps messages, in ms (default 1 day)

Tests: `tests/janitor.test.mjs` builds a fake server tree and checks what's deleted and what's kept. 131/131 overall.
