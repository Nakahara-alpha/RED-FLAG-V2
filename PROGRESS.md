# RED FLAG V2 → Mellow-MD plugin migration — PROGRESS / HANDOFF

> Hand this file to a fresh chat. It is self-contained: it explains the goal, why
> we pivoted, exactly what to port, where every piece of logic lives, and the
> hard-won gotchas so nothing gets re-learned the painful way.

---

## 0. THE DECISION (read first)

**Plan:** Stop running the custom `RED FLAG V2` bot as the host. Instead, deploy the
**official Mellow-MD** bot and **re-implement RED FLAG V2's custom features as
Mellow-MD plugins**. All the valuable logic (NEXUS AI brain, anime tracking, news,
scheduler, group tools, etc.) already exists in this repo and is being ported, not
rewritten from scratch.

**Why we pivoted (important — it is NOT because the bot is broken):**
- RED FLAG V2 runs fine. Recipients receive everything the bot sends.
- The *only* problem: it runs as a **linked device on the owner's own WhatsApp
  number**, so the **owner's own phone** can't decrypt the bot's own replies →
  shows "Waiting for this message" on the owner's screen only. Everyone else is
  unaffected. This is a known WhatsApp multi-device self-sync quirk, not a code bug.
- The robust fix is a dedicated number — owner can't do that. So: switch to
  Mellow-MD (a mature, maintained base with its own session handling) and carry our
  features over as plugins.

**Owner:** number `2348135802885`, name "RED FLAG". Nigerian English / pidgin.

---

## 1. REPO + DEPLOY STATE

- GitHub: `github.com/Nakahara-alpha/RED-FLAG-V2`, branch `main`, HEAD `0cad71e` (all
  work pushed, tree clean).
- Mellow-MD source to study: `github.com/DemmyJay-99/Mellow-MD` (default branch
  `master`). Its `lib/session.js` loads creds from a GitHub gist.
- Host: **OptikLink** (Pterodactyl-style panel). `BOT_JS_FILE=setup.js` boots it;
  `setup.js` self-clones + force-syncs `origin/main` then launches `index.js`.
  `/home/container` persists; `config.env`, `session/`, `db/` are gitignored.
- Login that WORKS today: `SESSION_ID=<redacted — kept in config.env only, never in this public repo>` (a bare
  GitHub gist id, Mellow-style, under the `DemmyJay-99` generator account) OR
  pairing code via `PAIRING_NUMBER`. Both work.

---

## 2. MIGRATION STEPS (suggested order for the new chat)

1. **Deploy stock Mellow-MD first** and get it online with the owner's session, so
   there's a working base.
2. **Learn Mellow-MD's plugin API** — read its repo: how it registers commands
   (likely a `plugins/` or `commands/` folder, a command/handler convention, and an
   events hook). Match RED FLAG's features to that shape. **Do this before porting.**
3. **Port features in priority order** (section 3). Most logic is provider-agnostic
   JS and lifts over with light glue (swap RED FLAG's `reply(sock,msg,…)` / `sock`
   calls for Mellow's equivalents, and RED FLAG's `db/queries.js` for Mellow's store
   or a bundled sqlite).
4. **Map config/env** (section 5) and **DB tables** (section 6).
5. Keep NEXUS's provider layer (`services/ai-client.js`) almost as-is — it's the
   most finished, most valuable, most gotcha-laden piece.

---

## 3. WHAT TO PORT — feature inventory (priority order)

### ⭐ NEXUS — the AI brain (highest value, port first)
Conversational assistant the owner talks to in natural language; it calls the
bot's own functions via LLM tool-calling, keeps rolling history + durable memory.
- `services/nexus.js` — tool registry (~25 tools), persona, agent loops
  (Gemini-native function-calling first, AgentRouter OpenAI-style fallback),
  system-prompt builder, history/memory injection (bounded).
- `services/ai-client.js` — provider layer (**keep as-is**): Gemini multi-key with
  `thinkingLevel:low`, 429→rotate / 5xx→retry, AgentRouter, Groq Whisper. Carries
  the Gemini-3 fixes (section 4).
- `commands/nexus.js` — `.nexus`/`.nx`, memory/reset subcommands, the natural
  `nexus <message>` wake-word (no prefix), reply-context (reply + "nexus translate"
  feeds the quoted text), @mention passthrough, recent-chat-context injection, and
  rendering `@number` into real WhatsApp mentions on the way out.
- DB tables: `nexus_history`, `nexus_memory`.
- Persona: butler — loyal, deadpan, dry, a bit sharp with the owner. Lives in
  `defaultPersona()` + `ANTI_SLOP` in `services/nexus.js`. Override via `NEXUS_PERSONA`.
- NEXUS tool surface (so the porter knows scope): add reminder/deadline/class/note/
  idea/todo/expense/birthday/read-later/anime-follow/recurring/habit; remember_fact;
  reads: deadlines/todos/today-classes/reminders/expenses/memory; internet:
  get_news/read_url/web_lookup(wiki); get_airing_anime; group admin: group_members/
  group_tag_all/group_kick/group_promote/group_demote/group_setting/group_update_info;
  get_group_activity; get_my_activity; get_commands; backfill_messages.
  Group tools are owner-only + require the bot be a group admin; they thread a
  `ctx = { sock, chatId, isGroup, mentions }` into each tool's `run(args, ctx)`.

### ⭐ Anime (AniList) 
- `services/anime.js` — AniList GraphQL: `searchAnime`, `animeById`, `airingBetween`.
- `commands/daily.js` — `.airing` (+`.airing all`), `.anime`, `.track add/remove`
  (follows a title and DMs the owner on every new episode).
- Episode-alert + "airing today" digest logic in `services/scheduler.js`.
- DB table: `tracked_anime` (+ migration cols `mal_id/broadcast/next_air_at`).

### ⭐ News
- `commands/news.js` — `.news`/`.headlines`, `fetchHeadlines()` (Google News RSS, no
  key). Reused by NEXUS's `get_news` tool.

### Scheduler (powers a lot)
- `services/scheduler.js` — 20s tick: due reminders, deadline auto-reminders
  (24h/2h), habits, recurring reminders, pomodoro, birthdays, anime episode DMs,
  monitors, daily digest (weather + news + classes + due + airing anime), DB backup.
  Re-entrancy guard, lost-reminder gating, missed/rolled handling already fixed.

### Productivity / Uni / Capture
- `commands/productivity.js` (todo, pomo, every/recurring, remind, remindme,
  schedule, busy), `commands/uni.js` (tt/timetable, today, next, due, gpa, exam,
  countdown, pq), `commands/stash.js` + `commands/pins.js` (idea/ideas, later/
  readlist, note/notes, pin/pins/findpin), `commands/trackers.js`.
- DB: reminders, timetable, deadlines, notes, ideas, todos, expenses, exams,
  gpa_history, recurring, habits, pins, readlater, pomodoro, monitors, birthdays.

### Group admin + protection + access
- `commands/group-admin.js` (tagall, tag/hidetag, tagnotadmin, warn/warns/
  resetwarn, welcome, goodbye, stats, poll), `commands/protection.js`
  (antidelete, antilink, antiword, vv/pvv, panic), `commands/access.js`
  (public, block/unblock).
- Passive handlers: `handlers/anti-delete.js`, `antiword.js`, `antilink.js`,
  `keyword-alert.js`, `welcome.js`, `edit-tracker.js`, busy auto-reply.
- DB: warns, welcome, msg_stats (group activity, has `first_ts`), msg_cache.

### Media / stickers / downloaders / utility
- `commands/stickers.js`, `commands/downloaders.js` (+`services/downloader.js`,
  YT cookie support), `commands/media-fun.js`, `commands/utility.js`
  (tr/translate, draft, wiki, etc.), `commands/vv.js`.
- `services/ocr.js`, `services/transcriber.js` (Groq Whisper voice notes).

### IoT + misc
- `commands/iot.js` (ping, backup, `.update`, `.relay`, sysinfo, MQTT/ESP32),
  `services/mqtt-bridge.js`.

### History backfill (OPT-IN, currently off)
- `services/history.js` + `commands/backfill.js`. `HISTORY_SYNC=1` to enable.
  Pulls pre-launch messages into `msg_cache`. **DMs only** (WhatsApp refuses group
  history). Left OFF by default because enabling it was the prime suspect for a
  send-decay scare (later ruled out — see section 4). Low priority to port.


---

## 4. HARD-WON GOTCHAS (do not re-learn these)

**Gemini (the AI, in `services/ai-client.js`) — all verified live:**
- Model is `gemini-3.8-flash` (env `GEMINI_MODEL`). `gemini-2.0-flash` was retired by
  Google — a 404 will tell you the new id.
- Gemini 3 **thinks by default and is slow** (20-40s → request timeouts). Fix:
  send `generationConfig.thinkingConfig.thinkingLevel = "low"` (env `GEMINI_THINKING`,
  default low). `thinkingBudget` is IGNORED on Gemini 3 — must use `thinkingLevel`.
  Code auto-retries without the field if a model rejects it.
- Gemini 3 **dropped the `function` role** for tool results — send tool/function
  responses back with role **`user`**, not `function` (else HTTP 400).
- Multi-key: `GEMINI_API_KEY` + `GEMINI_API_KEYS` (comma-separated), round-robin;
  on 429 rotate to the next key, on 5xx retry briefly.
- `GROQ_API_KEY` is used ONLY for Whisper voice-note transcription now.

**AgentRouter:** the current key is **DEAD (HTTP 401 "unauthorized client")**. NEXUS
is Gemini-first so it doesn't matter, but to use AgentRouter as a real fallback you
need a fresh key from agentrouter.org, or just drop it from the chain.

**Baileys (`@innovatorssoft/baileys` 7.4.3, Node 20):**
- The fork's `chats.js` calls `groupFetchAllParticipating()` which is undefined there
  → throws on an inbound frame → drops messages. Patched at boot by `setup.js`
  `patchBaileys()` (regex-guards the call). Mellow-MD may use a different Baileys —
  check whether this bug exists there.
- **Only ONE instance may ever run on a session.** Two writers on one `session/`
  dir advance Signal ratchets independently → permanent "Waiting for this message"
  for ALL recipients. (Different from the owner-only self-view issue below.)
- `index.js` has epoch-guarded listeners + single-flight reconnect to prevent a
  dying socket from corrupting the new one.

**The self-view issue (the reason for this whole migration):** bot on the owner's
OWN number → owner's phone can't decrypt the bot's own sends (shows "Waiting for
this message") while real recipients CAN read them. Own-number multi-device
quirk; no reliable bot-side fix; dedicated number is the only robust cure.
History sync was briefly suspected and made opt-in, but it was NOT the cause.

**Login / session:** `SESSION_ID` = a bare GitHub gist id of `creds.json` under the
`DemmyJay-99` account (Mellow's generator). Importing creds-only works but the full
session is healthier from a fresh pair. One linked-device slot per session.

---

## 5. CONFIG / ENV to carry over (`config.env`)
`PREFIX` · `BOT_NAME` · `OWNER_NUMBER=2348135802885` · `OWNER_NAME` ·
`SESSION_ID` / `PAIRING_NUMBER` (login) · `TZ_OFFSET_MIN=60` (WAT) ·
`GEMINI_API_KEY` / `GEMINI_API_KEYS` / `GEMINI_MODEL=gemini-3.8-flash` /
`GEMINI_THINKING=low` · `AGENTROUTER_API_KEY` (+ `_MODEL`,`_BASE_URL`,`_VISION_MODEL`) ·
`GROQ_API_KEY` · `AI_TIMEOUT_MS=30000` · `NEXUS_TIMEOUT_MS=60000` · `NEXUS_PERSONA`
(blank = built-in butler) · `NEXUS_WAKE=nexus` · `STICKER_PACKNAME` · `WARN_LIMIT=3` ·
`DIGEST_TIME=06:30` · `WEATHER_CITY=Lagos` · `NEWS_EDITION=en-NG:en:NG` · `PQ_DIR` ·
`YT_COOKIE` · `MQTT_*` · `HISTORY_SYNC=0` · `TEXT_RETENTION_DAYS=30` ·
`MEDIA_RETENTION_MIN=15` · `MEDIA_CAP_MB=500` · `ALWAYS_ONLINE`.

## 6. DATABASE
`db/schema.sql` (better-sqlite3) + migrations array in `db/queries.js` (adds
`tracked_anime.mal_id/broadcast/next_air_at` and `msg_stats.first_ts`). Tables RED
FLAG uses: config, reminders, timetable, deadlines, notes, exams, gpa_history,
expenses, warns, welcome, habits, busy_replied, msg_stats, tracked_anime, cooldowns,
pins, todos, pomodoro, recurring, ideas, readlater, monitors, birthdays,
nexus_history, nexus_memory, msg_cache, scheduled, alerts, antiword,
antilink_whitelist, link_strikes. If Mellow has its own store, bundle a sqlite DB
for these or adapt `db/queries.js` (it's plain better-sqlite3, portable).

## 7. OPEN ITEMS
- Decide/learn Mellow-MD's plugin API before porting (step 2).
- Replace or drop the dead AgentRouter key.
- `RF_DEBUG` logging is still verbose (`[RF][dbg] …`); set `RF_DEBUG=0` to silence
  once stable (RED FLAG only — may not exist in Mellow).
- `.backfill` / history sync is opt-in and low priority.

## 8. FILE MAP (RED FLAG V2)
- `index.js` — boot, socket, reconnect/epoch, upsert dispatch, hello greeting.
- `setup.js` — OptikLink bootstrapper (self-clone, force-sync, Baileys patch, launch).
- `repair.js` — one-shot force-sync helper.
- `lib/` — `handler.js` (dispatch + NEXUS wake-word), `helpers.js` (reply, jids,
  groupMeta, getText, wat/time, fetch), `session.js` (SESSION_ID gist loader),
  `msgstore.js` (in-mem store for decrypt retries), `control.js`, `access.js`.
- `services/` — `nexus.js`, `ai-client.js`, `anime.js`, `scheduler.js`, `history.js`,
  `downloader.js`, `ocr.js`, `transcriber.js`, `mqtt-bridge.js`.
- `commands/` — menu, nexus, ai, daily, news, backfill, group-admin, protection,
  access, productivity, uni, stash, pins, trackers, stickers, downloaders,
  media-fun, utility, vv, chat-tools, iot.
- `handlers/` — anti-delete, antiword, antilink, keyword-alert, welcome, edit-tracker.
- `db/` — `schema.sql`, `queries.js`.
- Docs: `README.md`, `HOSTING.md`, `INSTALL.md`, `DECISIONS.md`, this `PROGRESS.md`.

## 9. HOW TO CONTINUE IN THE NEW CHAT
Open with: *"Read PROGRESS.md. We're deploying stock Mellow-MD and porting RED FLAG
V2's features (NEXUS first) as Mellow plugins. Start by fetching the Mellow-MD repo
and explaining its plugin API, then plan the NEXUS port."* Everything referenced
above is in this repo at `main` / `0cad71e`.

---

## 10. MELLOW-PORT STATUS (Oct 2026) — NEXUS POWERPACK + boot fix

Deployment = stock Mellow-MD + `mellow-port/` staging (see `mellow-port/README.md`).
Deploys are MANUAL uploads via the OptikLink panel — no GitHub pushes. The server's
live `rf/services/nexus.js` + `rf/commands/nexus.js` were copied back into
`mellow-port/` on Oct 17 (server = source of truth) and extended there.

**NEXUS powerpack (this update):**
- `run_command` — NEXUS dispatches ANY bot command through Mellow's `commandHandler`
  (`commandHandler.getCommand(name).command.execute(sock, msg, args, mellow)`),
  threaded with the REAL trigger msg + mellow so replied-media commands (sticker,
  toimg, play) work; synthetic msg/mellow stand-ins when fired from the scheduler.
  Blocks nexus/nx recursion. `plugins/rf-nexus.js` now forwards `mellow` (required);
  the wake-word patch already passed mellow.
- `schedule_action` / `scheduled_actions` / `cancel_scheduled_action` — new
  `nexus_tasks` table (schema.sql runs every boot, so old DBs get it too — no
  migration needed). `scheduler.js` `fireNexusTasks()` wakes NEXUS at fire time and
  posts its final text to the target chat (at-most-once: marked fired BEFORE the turn).
- `edit_env` — key-scoped config.env editor (timestamped backup, live process.env
  apply). Refuses `NEXUS_GODMODE` (owner flips that one by hand). Not godmode-gated.
- Persona: REGISTER BY SITUATION + THE SASS STAYS + FINAL CHECK updated (formal
  when needed, sass kept); ANTI_SLOP now mandates WhatsApp-only formatting and bans
  LaTeX/markdown maths. Tool-call rounds 4 → 6.
- `askNexus` ctx is now `{ sock, msg, mellow, chatId, isGroup, mentions }`.

**Boot-loop fix:** `mellow-port/container-index.js` (→ `/home/container/index.js`)
cleans yarn/npm caches + truncates PM2 logs and checks dependency MARKER files
instead of `yarn check --verify-tree` — stops the every-boot force reinstall that
filled the disk quota.

**Verified locally (staged copy + junctioned node_modules):** nexus_tasks CRUD;
import graph `scheduler → commands/nexus → services/nexus` loads clean (no cycles);
Mellow dispatch end-to-end through `plugins/rf-nexus.js` with mellow forwarded;
exact `../../lib/command.js` specifier resolves from `rf/services/`.

**Deploy artifact:** `mellow-port/nexus-powerpack.zip` (+ container-index.js inside).

**People-awareness fix (same deploy):** NEXUS no longer assumes every speaker is
the owner — the flaw was worst in GCs where sudo'd members trigger it:
- Speaker identity threaded through `handleNexus` → `askNexus` ctx (`speaker:
  { jid, name, role }`; role = owner | sudo | member via `isOwnerMsg` + Mellow's
  `isSudo`, lazily imported so a missing sudo module can't break it). Group context
  lines are sender-marked ("Owner (name)" / "Name (number)"), and the reply-context
  block says WHO is replying instead of "the owner is replying".
- `buildSystemPrompt` gained a speaker block: owner → usual dynamic; member →
  friendly, sharp NEXUS (no owner-style roasts/"bro"/faked shared history, no
  reciting the owner's private facts); scheduled fires state nobody is speaking.
- History + rolling summary now record who said what ("[Name (member)] …"), and the
  summarizer is told to attribute correctly — previously every user turn was
  relabelled "Owner:" in the summary, which compounded the confusion.
- `OWNER_ONLY_TOOLS` guard in `callTool`: members (even sudo) may chat, run bot
  commands, schedule actions and use group tools — but cannot touch owner private
  data (memory, expenses, todos, deadlines, reminders, notes…) or self-access
  (edit_env, code file/shell/restart). `nexus_tasks.created_by` (schema column +
  ALTER migration for live DBs) carries that limit into fired scheduled actions.
- Verified locally (staged copy + junctioned node_modules): old-DB simulation gets
  `created_by` via migration; created_by round-trips; fired/cancelled transitions;
  import graph loads clean; `../../lib/sudo.js` resolves from `rf/commands/`.

**Persona + loop hardening (next deploy round):** NEXUS must make PLAIN SENSE
first — new MAKE SENSE persona section (no pseudo-deep endings, no half-landed
jokes, no word-salad; the owner replying "fym" = a failed line) and FINAL CHECK
now includes the first-read sense test; sass must have a point (quips only when
they land; example pair added for the owner's "built you in a cave" style
banter). New LOYALTY section: on the owner's side, never badmouths him, never
piles on when others mock him, never used against him — the member brief says
the same. Godmode briefing now covers BOTH states (ON: full self-access brief;
OFF: tools present but switched off — say so, never overclaim). Agent loop made
robust: 8 rounds; tools withdrawn on the FINAL round so the model must answer
in text; lastText rescue from any round; one retry on an empty candidate;
mid-loop provider failure falls back to completed actions — kills the frequent
"🤔 I didn't get a response — try rephrasing". Server logs from the first deploy
show RF booting clean ([RF] hooks attached, summaries updating); the undici
`invalid throwOnError` error is Mellow-base-side (their save path), not RF — the
antidelete `jidDecode` one is fixed below.

**Mellow plugin repairs (same deploy):** `plugins/antidelete.js` — deleted messages
now actually forward: fixed a malformed self-jid build (`sock.user.id` without a
device suffix produced `num@s.whatsapp.net@s.whatsapp.net` → jidDecode crash in
relayMessage), an un-awaited async `isJid()` (a Promise is always truthy, so any
config string became the "jid"), plus bare-number support and a null-jid guard
with remoteJid fallback. `plugins/lyrics.js` + `lib/lyrics.js` — rewritten with no
Genius key (their scraper 403s from datacenters): Deezer → iTunes for
metadata/cover, LRCLIB → lyrics.ovh for lyrics (timestamps stripped, artist
prefix removed). The old `getLyrics` URL-encoded only the artist and returned the
raw error string as "lyrics". Verified locally: lyrics live-API test (LRCLIB hit
1238 chars, query-only path, miss → null).

**Round 3 — arsenal, one-message lyrics, antidelete end-to-end (owner deployed the
previous zip and flagged: NEXUS invented Hamilton lyrics from memory three times,
the lyrics command sent TWO messages, antidelete still dead).**
- `rf/services/nexus.js`: NEXUS's system prompt now carries its FULL live command
  arsenal every turn (`commandArsenal()` reads Mellow's command registry via
  `lib/command.js`; curated-catalogue + essentials fallback so the list never
  shows "(loading)" during boot warm-up), plus hard rules: lyrics requests ALWAYS
  go through `run_command "lyrics <song>"` (memory lyrics = confirmed repeated
  failure), no request-narration openers ("Bro really wants…"), no "*sigh* WTF"
  trailers, and "scan the arsenal + tool list before improvising". run_command's
  schema carries the same lyrics rule. Prompt runtime verified in the rig
  (arsenal line + command list + rules all present).
- `plugins/lyrics.js`: ONE message when possible — cover image with title + FULL
  lyrics as the caption (the earlier ~1024-char caption assumption was wrong for
  modern WhatsApp: verified Hamilton "Washington On Your Side" = 2423 chars fits;
  Blinding Lights 1271 and Free Mind 2947 also single-message). Two-message
  fallback only for enormous lyrics or a refused caption — content never lost.
- Antidelete made unkillable, three layers: (1) `lib/store.js` — media-download
  failures (the "fetch failed / ETIMEDOUT" log line) no longer abort
  `saveMessage`, so the message row is ALWAYS written; (2) `plugins/antidelete.js`
  — re-downloads missing media from the stored proto on the spot, falls back to
  text when bytes are gone, resolves "me" from OWNER_NUMBER first (`sock.user.id`
  can be a `@lid` on Baileys 7), enforces own-deletion policy (own deletions
  forward only to "me", never re-posted into the chat), logs every decision
  (`antidelete: forwarded/off/not-in-store`); (3) `rf/services/rfhooks.js` — new
  upsert relay for revocations Mellow never dispatches (`fromMe` revokes of the
  account's OWN messages are skipped by Mellow's handler; non-"notify" sync
  events never reach it), calling the same core — so the owner deleting his own
  message forwards too.
- Powerpack now 11 files (adds `rf/services/rfhooks.js`, `lib/store.js`).
- Round 3.1 (romaji fix): `lib/lyrics.js` exports `songMeta` (moved out of the
  plugin) and now prefers vocal entries over `(inst)`/karaoke ones when picking
  the LRCLIB hit; NEXUS gained a `get_lyrics` tool that returns the actual fetched
  text (≤6000 chars) so it can romanize kana/kanji, translate, or quote lines.
  The prompt states plainly that romanizing/translating fetched text is NOT
  "writing from memory" and that it must never claim it can't. Rig-verified: the
  tool is listed in the prompt and the capability rule present (108-command
  arsenal at test time); live JP test: 夜に駆ける — YOASOBI (kana lyrics + Deezer
  cover, vocal entry after the inst-filter).
- Round 3.2 (antidelete details block): every forward now carries the full
  announcement format — "🗑️ *Anti-delete*", sender name + phone number (from the
  key's PN alt or the LID↔PN mapping; LID digits are never passed off as a phone
  number), the chat (group subject or "DM with +number"), and sent/deleted times
  in WAT via fmtDT — with the deleted content under "💬". Stickers/audio (no
  captions) get the details as a leading text message; oversized media captions
  split into details / media / text. 8-case rig simulation passed (group LID+alt,
  pure-LID mapping, own→me, own→DM skip policy, DM label, sticker pair,
  huge-caption split, member→DM). Zip now re-ships rf/lib/helpers.js (12 files)
  so the plugin's resolvePhoneJid import always resolves.
- Round 4 (no more bluffs; command knowledge): the live-registry arsenal now
  carries each command's EFFECT — description/usage, with curated overrides for
  the key ones (pvv, vv/vv me, lyrics, viewonce, antidelete, play, sticker, …) —
  and ANTI_SLOP opens with "FIRST INSTINCT on ANY task: scan the arsenal + tool
  list for the doer, and RUN it". New anti-bluff guard in the agent loop: a reply
  that claims a completed action ("Sent", "Done", "check your DMs", "I ran the X
  command") while NO tool succeeded that turn is rejected and replayed once with
  tools live — do it for real or say it plainly; lyric-length answers to lyrics
  asks with no lyrics tool behind them also trip it. Honesty rules sharpened:
  confirmations must match the tool result, never invent file/plugin names
  ("what did you use" → the real command name), believe him when he says it
  didn't arrive. run_command's summary now reads "delivered its own output (chat
  or DM, as the command decides)" since pvv/"vv me" land in the DM. Rig-verified:
  arsenal lines for pvv/vv/lyrics/viewonce/antidelete present in the prompt;
  claim-regex 9 true / 6 false cases pass. No new send tool — the user's point
  stands: pvv / "vv me" already cover view-once → DM; the fix was knowing them
  and never faking them.
- Round 5 (view-once on the FIRST try; no fake fixes): the owner's live transcript
  (Oct 17, 8:39–8:42 pm) showed NEXUS still flailing on "open this view-once to my
  DM": it never ran anything on the message that WAS quoting the view-once; it ran
  vv blind on messages with no/other quotes (vv printed its usage line / "Quoted
  message is not a view-once message.") while run_command still returned ok — so
  the anti-bluff guard couldn't catch the "Done" that followed — and the stock vv
  command had a REAL bug: it read the media as `Object.keys(actualMessage)[0]`
  (often a non-media field like messageContextInfo → "not a view-once" on a
  genuine view-once) and demanded the inner viewOnce flag even when the wrapper
  itself proved view-once. Fixes:
  (1) new `open_viewonce` NEXUS tool (owner-only) — NOT a general send tool: it is
  the vv/pvv flow as a first-class ability with a REAL result. Resolves the quoted
  view-once from the owner's live message (wrapper OR inner flag), downloads via
  downloadQuoted (verified this Baileys build's normalizeMessageContent unwraps
  all three viewOnce wrappers), sends to "me" (OWNER_NUMBER first — LID digits
  never used as a number) or "here". Every failure returns the exact reason (not
  replying / not a view-once / expired media / unresolved DM address / bytes sent
  = zero) so confirmations are truthful and the guard has something real to check.
  Reverses the round-4 "no new tool" stance deliberately: running the command
  BLIND was what produced the fake "Done"s — the tool's real result is what makes
  honesty enforceable on this flow;
  (2) `plugins/vv.js` patched and shipped in the zip (13 files now): MEDIA_KEYS
  scan + "wrapper counts as proof" — .vv/.vv me no longer false-negative on
  wrapped view-onces;
  (3) prompt: tools paragraph now directs "open this / vv it / send it to my dm"
  asks to open_viewonce ("me" default, "here" only when said), never asking for a
  link he's already replying to; the internals rule bans "Fixed it now" unless a
  write_file/restart_bot call succeeded this turn.
  Rig-verified: 7/7 open_viewonce branch tests (no-quote case, plain image
  rejected, wrapper-without-flag recognized, LID address refusal, here
  destination, no false sends, flag-only shape), 6/6 patched-vv branches (the
  exact "not a view-once" regression now goes past detection), prompt checks
  green (open_viewonce listed, view-once flow rule, no-fake-fix rule). Zip
  75,764 B.
- Round 6 (real sends + scheduled≠sent; owner: "the issue isnt the command, its
  with nexus not knowing what tool to use… make it stop lying… and also do d send
  messages shii once given d number"): his 8:52-8:53 live test — "could u message
  +234… at a set time" got a half-answer, "Nexus go" got "Done." with nothing sent
  (no such ability existed), then "I can't push messages out to a random external
  phone number" (untrue — the bot can; NEXUS had no tool). Fixes:
  (1) new `send_message` NEXUS tool (owner-only): texts any number (country-code
  form → digits@s.whatsapp.net; full jids pass through), returns the REAL result;
  local leading-0 numbers refused with an honest error (never a guessed country
  code); WhatsApp refusal surfaces as the actual error;
  (2) scheduling closes the "set time" ask end-to-end with NO scheduler rewrite:
  schedule_action already wakes a real NEXUS turn at fire time with the full
  toolset (fireNexusTasks), and its prompt now names send_message; seconds-away
  asks are sent immediately (the 20s tick would be late);
  (3) honesty: prompt orders "scheduled for <time>" wording (never Done/Sent for a
  future action) in the tools paragraph + the SOMETHING-LATER line; new wording
  guard — exported `isScheduleWordingBluff(text, actions)` — bounces a
  "Done/Sent/…" reply when the ONLY successful actions that turn were schedule_*
  ones (one replay; honest "Scheduled for X" wording never trips it).
  Rig-verified: 11/11 send_message + guard cases (his exact number →
  2348141270677@s.whatsapp.net; local/garbage/empty refused with zero sends;
  delivery failure surfaced; schedule-only "Done." flagged; honest scheduled
  wording passes), all earlier suites still green (ov 7/7, vv 6/6, prompt checks
  incl. send_message listed + send-to-number + scheduled≠sent rules). Zip 13
  files, 77,185 B.
- Round 7 (real vision + speaker attribution; owner: "nexus i need you to look at
  images" — and after the 12:00 pm "Nexus reply" fiasco where NEXUS roasted HIM as
  if he were Demmy, "d issue was it thinking i was demmy". Also a correction to the
  record: "no the formal reply was alright" — so NO length/essay rules were added;
  the essay-style rebuttal stays allowed):
  (1) NEXUS SEES IMAGES FOR REAL: handleNexus now downloads the actual image bytes
  — the message's own attachment first, else the quoted message (view-once wrappers
  included), capped at 8 MB — and buildUserParts attaches them to the SAME turn as
  a Gemini inline_data part (the same REST shape aiVision already proved out on
  this setup). Oversized or unfetchable images are surfaced to the model as an
  honest note, never silently dropped. Prompt: with an image you REALLY see it
  (answer from its actual contents); with no image attached say plainly that none
  came and ask for it — never invent contents, never blame "bridges" or apps;
  (2) WHO SAID WHAT CAN'T BE MIXED UP: the quoted author of a reply is now
  identified in the prompt — exported `quotedAuthorLabel` + `nameForJid` (display
  name resolved from the chat's recent senders) produce "is replying to Demmy Jay's
  message", "a message from his own side (him or one of my earlier replies)" or
  "another member (not the owner)". chatContext tags the owner's lines with his
  display name ("Owner (عبد الغفار)") so a bare "Owner" never dangles in a heated
  thread. Prompt rules: trust the sender tags; never attribute words to someone who
  didn't say them; NEVER mistake the owner for a member or vice versa; don't roast
  what you can't attribute; "reply"/"side with me" answers THAT person — takes his
  side, never aims the roast at him ("he asked for backup, not to be clowned"); no
  unprovoked roasts (plain message → plain reply; never dig old history up on
  someone who just said "Yo").
  Rig-verified: new vis-test 14/14 (inline_data parts + default mime + text-only;
  imageCandidate direct/quoted/view-once-wrapper/none; quotedAuthorLabel
  own-side/named/unnamed/no-author), prompt checks green (vision, attribution,
  side-with-me, no-random-roast), earlier suites still green (sm 11/11, ov 7/7,
  vv 6/6). Zip 13 files, 79,463 B (same file list as round 6 — contents updated).
- Round 7 HOTFIX (live deploy error: "NEXUS Gemini failed: userText is not
  defined"): the vision refactor renamed runGeminiAgent's text parameter to
  userParts, but the lyrics-guard line still referenced the old userText — EVERY
  NEXUS turn threw a ReferenceError BEFORE contacting Gemini (which is why the
  console showed it instantly, twice: two asks, nothing ever reached the API).
  Fixed by deriving the asked-text from userParts (const askedText). Verified:
  (1) new rig test vis-e2e 11/11 — runs the real askNexus path against a stubbed
  network and captures the outgoing request: text part + inline_data (EXACT
  base64 bytes) + systemInstruction present, response parsed back;
  (2) LIVE with a real key (gemini-3.8-flash): the model read a red-left/blue-
  right test image through the full NEXUS pipeline — "red | blue" direct, and
  "Just red on the left and blue on the right." via askNexus. Note: the direct
  call needed more than the 30s AI_TIMEOUT_MS on this model under load; NEXUS's
  own turns use NEXUS_TIMEOUT_MS (60s) — keep an eye out for slow-reply reports.
  Zip rebuilt: 79,484 B.
- Post-Round-7 fixes (Oct 18): (1) antidelete no longer forwards deleted
  WhatsApp STATUS posts - status@broadcast revocations are skipped on both the
  revocation key and the stored message's chat (previously they were forwarded
  as regular deletions, with the place label falling back to "DM"). (2) Sticker
  name note: STICKER_PACKNAME is "<pack>,<author>" - with no comma the author
  line falls back to the code default "Mellow" (that stray second line on
  existing stickers). config.env updated to the stylized "BY RED FLAG, RED FLAG"
  pair; the OptikLink panel env must be updated too (restart to apply).
  Zip rebuilt: 79,836 B (15 entries, markers verified).
- Pinterest round (Oct 18): new plugins/rf-pinterest.js — ".p <query> [count]"
  sends Pinterest images, ".p sticker <query> [count]" makes stickers (max 50,
  batched 5 with 1.2s gaps). Sources: official Pinterest API when
  PINTEREST_ACCESS_TOKEN / PINTEREST_APP_ID+SECRET is set (client-credentials
  token cached ~25d), else Bing's index of Pinterest pins (verified live: 85
  unique jjba pinimg URLs across pages; /originals/ -> /736x/ CDN swap verified,
  download + conversion verified). Sticker metadata = stock STICKER_PACKNAME
  parity so .p stickers match .s stickers. Owner-only (ban-risk guard; one line
  to flip). plugins/ping.js patched to free the ".p" alias (ping/pong/latency
  unchanged). Mellow blocks anon Pinterest search as botspam (is_unauth_botspam_asn
  true even after full cookie session) — hence the Bing-index interim; official
  API leg auto-engages when the app/beta access lands. Rig: pinterest-test.mjs
  ALL GREEN 25/25 — real download -> real sticker conversion + full execute()
  dry-runs (sticker mode, image mode, usage). Zip rebuilt: 85,580 B.
- Round 8 (Oct 18, live-test fallout — owner: "NEXUS SHOULD NEVER EVER SPEAK PIDGIN",
  "how many times do we have to work on its tool knowledge", plus a sticker count
  bug: "tell it 10 → 9, 'only 9 available', 20 → 18"):
  (1) PIDGIN KILLED AT THE SOURCE: the persona itself taught it (style list said
  "Nigerian expressions", the LANGUAGE line said "echo a little", and a few-shot
  example literally opened with "Omo WHAT 😭") — style line now demands clean
  plain English, LANGUAGE LAW replaced the echo line, the example was
  de-pidginized, ANTI_SLOP carries a hard banned-words law ("Omo", "abeg",
  "wahala", "wetin", "sha", "sabi", "dey", "na so", "e choke", "no vex", "jare",
  "oyibo"), and the agent loop got a pidgin replay guard (exported containsPidgin;
  tight unambiguous markers only, false-positive-tested) — one bounce + rewrite in
  clean English before anything can send (applies to scheduled fires too).
  (2) TOOL KNOWLEDGE: "gimme 20 jjba stickers" now maps to `p sticker jjba 20` —
  'p' added to KEY_COMMAND_HINTS ("no attachment needed"), the 'sticker' hint now
  says it needs a replied image, run_command description + tools paragraph +
  arsenal guidance all carry the keyword-pics/stickers examples, and ANTI_SLOP
  now says: if a command returned a usage/error line because you ran it without
  its prerequisite, own the slip in one line — never a roast (the "Bro expects 20
  stickers from thin air" incident).
  (3) COUNT BUG FIXED: dead pinimg URLs shrank results silently (download nulls
  weren't counted, and the source pool was sized to exactly `want` — 1 bad URL =
  9 of 10, 2 bad = 18 of 20). Now: overfetch (want + 25% + 4, cap 80), batch take
  = remaining need, download failures counted, backfill from the pool until the
  count is met — exact counts. Plus an in-plugin owner guard (fromMe check) since
  run_command bypasses Mellow's ownerOnly gate — a member asking NEXUS for a
  sticker flood gets refused.
  Rig: pinterest-test 26/26 (new: EXACTLY 4 stickers sent, member-caller blocked),
  nx-prompt-test all green (language law, p hint, sticker needs-media hint, + 15
  pidgin regex cases). Zip rebuilt: 87,349 B (17 entries, markers verified).
- Round 8.1 (Oct 18, owner issue: wallpapers were being filtered into stickers):
  squareForSticker now REJECTS wallpapers/posters outright - only images with an
  x:y ratio in 0.8-1.6 qualify (16:9 / 9:16 / 2:3 / 3:4 / 21:9 all rejected,
  never cropped); skipped images are backfilled from the overfetched pool so
  counts stay exact; honest messaging ("All N pins were wallpapers/posters...",
  "Only X sticker-shaped image(s) - Y wallpaper(s) skipped"). Accepted images get
  a sharp attention-crop (subject in frame, not dead center). Rig: pinterest-test
  36/36 (10 ratio cases + live dry-run EXACTLY 4 with the filter active).
  Zip rebuilt: 88,512 B (superseded by Round 9's rebuild below).
- Round 9 (Oct 18, owner issues: "nexus says done after running commands without
  checking", "why couldnt nexus block him, or even delsudo him", "open a view
  once ... gimme d image right there not check d contents", sudo limits ("promote,
  remove ppl from d gc, change d gc name, view memory or other shii"), and "the
  lid rn is rly inefficient" (Demmy: "Normalize lid to pn" / "extract lid from
  the mention and send to the lid")):
  (1) SUDO WALL: new rf/lib/sudo-guard.js (SUDO_BLOCKED set: kick/remove/promote/
  demote/mute/unmute/add/leave/invite/gcname/gcdesc/addpp/rmpp/revoke/delete/
  warn/warnreset/setsudo/delsudo/setvar/delvar/getvar/allvars/plugin/delplugin/
  edit/restart/update/block/unblock/enable/disable/autostatus). Enforced at TWO
  layers: patched lib/handlers.js (typed commands - sudo gets "That one's
  owner-only.") AND NEXUS run_command (AI asks hit the same wall); group_kick/
  promote/demote/setting/update_info added to OWNER_ONLY_TOOLS; ".nexus memory/
  forget/reset" now owner-gated in the command; member/sudo prompt turns get a
  facts COUNT + privacy wall instead of the fact dump. handlers.js also matches
  sudo entries across @lid vs PN forms (mapping lookup) so LID groups can't
  silently de-sudo someone.
  (2) COMMANDS ARE VERIFIED NOW: run_command captures the command's real replies
  (temporary sock.sendMessage window) and returns them; a refusal/usage/error
  reply ("Provide a valid number", "Admin only", "Failed...") comes back as an
  ERROR so the anti-bluff guard bounces "Done." and NEXUS fixes the target or
  tells the truth. Prompt law added: VERIFY before you speak; block/unblock is
  account-level and works in ANY chat (DMs too) - "this chat isn't a group so I
  can't block" is dead.
  (3) block.js/unblock.js patched: @lid mentions resolve to the real phone number
  (normaliseJidToPN) before updateBlockStatus, honest "couldn't resolve" message.
  setsudo.js/delsudo.js: accept "<number>" args (previously reply/mention only),
  resolve LIDs, and setsudo stores BOTH forms (phone + @lid via getLIDForPN) so
  sudo sticks regardless of addressing form.
  (4) open_viewonce: description + prompt now say the DELIVERABLE is the media -
  "open" = send it (DM default, "here" on request); never answer an open-ask
  with a description of the contents.
  (5) LID->PN NORMALIZATION: resolvePhoneJid now caches; speaker labels, recent-
  messages context, quoted-author names, mention labels, group_members output,
  and group tool targeting (resolveTarget/resolveParticipant) all use resolved
  phone numbers; resolveMentions indexes every pool jid under BOTH digit-forms so
  mentions go out in the chat's addressing form (PN digits -> the @lid, as Demmy
  suggested). LID digits are never dressed as phone numbers.
  Rig: nx-prompt-test expanded (38 sudo cases, 18 refusal cases, memory privacy
  member/sudo/owner, 5 LID mention-resolution cases, handler-gate file check) -
  ALL GREEN; pinterest 36/36; vis 14/14; sm 11/11; ov 7/7; vv 6/6; ad-test 8/8
  scenarios (rig lib stubs recreated). Zip rebuilt: 100,445 B (33 entries, 21
  product files incl. lib/handlers.js + rf/lib/sudo-guard.js + 4 patched plugins;
  markers verified).
- Round 10 (Oct 18, owner: "normalize everywhere", Pinterest "remove the cropping
  ... allow a bit more breadth higher than length ... some memes have wider
  breadth", and "let nexus see stickers like it sees images"):
  (1) STICKERS ARE VISION: imageCandidate now accepts stickerMessage (direct or
  quoted) as kind='sticker'; handleNexus downloads it, converts the first WebP
  frame to PNG via sharp (fallback: raw WebP — never dropped), attaches it as
  inline_data and tells the model the media is a sticker. History tag is
  "[sticker attached]"; prompt VISION law now says image OR sticker, stickers
  are pictures too — read the meme/text, never guess. vis-test grew to 19/19
  (direct + quoted sticker, webp inline data, webp→PNG frame, failure fallback).
  (2) PINTEREST CROP REMOVED + WALLPAPER GATE TIGHTENED + DEEP BACKFILL: owner
  follow-up - "when I say 10 ... it gives 6", "width length is too forgiving,
  I'm getting whole PC wallpaper". squareForSticker only gates shape now -
  accepted images pass through untouched, and stickers-formatter uses
  StickerTypes.FULL (fit: contain) so the WHOLE picture survives (transparent
  padding if needed). Window is asymmetric [0.8, 1.55]: nothing taller than 4:5
  (walls/posters rejected), nothing wider than ~3:2 (16:10 / 16:9 PC wallpapers
  now rejected too, while normal wide memes still pass). Sticker mode now
  overfetches ~6x the ask + 20 (cap 240, Bing paging deepened to first=350) so
  ratio-rejected pins are backfilled from a deep pool instead of shrinking the
  result. Bing's 236x/474x thumbnails are upgraded to 736x pins before download,
  so the sticker source is sharp instead of a postage stamp. Live re-test:
  "naruto" 10 -> 10, 20 -> 20 (previously 6/10 with 11
  skipped). pinterest-test 40/40 (16:10 + 16:9 + 21:9 rejected; 4:5, 5:4, 3:2,
  1.55 accepted unchanged; 236x/474x -> 736x; EXACTLY 4 dry-run).
  (3) LID NORMALIZED EVERYWHERE A NUMBER APPEARS, not just the prompt: pins
  store/list/get now resolve sender LIDs; scheduled-message list, chat exports,
  search-history labels, get_my_activity labels, get_group_activity numbers,
  group kick/promote/demote result summaries, run_command captured-send targets
  and send_message labels all resolve LID→PN. (Mentions still go out in the
  chat's addressing form by design.)
  Rig: vis 19/19, pinterest 40/40, nx-prompt all green (new sticker-vision rule),
  sm 11/11, ov 7/7, vv 6/6, ad-test all scenarios; syntax checks pass. Live .p
  re-test: "naruto" 10 -> 10 stickers and 20 -> 20 (deep-pool backfill + tighter
  wallpaper gate). Zip rebuilt: 107,602 B (32 entries, 23 product files — adds
  rf/commands/pins.js + rf/commands/chat-tools.js; markers verified).
- Round 10.1 (Oct 19, owner: "nexus should see who hes replying and use the
  appropriate pronouns ... why you when its supposed to be he" — after a group
  transcript where Fishy's `.Gemini` hit a 503 and NEXUS answered the owner with
  "your backup brain", blaming the wrong person):
  (1) PRONOUN/OWNERSHIP LAW: "you" is reserved for the person NEXUS is answering
  this turn; any third party gets their name or he/she/they — never "you"/"your",
  and their action is never pinned on the current speaker. A failed command
  belongs to the member who ran it; a service outage is not treated as banter.
  (2) OUTGOING-LINE ATTRIBUTION: recent-messages context now warns that
  Owner-tagged outgoing lines may be the owner typing OR a command result/error
  the bot sent for a member, credited to that member's request.
  (3) QUOTED-REPLY NOTE: when the current speaker quotes someone, the prompt
  spells out that the quoted words belong to their author, so NEXUS refers to
  that person in the third person instead of "you".
  Rig: nx-prompt all green plus new checks for the pronoun rule, bot-output
  attribution, no-outage-roast, and the quoted third-party note. Zip rebuilt:
  108,485 B (32 entries, 23 product files; markers verified).
- Round 10.2 (Oct 19, owner: ".p son meme" returned literal family sons; "could
  nexus access giphy keyword-based searches like pinterest"; wants BOTH
  autoplaying GIFs and WhatsApp stickers):
  (1) PINTEREST NOW USES PINTEREST'S OWN RANKING (keyless): the primary source
  is Pinterest's public web-search endpoint (/resource/BaseSearchResource/get/,
  headers X-Pinterest-PWS-Handler + X-Pinterest-AppState, no key/cookies/login)
  — the same ranking the Pinterest app/site serves. Bing remains only the last
  resort. pickSearchImage() prefers 736x/474x/236x, skips HEIC; for meme asks
  ("meme"/"funny" in the query) results are RE-RANKED by the community's own
  tell — 😭/😂/🤣/💀/😹 in the title/alt first, then meme/funny titles, then
  query-word matches; nothing is filtered, only reordered. pinterestSearchUrls
  now collects a deep candidate pool (>=50, cap 250, max 8 pages) and sorts by
  score before slicing. Live "son meme": top 5 are "Son the sheep 😭😭😭",
  "son😭😭😭", "Son😭😭", "Just a chill son 😭 😭", "son 😭😭😭😭" — the exact
  wordplay memes, not family photos. pinterest-test 45/45 incl. new score checks.
  (2) NEW KEYLESS GIPHY PLUGIN (plugins/rf-giphy.js): ".gif <query> [count]"
  sends autoplaying MP4s (video + gifPlayback: true), ".gif sticker <query>
  [count]" makes WhatsApp stickers — both default 1, max 10 GIFs / 20 stickers.
  Reads Giphy's own public search page (no API key; api.giphy.com is 401), then
  uses stable media.giphy.com/media/<id>/giphy.{mp4,webp,gif} CDN URLs. Sticker
  search results are only trusted when EVERY query token appears in the slug —
  live "son meme" sticker search returned Goku/music (unrelated), so the plugin
  falls back to the GIF results and stickerizes those (real Giphy media).
  Animated stickers over WhatsApp's 500KB cap are rebuilt by ffmpeg (10fps,
  libwebp_anim, quality 40 -> ~296KB for a 120-frame cat) with STICKER_PACKNAME
  Exif re-applied via node-webpmux; if ffmpeg is missing it returns a real
  static sticker (<100KB). Exact-count backfill + honest shortfall lines; owner
  gate enforced inside the plugin like .p. Registered in .menu (Media) and in
  NEXUS's KEY_COMMAND_HINTS + run_command examples. giphy-test 46/46 (live
  search, son-meme fallback, MP4 magic, animated sticker <=500KB, dry-run
  gifPlayback, owner gate, usage). Dry-run counts: ".gif cat 3" -> 3 videos;
  ".gif sticker cat 3" -> 3 stickers in ~11s.
  Rig: pinterest 45/45, giphy 46/46, nx-prompt all green (incl. new gif hint
  checks), vis 19/19, sm 11/11, ov 7/7, vv 6/6, ad-test all scenarios. Zip
  rebuilt: 123,830 B (35 entries, 25 product files — adds plugins/rf-giphy.js
  and rf/commands/menu.js; markers verified).

- Round 10.3 (Oct 20, owner: ".p/.gif should move past the first 50 instead of
  repeating the same batch"; "the message it sends after using tools is
  disgusting"; "it calls the wrong tool first"; diagnostic questions must not
  resend the batch; "stop spamming .menu"; persona felt scripted):
  (1) FROM PAGING, 1-BASED, BOTH SOURCES: `.p` and `.gif` accept `from <n>` after
  the query/count (.p sticker jjba 20 from 51, .gif sticker cat 5 from 21,
  .gif cat 10 from 11). Only the requested count is sent; the start point changes
  the batch. Pinterest deep starts now bypass the official API (it has no offset
  cursor and would silently resend page 1) and page Pinterest's own ranked web
  search by bookmark; hard stop #500. Giphy now uses the public web-client key
  embedded in Giphy's own JS for real API offset paging (GIF + sticker corpora,
  stop #5000), with the server-rendered search page only as page-1 fallback.
  Bad/missing/out-of-range `from` values get honest usage/limit lines. Live
  checks: Pinterest page 1/2/deep-51 disjoint; Giphy offset 0/25 disjoint for both
  GIFs and stickers; dry-runs `.p jjba 1 from 51`, `.gif cat 1 from 26`,
  `.gif sticker cat 1 from 26` each send exactly 1.
  (2) NEXUS TOOL FOOTGUNS CLOSED: run_command preflights bare sticker/s/toimg/
  take and rejects them privately when there is no direct or quoted media, so a
  wrong tool never posts its usage text into the chat; the model gets a private
  error and can use p/gif sticker instead. menu/help are blocked from chat and
  route to get_commands. A 10-minute per-chat recent-media guard treats "why is
  this batch off?" as diagnosis, not a do-over: it refuses to re-run/resend
  unless the speaker explicitly asks to resend or wants more.
  (3) NO MECHANICAL RECEIPTS: run_command now returns a concise structured result
  ("sent 20 stickers", delivered flag) instead of `ran "..." - the command
  replied: ...`. runGeminiAgent drops "Done"/"Sent N stickers"/tool-recap text
  after a command delivered output, the no-text fallback is silent rather than a
  bullet receipt, handleNexus skips the final lightning reply when the answer is
  empty, and empty assistant turns are not written into history.
  (4) PERSONA: removed the canned sample dialogue and the example-heavy no-arg
  introduction; replaced with voice calibration principles and a clean intro.
  The "first instinct" rule now applies to ACTION requests, with explicit
  diagnose-don't-redo and media-is-the-reply laws.
  Rig: pinterest 56/56, giphy 64/64, nx-prompt all green (incl. from hints,
  no-receipt, diagnosis, preflight, menu guard, no sample dialogue), run-command
  11/11, vis 19/19, sm 11/11, ov 7/7, vv 6/6, ad-test scenarios. Syntax checks
  pass. Zip rebuilt: 126,274 B (34 entries, 25 product files; markers verified).
  NOT YET DEPLOYED - upload mellow-port/nexus-powerpack.zip through the panel,
  extract into /home/container/mellow-md/, restart, then live-verify.

- Round 10.4 (Oct 20, owner: menu redesign with image; "change the name from
  mellow md"; "always support me in arguments"; "doesn't have to start every
  sentence with bro"):
  (1) MENU: the RED FLAG V2 frame (header, uptime/prefix, section icons, ┣/┗
  bars, footer, .help hint) is now the menu source of truth. .menu reads
  img.jpg from the bot root first, then rf/data/img.jpg, then legacy
  menu-banner.jpg; the zip ships rf/data/img.jpg (the old menu banner) so the
  image attaches immediately and can be replaced without editing code. Because
  WhatsApp caps image captions at 1024 chars, the image carries the header and
  the sections follow as one text when the menu is long; a missing image falls
  back to the full text menu. .help <command> still returns usage + example.
  (2) BRANDING: .p and .gif sticker fallbacks changed from "Mellow MD"/"Mellow"
  to 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2 / 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺. Panel STICKER_PACKNAME still overrides.
  (3) LOYALTY: NEXUS is always on the owner's side in any argument, beef,
  disagreement or pile-on - it never agrees with the other person, never
  publicly corrects or embarrasses him, and never plays neutral. If he's
  factually wrong it tells him privately and never repeats the false claim as
  fact ("support is not a lie"). The member-speaker prompt now says the same.
  (4) BRO TIC: persona bans "Bro" as a message/sentence opener; a deterministic
  stripBroOpeners() pass removes sentence-initial bro/bruh (mid-sentence uses
  and quoted openers stay) before the reply is returned.
  Rig: pinterest 56/56, giphy 64/64, nx-prompt all green (incl. always-support,
  no-bro-opener, bro-strip cases), menu dry-run 2 sends (image header + sections,
  image 70,273 B; p/gif present; .help one text), syntax checks pass. Zip
  rebuilt: 198,397 B (36 entries, 26 product files incl. rf/data/img.jpg).
  NOT YET DEPLOYED - upload mellow-port/nexus-powerpack.zip through the panel,
  extract into /home/container/mellow-md/, restart, then live-verify .menu and
  the NEXUS argument/bro behavior.

- Round 10.5 (Oct 21, owner: "finish the contacts lookup" + "I want the exact
  same menu text formatting and everything"):
  (1) SAVED WHATSAPP CONTACTS: NEXUS now reads Mellow's own contacts table
  (populated by the upstream contacts.upsert / contacts.update / history-sync
  handlers). New list_contacts tool searches saved names/notify names/numbers;
  send_message accepts a saved contact name as well as a number or JID. One
  match sends; several matches return the candidates and send NOTHING until the
  owner picks one; no match asks for a number instead of guessing. LID rows are
  resolved to real PN JIDs when a mapping exists, and an empty recipient is
  refused before sending. list_contacts and send_message are in
  OWNER_ONLY_TOOLS, so members/sudo'd members can never read or use the owner's
  contact book. store.saveContact now uses ON CONFLICT + COALESCE, so a partial
  WhatsApp contact update does not erase a name already saved.
  (2) MENU EXACT FRAME: .menu now emits the owner-approved menu verbatim - same
  header, section order, icons, every command line, bars, spacing and footer.
  .nexus sits in SYSTEM as "Relay to the Nexus API" for display, while .help
  keeps the fuller description. p/gif/backfill/news/update/relay still work and
  still answer .help, but are intentionally hidden from the visible list. The
  body is rendered as one block and compared line-for-line against the pasted
  menu in the rig.
  (3) MENU IMAGE DELIVERY: .menu sends img.jpg and the complete menu TOGETHER
  in one image+caption message, exactly like the owner's reference - the header,
  sections and footer are never split into separate messages. A missing image
  falls back to the full text menu.
  Rig: contact 14/14 (one-match send, ambiguous refusal, unknown refusal,
  empty-recipient refusal, LID handling, name-preserving update), menu exact
  comparison all true (one image+caption message, image 70,273 B; no p/gif in
  list; .help p works),
  nx-prompt all green (incl. list_contacts owner wall and contact rule),
  sm 11/11, run-command 11/11, syntax checks pass. Zip rebuilt: 201,068 B
  (36 entries, 26 product files incl. rf/data/img.jpg).
  NOT YET DEPLOYED - upload mellow-port/nexus-powerpack.zip through the panel,
  extract into /home/container/mellow-md/, restart, then live-verify .menu
  (image + exact full text), "who's in my contacts?", "text Tunde ...", and an
  ambiguous contact name. If the contact list is empty, let WhatsApp finish its
  contact sync or reconnect the session, then ask again.

- Round 10.6 (Oct 21, owner: "I have a contact saved as Rhema, but it messaged
  someone in a GC I never chatted with, never saved; his moniker was Rhema"):
  (1) SAVED-ONLY NAMES: Baileys' `name` is the owner's saved WhatsApp contact;
  `notify` is the contact's own profile/push name (a group moniker). NEXUS now
  searches and sends against `name` rows only. `list_contacts` returns saved
  contacts and, when a query matches only a profile name, says it is NOT saved
  instead of offering it as a recipient. A saved contact always beats a
  same-named group profile.
  (2) UNSAVED RECIPIENTS REFUSED: send_message refuses a name that only matches
  a profile moniker, naming it in the error and sending nothing. Direct
  @s.whatsapp.net / @lid JIDs are also rejected unless they belong to a saved
  contact (group JIDs still work), so NEXUS cannot grab a group member's JID and
  bypass the address book. The prompt now says: pass the NAME to
  list_contacts/send_message, never resolve it from group members, mentions,
  recent-chat monikers or a group JID.
  (3) CAUSE/GUARD: the saved Rhema row was not in the bot's contact table (sync
  incomplete, or an older store build erased the name on a partial update). The
  existing COALESCE upsert prevents future erasure; a reconnect/restart forces
  the saved-address-book sync. Even if the saved row is still missing, NEXUS now
  refuses the moniker and asks for the number.
  Rig: contact 20/20 (saved Rhema beats same-moniker profile; unsaved moniker
  refused; profile-only list refused; unsaved JID refused; saved JID sends;
  ambiguity/empty/number regressions), nx-prompt all green (saved-only rule),
  sm 11/11, run-command 11/11, menu exact green, syntax checks pass. Zip rebuilt:
  202,127 B (36 entries, 26 product files incl. rf/data/img.jpg).
  NOT YET DEPLOYED - upload mellow-port/nexus-powerpack.zip through the panel,
  extract into /home/container/mellow-md/, restart/reconnect so contacts sync,
  then test "text Rhema ..." and a non-saved group moniker.

- Round 10.7 (Oct 21, owner: "I told him to DM Moyin, I have a contact saved as
  Moyin, but it said it couldn't find it; I haven't updated yet"):
  (1) WHY SAVED NAMES WERE MISSING: Mellow constructs Baileys with
  `shouldSyncHistoryMessage: () => false`. Baileys only enters app-state sync
  from its history-sync state machine, so Mellow never ran app-state sync at
  all. Saved WhatsApp names live in app-state contact actions; the contacts
  table only received push names from `contacts.update`. The old store's
  `INSERT OR REPLACE` then erased a saved name whenever a later partial update
  carried only the push name. So neither Rhema nor Moyin could be found by their
  saved names, and the new saved-only guard would (correctly) refuse a moniker
  while still leaving no saved row to send to.
  (2) CONTACT APP-STATE REPLAY: new `rf/lib/contact-sync.js` calls
  `sock.resyncAppState(ALL_WA_PATCH_NAMES, true)` once per process from
  `attachRf`. Mellow's local app-state version is empty, so this requests the
  snapshot and Baileys replays the contact actions through the stock
  `contacts.upsert` handler; the COALESCE upsert keeps the saved `name`. It is
  fire-and-forget, retries on the next reconnect if it fails, and does NOT turn
  on HISTORY_SYNC or ingest message history. No re-pairing is required.
  Rig: contact-sync 5/5 (all five app-state collections requested, initial-sync
  flag set, one replay per process, missing-method no-op), contact 20/20,
  nx-prompt green, sm 11/11, run-command 11/11, menu exact green, syntax checks
  pass. Zip rebuilt: 202,976 B (37 entries, 27 product files incl.
  rf/data/img.jpg and rf/lib/contact-sync.js).
  NOT YET DEPLOYED - upload mellow-port/nexus-powerpack.zip, extract into
  /home/container/mellow-md/, restart once so app-state sync runs, then test
  "who's in my contacts?", "text Moyin ..." and a non-saved group moniker.

- Round 10.8 (Oct 21, owner: "NO ITS D NEW BUILD BRUH" after NEXUS still saw
  zero saved contacts): the app-state replay is running, but WhatsApp's
  linked-device protocol does not reliably send the primary phone's
  address-book names to Baileys at all - it often sends only profile/push names.
  This is an upstream limitation (WhiskeySockets/Baileys #2619), not an
  exception or a failed handshake, and no restart can conjure data the protocol
  did not deliver. NEXUS must stop inventing protocol explanations.
  (1) OWNER CONTACT BOOK: new `owner_contacts` table + `save_contact` /
  `forget_contact` owner-only tools. When the owner explicitly supplies a
  number ("save Moyin as +234..."), NEXUS stores that exact name -> number once;
  `findContacts` and `isSavedContactJid` merge these aliases with WhatsApp saved
  names, so later "text Moyin ..." works. Aliases are source-labelled `owner`;
  a same-number profile moniker is masked; same-name different-number aliases
  remain ambiguous and send nothing until the owner chooses. `list_contacts`
  returns whatsapp_saved/owner_saved counts. `save_contact` rejects local
  leading-0, short, JID-like names, and never accepts inferred numbers.
  (2) PROMPT: NEXUS is told to save a number only when the owner explicitly
  gives it, use the saved name thereafter, and say plainly that the bot contact
  book has no saved names instead of inventing "handshake/contact array" claims.
  (3) REFUSALS: unknown/profile-only recipients now tell the owner to give the
  number so it can be saved and used; profile monikers remain refused and
  direct JIDs remain saved-only.
  Rig: contact 31/31 (owner alias save/list/send, direct JID, profile mask,
  duplicate-name ambiguity, forget, local/short rejection), contact-sync 5/5,
  nx-prompt all green (save_contact tool + no-fake-sync rule), sm 11/11,
  run-command 11/11, menu exact green, syntax checks pass. Zip rebuilt: 205,437 B
  (37 entries, 27 product files incl. rf/data/img.jpg and rf/lib/contact-sync.js).
  NOT YET DEPLOYED - upload mellow-port/nexus-powerpack.zip through the panel,
  extract into /home/container/mellow-md/, restart, then say "save Moyin as
  +234..." once and test "text Moyin ..."; confirm a non-saved group moniker is
  still refused with nothing sent.

- Round 10.9 (Oct 21, owner: "RENAME D BOT FROM MELLOW MD EVERYWHERE TO
  𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2"): added `rf/branding.mjs`, a dedicated visible-name pass
  for stock Mellow-MD strings that plugins cannot intercept. It rewrites the
  connect banner (`MELLOW MD V…` + "Mellow MD is now online"), `.version`,
  `.repo` (now a private-build notice, no upstream repo/Telegram link), `.play`
  caption, stock menu fallback, `.sticker`/`.take` pack fallbacks, the error
  report link, `config.js` botName/OwnerName default, and the WhatsApp linked-
  device browser label. It runs after `rf/patch.mjs` in `container-index.js`
  (so a restore can't undo it) and at the end of `rf/update.mjs`, so `.update
  now` re-brands after a pull. Exact, idempotent replacements: already-branded
  files are skipped; a missing upstream anchor logs a warning and boot
  continues. `plugins/rf-update.js` and the panel start/restart logs now use the
  brand too. Internal plumbing deliberately still says Mellow-MD: upstream
  clone URL, `mellow-md/` folder, package name and the `mellow` plugin argument
  must stay or updates break.
  Rig: branding 11 files/20 replacements PASS (no old name/link remains,
  idempotent second pass, missing-file safe, every patched file passes
  `node --check`); syntax checks pass. Zip rebuilt with `rf/branding.mjs` and
  `rf/update.mjs`; NOT YET DEPLOYED.

- Round 10.10 (Oct 22-23, owner: "change all d mellow md in d bot to
  𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2 EVERYWHERE, ITS A REBRAND"): (1) extended
  `rf/branding.mjs` with a runtime outgoing-message scrub: every text, caption,
  footer, title, description and buttonText is branded at `sock.sendMessage`
  time, so stock/upstream wording cannot leak even if a file anchor changes.
  URLs are split out and preserved; `brandContent` does not mutate the caller's
  object. `rf/services/rfhooks.js` installs the wrapper once per socket (and now
  logs "brand scrub"). The static pass still rewrites config.js botName/
  OwnerName, linked-device label, online banner, .version, .repo, .play,
  .sticker/.take, stock menu, error link and update wording. Internal
  `mellow-md/`, package name and the `mellow` plugin argument stay unchanged
  deliberately. (2) added `.aimodel` (aliases .model/.setmodel/.aiprovider/
  .provider) and `.ai` provider controls; Claude and Gemini are selectable,
  Claude defaults to Sonnet 5.5, model aliases haiku/sonnet/opus auto-switch to
  Claude, status shows the key source, reset clears saved choices. It is in the
  AI help catalogue but hidden from the visible menu frame. (3) NEXUS is now
  provider-neutral: `rf/services/ai-client.js` has native Claude Messages API
  text/vision/PDF/tool support (plain fetch, effort medium by default, 8192
  output cap, drops output_config and retries if rejected); `rf/services/
  nexus.js` has geminiAgent/claudeAgent adapters sharing the same tools,
  anti-bluff, Pidgin and receipt guards; rolling summaries use the selected
  provider; selected-provider failures do not silently fall back to Gemini.
  Env: ANTHROPIC_API_KEY, optional AI_PROVIDER, CLAUDE_MODEL, CLAUDE_EFFORT,
  CLAUDE_MAX_TOKENS, CLAUDE_TIMEOUT_MS. (4) `.antiword` is now real:
  `rf/commands/antiword.js` + plugin wrapper manage add/remove/list/on/off/
  clear; `rf/services/antiword.js` enforces on live group messages from the
  socket hook, skips owner/admins and history replay, deletes, warns to
  WARN_LIMIT, then removes repeat offenders; if the bot is not admin it says so
  once instead of striking invisibly. (5) `.toimg` converts a replied WebP
  sticker (first frame for animated, Lottie refused) via sharp and returns PNG.
  (6) TikTok repaired: `plugins/rf-tiktok.js` uses TikWM's keyless API with
  serialised requests, real-buffer download, photo-slide support and
  ruhend-scraper fallback; it re-registers over stock `plugins/tiktok.js` after
  boot, so the tracked upstream file stays untouched and updates cannot wipe it.
  Rig: branding runtime/static PASS, AI unit + Claude/Gemini mocked tool loops +
  .aimodel control PASS, antiword enforcement/command PASS, toimg PASS, TikTok
  PASS, menu rebrand/aimodel help/search PASS; syntax checks pass.
  Zip rebuilt: 231,607 B (41 entries = 39 product files + container-index.js +
  manifest); includes new ai-client/antiword/toimg/tiktok files. NOT YET
  DEPLOYED. Upload mellow-port/nexus-powerpack.zip through the panel, extract
  into /home/container/mellow-md/, upload container-index.js to
  /home/container/index.js, add ANTHROPIC_API_KEY to config.env if using Claude,
  and restart. Then verify .menu/version/repo, .aimodel + .ai, .tiktok, .toimg,
  .antiword (add + non-admin warning), branding logs, and saved-name messaging.

- Round 10.11 (Oct 23, owner: "MENU FIX ... exact text formatting ... only
  difference would be commands ... remove those commands under RED FLAG ...
  captioned to img.jpg"): rebuilt `rf/commands/menu.js` to the owner's exact
  4,057-character frame - same header, section order, icons, bars, spacing,
  dynamic uptime/prefix and footer. The visible list now matches the paste:
  `.everyone` is shown as a real command (round 10.12 adds the missing group
  commands), and menu-only wording covers antidelete/airing/track/everyone/
  nexus. Extras remain fully functional and still answer `.help` but are hidden
  from the visible frame:
  p/gif/backfill/news/update/relay/play/tag/public/block/reset/relink/anime/
  aimodel. Banner lookup now checks `mellow-md/img.jpg`, the container root
  `img.jpg`, then packaged `rf/data/img.jpg`; `.menu` sends one image+caption,
  with a banner + full-text fallback only if WhatsApp rejects the long caption.
  Rig: exact full-string compare (normalized 1m uptime) PASS, single
  image+caption command PASS, menu brand/aimodel help PASS, syntax PASS.
  Intermediate zip: 231,802 B; superseded by round 10.12. NOT YET DEPLOYED.

- Round 10.12 (Oct 23, owner: "if i sudo someone hope the .ai and shii is part
  of what they cant touch" + "hope d name on d menu isnt mellowmd"): (1) added
  AI setup/status to the sudo wall: `ai`, `ask`, `gpt`, `aimodel`, `model`,
  `setmodel`, `aiprovider`, `provider` are now in `SUDO_BLOCKED`; `.ai` also
  has an internal owner check, so a sudo gets `That one's owner-only.` at the
  handler gate and cannot inspect/switch the provider or model even if called
  through NEXUS's run_command. Normal NEXUS messages and `.nexus` remain
  available to sudo. `.aimodel` remains hard owner-only. (2) made the menu's
  group commands real instead of decorative: added `rf/commands/group-admin.js`
  and wrappers for `.everyone` (alias tagall), `.tagnotadmin`, `.warns`,
  `.resetwarn`, `.stats`, `.poll`. `.warns` combines Mellow's stock warning
  count with the RF antiword count; `.resetwarn` clears both; `.stats` reads
  live group message stats (rfhooks now bumps stats on notify only, never
  replay history); `.poll` sends a native WhatsApp poll. (3) menu header stays
  the exact `𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2` frame; "Mellow-MD" remains only the internal
  install folder/package name and is never printed in the menu or bot messages.
  Rig: sudo AI wall PASS, group admin compatibility PASS, exact menu full-string
  PASS, menu brand/aimodel help PASS, syntax PASS. Intermediate zip: 236,802 B
  (superseded by round 10.13). NOT YET DEPLOYED.

- Round 10.13 (Oct 23, owner: "it didnt create it bruh, check well"): found the
  deployment bug. The zip had been built with Windows `Compress-Archive`, which
  stored paths with `\` separators (`rf\branding.mjs`, `plugins\rf-ai.js`, …).
  Linux unzip treated those as literal filename characters instead of folders,
  so `/home/container/mellow-md/rf/branding.mjs` was never created and the boot
  branding step failed with MODULE_NOT_FOUND. Rebuilt the archive with Python's
  `zipfile`, which stores Linux-safe `/` separators on every entry. The verify
  script now rejects any backslash entry and asserts `rf/branding.mjs` exists
  and is non-empty. New zip: 236,625 B, 48 entries (46 product files +
  container-index.js + manifest), SHA256
  `CE02D0062DA77754CFB5C94CBA81078AEF4FD1C109173DB565372C6D3E9388BC`.
  No code changes in this round. NOT YET DEPLOYED.

- Round 10.14 (Oct 23, owner: "also add a .sticker that doesnt crop" / "like
  maybe .n sticker or smthn"): added a whole-frame sticker command. Primary
  `.nsticker`; aliases `.nstick`, `.stickerfull`, `.sfull`, `.nocrop` and `.n`
  (so `.n sticker` works exactly as suggested). It uses stickers-formatter's
  FULL/contain mode: the 512x512 canvas is transparent-padded instead of
  cropped, so the entire image/video/sticker stays visible. Supports replied
  images, videos and stickers, trims videos to 5s when stock ffmpeg is present,
  uses the branded pack fallback, and retries quality 80→60→40 to stay under
  WhatsApp's 500KB sticker cap. It is hidden from the exact owner menu frame but
  appears in `.help`, `/search` and NEXUS's command catalogue; NEXUS's bare-media
  preflight knows it needs a replied image/video/sticker. Rig: no-crop aspect
  test PASS (120x300 source stays 205x512 inside a 512x512 canvas, not a square
  crop), exact menu PASS, menu brand/aimodel help PASS, syntax PASS. Zip rebuilt:
  238,874 B (50 entries = 48 product files + container-index.js + manifest),
  SHA256 `416FE971FDF9848034E8AF8D3DFCEA4B57E2B41249F1A8CCC79F0B1F084B4C69`.
  NOT YET DEPLOYED.

- Round 10.15 (Oct 23, owner: menu still old + no img.jpg): found the real menu
  bug. `menu` was listed as a Mellow builtin in `gen-wrappers.mjs`, so no
  `plugins/rf-menu.js` wrapper was ever generated and `rf/commands/menu.js` was
  dead code. The stock `plugins/menu.js` kept handling `.menu`; branding only
  changed its old header to `𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2`, which is why the menu said the
  right name but kept the old layout and sent no image. Added the missing
  `plugins/rf-menu.js` override (immediate registration + delayed re-register
  after boot so it wins regardless of plugin load order), added absolute
  `__dirname` banner fallbacks for `<bot>/img.jpg` and `/home/container/img.jpg`
  in addition to `process.cwd()` and the packaged `rf/data/img.jpg`, and added a
  clear `[RF] menu banner: <path>` / missing-banner log. The old stock menu can
  no longer reclaim `.menu`; `.rf` also points at the custom menu (stock `.help`
  is deliberately left alone). Rig: menu override + banner-byte + exact-caption
  test PASS (`menu override + banner + nsticker help: PASS`), exact menu PASS,
  no-crop PASS, syntax PASS. Zip rebuilt: 239,886 B (51 entries = 49 product
  files + container-index.js + manifest), SHA256
  `2B095E6E71D556997EC8FD17F2D12F79FAA914A462250E19F33D89BA5C502674`.
  Deploy extraction must show `[REPLACE] Command "menu" ... rf-menu.js` in the
  boot log; then `.menu` logs the chosen banner path. If WhatsApp rejects the
  4,057-character image caption, the designed fallback sends the banner first
  and the complete menu as a second message. NOT YET DEPLOYED.

- Round 10.16 (Oct 23, owner challenged the copied menu): audited the visible
  frame against the actual Mellow command registry. It was indeed a paste of the
  old RED FLAG menu, not a live catalogue: 35 visible rows had no handler in
  this port (viewonce, edittrack, alert, pvv, panic, busy, summarize, tldr, tr,
  draft, ocr, transcribe, meme, quote, qrread, yt, x, compress, calc, conv, usd,
  fx, weather, define, wiki, short, export, ghost, prefix, status, backup, led,
  room, esp, pc). The owner chose "show only real commands". Removed every
  unbacked row (including hidden unbacked public/reset/relink/relay), kept the
  exact header/section/bars/footer skin, and left 60 visible rows that all
  resolve to real plugins or stock Mellow commands. `.help` and NEXUS's
  get_commands now use the same real-only catalogue; removed the dead pvv /
  viewonce hints and changed the view-once prompt to the working `vv me` /
  `open_viewonce` path. Added a rig audit that fails if any visible menu row has
  no handler; it reports `menu audit: PASS (60 visible rows)`. Frame test PASS,
  menu override/banner PASS, no-crop PASS, syntax PASS. Zip rebuilt: 238,342 B
  (51 entries = 49 product files + container-index.js + manifest), SHA256
  `6611AAD6655FD9F77ADE7E158FB43FB418ADB28ACE3F685891D4D7C28840971C`.
  NOT YET DEPLOYED. Unported commands can be added back as they are ported.

- Round 10.17 (Oct 27, "online but ignores every command"): fixed the most
  likely silent-drop bug in `lib/handlers.js`. Stock Mellow built `botID` with
  `sock.user.lid.split(":")[0]`; `lid` is optional in Baileys. On a PN-only
  session or a reconnect that omits it, that line throws before prefix parsing,
  so every incoming command dies while the connection banner and scheduler keep
  sending (exactly the reported symptom). Now botID falls back to `sock.user.id`
  (or the chat JID). Also added `isOwnerMsg()` to the owner gate so a configured
  `OWNER_NUMBER` / bot LID counts even when `fromMe` is false, and command logs:
  `[RF] command ...`, `[RF] no handler ...`, `[RF] owner=... sudo=... public=...`,
  `[RF] ignored ...`; `RF_DIAG=1` logs every upsert. These logs will identify an
  owner-gate or prefix problem if the crash was not the cause. Also changed
  `container-index.js` to delete the previous PM2 entry before `yarn start`:
  panel restarts can otherwise leave the old bot process alive with stale code
  and a half-dead socket, which looks exactly like "online but no commands".
  Zip rebuilt: 239,405 B, 51 entries, 0 backslashes, SHA256
  `EA751755B78316D4CE7B193C9DC40683F3F1AD1FFD6E119B69A552181D08F61B`.
  NOT YET DEPLOYED. If commands still fail after deploy: run
  `pm2 list`, `pm2 logs mellow --lines 100 --nostream`, send `.ping`, then check
  for `[RF] command ping` vs no log at all. No log means the socket/handler is
  not receiving; a log with `ignored` means owner/public gating; `no handler`
  means the command registry did not load.

- Round 10.18 (Oct 27, boot log review): found why the 10.17 hotfix vanished.
  `rf/patch.mjs` `restore(true)` ran `git checkout -- index.js lib/handlers.js`
  on every boot, silently resetting `lib/handlers.js` to stock **before** the
  WAKE_BLOCK was re-stamped. The 22:30 log shows exactly that sequence:
  `[RF-PATCH] ✓ ... (lib/handlers.js) — applied` then
  `[RF-BRAND] ✓ lib/handlers.js — branded (1)`. The safe bot-ID / owner fallback
  / command logs were gone, so commands were still hitting stock behavior while
  the banner and scheduler kept working. Changed `CORE_FILES` to `["index.js"]`
  only; `lib/handlers.js` is now the authoritative RF file and is not reset.
  The boot still strips/re-adds the NEXUS wake block. Rebuilt zip: 239,472 B,
  51 entries, 0 backslashes, SHA256
  `926174757C3708B3355C2D2A935DAA3CB19146617EB6E91EE5480F15950A516C`.
  Users MUST re-extract the zip (not just restart) because the previous boot
  already reverted the server's handlers file.

- Round 10.19 (Oct 27, "files not overwritten"): found the real packaging bug.
  `rf/patch.mjs` was NEVER in the zip - the build script's 49-file list omitted
  it. So the server kept its old patcher, which still ran
  `git checkout -- index.js lib/handlers.js` on every boot. Extracting the zip
  did overwrite `lib/handlers.js`, but the next boot reset it to stock again,
  making it look like the unarchive did nothing. Added `rf/patch.mjs` to the
  build list, manifest and verifier. The zip now carries 50 product files (52
  entries with container-index.js + manifest); `rf/patch.mjs` contains
  `CORE_FILES = ["index.js"]`. Rebuilt: 242,092 B, 52 entries, 0 backslashes,
  SHA256 `6AD37B49FE1BE3F850DE609AA2F62D3662BF693231792CDBF10A00DA4D39AF28`.
  Deployment note added: extract INSIDE `/home/container/mellow-md/` (the zip has
  no top-level folder), and verify `rf/patch.mjs` + `lib/handlers.js` in Files
  before restarting.

- Round 10.20 (Oct 27, 22:42 boot): the second boot showed
  `[RF-BRAND] • lib/handlers.js — already` (not reset), so the new patcher is
  likely active, but the pasted log still contained no `.ping` attempt. Added
  definitive diagnostics: `[RF] handler hotfix 10.20 active` at handlers load,
  `[RF] bot account: ...` on connect, `[RF-IN] ...` at the socket listener for
  every prefixed/nexus message, and the existing `[RF] command ...` /
  `[RF] ignored ...` lines. Also wrapped the group antilink pre-check in
  try/catch so it can never abort command handling. Rebuilt: 242,726 B, 52
  entries, 0 backslashes, SHA256
  `DB2544B16614BFED20A0584DD025FD771471960E3F79C12554FB7C1F7BB33E84`.
  Next test must include the log lines after sending `.ping`, not just boot.

- Round 10.21 (Oct 27, post-22:48 log review): the downloaded `mellow-out.log`
  contained only boot lines (`[RF] handler hotfix 10.20 active`, bot account,
  hooks attached) and no `.ping`/`[RF-IN]`; the error log had no handler errors.
  Fixed two likely causes: (1) self-chat commands sent from the owner's phone can
  arrive as `append` upserts, which stock Mellow drops before command parsing;
  the handler now accepts a recent prefixed `append` only when `fromMe`, with a
  message-ID dedupe set so replayed history cannot execute twice. (2) the
  `[RF-IN]` diagnostic used a bad fallback prefix (`".!"` as one string) when
  `PREFIX` was unset/empty; it now falls back to `[".", "!"]` like `config.prefix`.
  Boot marker is now `[RF] handler hotfix 10.21 active`; append commands log
  `[RF] command ... (append)`. Rebuilt: 243,463 B, 52 entries, 0 backslashes,
  SHA256 `D77E01AE98DE0F043A9DAC98065EE17E56FE7E1738AE6ACABEB56C9C60583ED8`.

- Round 10.22 (Oct 27, multi-chat failure): the user tested self-chat, groups,
  other DMs and sudo DMs; none worked. The signature matches Baileys issue
  #2491 ("deaf sessions"): the websocket stays open and sends keep working, but
  `messages.upsert` stops firing and no close event ever arrives. Added the
  upstream-suggested mitigations: `defaultQueryTimeoutMs: 60000` and
  `keepAliveIntervalMs: 25000` in the patched `makeWASocket` config, plus a
  per-socket watchdog in `rfhooks.js` that, after 2 minutes without an inbound
  upsert, probes `sock.onWhatsApp(ownNumber)`; a failed probe logs
  `[RF] deaf session detected ...` and exits so PM2 starts a clean process.
  This is recovery, not a session repair: if the linked device is still silent
  across all chat types, a fresh Mellow session (delete `session/creds.json`,
  new SESSION_ID from mellow-md.zone.id) is required. Boot marker now
  `[RF] handler hotfix 10.22 active`. Rebuilt: 244,829 B, 52 entries, 0
  backslashes, SHA256
  `65F6B89248FCF274D400FF2EA63C04CEDC5AEE41866D38C2780A9F00832A56AB`.

- Round 10.23 (Oct 27, NEXUS intro): the owner's chat history shows `.aimodel
  provider claude` and two NEXUS replies at 9:37-9:38 pm on Oct 26, then total
  silence from 9:40 onward across every chat. That timeline confirms the bot was
  receiving normally until it went deaf; the intro request is unrelated to the
  silence. Implemented the requested split: `nexus` with no request keeps the
  owner's original "assistant brain" intro; every non-owner (including sudo)
  gets the henchman line. Boot marker now `[RF] handler hotfix 10.23 active`.
  Rebuilt: 245,124 B, 52 entries, 0 backslashes, SHA256
  `731B82D9A9B649A6A1C364B1EE766F9F889CF747F9E4E609087D9FE1629A0698`.

- Round 10.24 (Oct 27, intro polish): removed the example line from the
  non-owner NEXUS intro at the owner's request. The intro now ends at
  "State your business after my name… or forever begone." Timeline re-read:
  the 9:38 pm "Whenever someone…" message did not start with `nexus`, so the
  wake-word path correctly ignored it; the 9:40 pm message did start with
  `nexus` and got no reply, which is where the actual silence began. Boot marker
  now `[RF] handler hotfix 10.24 active`. Rebuilt: 245,099 B, 52 entries, 0
  backslashes, SHA256
  `864E3A7C8F9E7554600AE6BF01F10349021CD9A9BC6D869665BB437EF55849E6`.

- Round 10.25 (Oct 27, quiet console): the 10.20 command-path diagnostics were
  useful for finding the deaf session, but they turned every ignored `.p` from a
  Pokémon group into three console lines. Gated `[RF-IN]`, `[RF] command`,
  `[RF] owner/sudo/public`, `[RF] ignored`, `[RF] no handler`, and duplicate
  warnings behind `RF_DIAG=1`. Default boot is now quiet apart from the
  `[RF] handler hotfix 10.25 active` and watchdog lines. No relink needed.
  Rebuilt: 245,317 B, 52 entries, 0 backslashes, SHA256
  `F938FF61AAADFBD2F8CCE1864CE53BC7143C346921340F09F1D012FDF17B455A`.

## 2026-11-05 — OptikLink existing-directory clone crash

User log: launcher chose git clone because mellow-md/package.json was missing,
but mellow-md already contained files, so Git exited 128 before startup.

Changed mellow-port/container-index.js to recover via a unique temporary checkout
and copy only missing base files. Existing config, auth, database, plugins and
custom handlers stay in place; usable local Git history supplies the installed
revision, otherwise recovery uses upstream. Fresh and existing installations now
share the patch/branding/PM2 startup sequence. Clone/install errors exit clearly.

Validation: seven regression tests passed, including existing-file preservation,
fresh boot, existing complete install, local-history recovery, clone failure,
incomplete recovery and dependency failure; launcher syntax check passed.
Git/network/install/PM2 were mocked; no server connection or WhatsApp sends.
Updated the powerpack launcher and deploy note; every other zip entry unchanged.
Deploy instructions: mellow-port/LAUNCHER-RECOVERY.md. NOT DEPLOYED: replace
/home/container/index.js with mellow-port/container-index.js and start the server.


## 2026-11-05 — command silence diagnosis and VN transcription

- User confirmed OptikLink stays online while commands stop responding; no live disconnect log yet.
- Replaced the inert Baileys 7 readyState monitor with isOpen-compatible socket health checks, two-failure query recovery, sustained event-buffer recovery, lifecycle/status logs, and cancellation for stale sockets. Preserves saved auth; quiet healthy chats never trigger recovery.
- Hooks attach before greeting delivery. Handler now dispatches every batch item, unwraps command text, avoids reaction/media-cache blocking, and deduplicates after permission checks.
- Added reply-to-audio .transcribe / .vn using existing Groq Whisper helper, MIME-aware filenames, 20 MiB guards, download deadline, readable provider errors, and transcript chunking. Added menu entry.
- Added SERVER-UPDATE.md and refreshed nexus-powerpack.zip with matching sources and deployment notes; user DB/config/auth excluded and untouched.
- Regression checks cover launcher recovery, socket lifecycle, handler dispatch, transcription, and patch idempotence. Also verified patch anchors against current public Mellow upstream. Tests use mocked external services and temporary fixtures; no live deployment, pairing, or transcription performed.

## 2026-12-01 — View-once text (new WhatsApp feature)

- New `rf/lib/viewonce.js` (wire-shape detection incl. stripped wrappers, builder, media payloads) and `rf/commands/viewonce.js`.
- `.vo <text>` / reply `.vo` / `.vo to <number> <text>` send view-once text (raw relay, inner `viewOnce` flag, wrapper switchable via `VIEWONCE_TEXT_WRAPPER`); owner's command is deleted after sending unless `VO_KEEP_COMMAND=1`.
- `.vv` reveals view-once text, falling back to msg_cache when WhatsApp withholds the text from the quoted copy.
- `.antivo on|off|global|mode` auto-captures live view-once text + media to the owner DM (deduped, 50 MB cap, never fromMe/status).
- NEXUS: `open_viewonce` handles text; `send_message` gains `view_once`; arsenal lines added. `unwrapMessage` now peels stacked wrappers; `isViewOnce` detects text.
- Sound stickers NOT implemented: no proto field in Baileys 7.0.0-rc14 or master.
- Tests 42/42 (9 new); real Baileys protobuf round-trip verified. Not live-tested. Powerpack rebuilt (62 entries). Deploy: `mellow-port/VIEWONCE-UPDATE.md`.

## 2026-12-01 — Menu/NEXUS see every command; TikTok fallback chain

- Root causes: menu + NEXUS `get_commands` read only the curated SECTIONS list; NEXUS `commandArsenal()` (live registry) was never called.
- `rf/commands/menu.js`: live registry mirror (`refreshRegistry`, `registryExtras`), auto "📦 MORE COMMANDS" section grouped by category, `.help` fallback, `searchCommands` includes registry. Reads the command Map directly (Mellow `getCommands()` needs Node 22).
- `rf/services/nexus.js`: arsenal warmed at boot and refreshed every 5 min, curated text preferred; `get_commands` refreshes the registry.
- `plugins/rf-tiktok.js`: TikWM (images first, relative paths fixed) → yt-dlp via Mellow `lib/yt.js` (what .ytv uses) → gallery-dl → ruhend; scheme-less links; one log line with every failure reason.
- Tests 48/48. Not live-tested. Deploy: `mellow-port/MENU-TIKTOK-UPDATE.md`.

## 2026-12-01 — Sound stickers (.asticker)

- Mellow upstream added `asticker` on 26-28 Nov (proto patch: Message field 134 `audioStickerMessage`, StickerMessage field 26 `audioMessage`). Ported self-contained (`rf/lib/audio-sticker.js`, `rf/commands/asticker.js`, `plugins/rf-asticker.js`) because the deployed Mellow lacks the upstream ffmpeg/webpmux helpers.
- Extras over upstream: saved sound per person (1h), image/silent-video targets, `asticker 1:05` start offset, `saved`/`status`/`clear`, songs re-encoded to 15s opus, 30 MB input cap, EXIF pack meta without node-webpmux.
- Verified: real Baileys encode at the right wire fields; real ffmpeg output (opus 15s, animated WebP 776 KB read back by libwebp). Tests 54/54. Not live-sent. Deploy: `mellow-port/ASTICKER-UPDATE.md`.
- Upstream Mellow also added transcribe/pin/unpin/gif/prefix plugins that overlap ours — reconcile before any upstream update.

## 2026-12-01 — TikTok: follow Mellow upstream's fix

- Upstream fixed TikTok with gallery-dl (`.tiktok`, 4 Nov) and a yt-dlp `.tiktok2` (14 Nov); our October `rf-tiktok.js` override hid both. Chain is now gallery-dl → yt-dlp → TikWM (2×15s) → ruhend. Tests 54/54.

## 2026-12-01 — .play details visible to everyone

- Stock `.play` announced songs via `externalAdReply`, which recipients' WhatsApp hides (only the sender saw it). `plugins/rf-play.js` overrides it: cover-art photo + caption, then the ID3-tagged audio via Mellow's `lib/yt.js`. Stock `.repo` has the same card (untouched). Tests 58/58.

## 2026-12-01 — .ytv by name

- `plugins/rf-ytv.js` overrides stock `.ytv`: accepts a name (yt-search, ≤20 min) or any YouTube link; details card + video via Mellow `lib/yt.js` + `toVideo`; >64 MB as document. NEXUS hint routes video asks to `ytv`. Card code shared in `rf/lib/media-card.js`. Tests 63/63.

## 2026-12-01 — Reliable sessions (session guard)

- Stock Mellow `lib/session.js`: `npm stop` on any boot error, re-downloads stale gist creds over a corrupt session, idles after logout, one gist account, no retry.
- `rf/lib/session-guard.js`, stamped by `rf/patch.mjs` (new "replace" mode with RF-ORIGINAL restore): local-first; full-folder snapshots (30 min, keep 3, known-good only) restored before SESSION_ID; SESSION_ID as `RF~` self-contained / gist id-URL any account (API + raw fallback, retries) / base64 creds; logged-out sessions retired + never re-imported; PAIRING_NUMBER pairing-code fallback; never npm stop (wait + exit 1); 4×440 in 10 min → 15-min stand-down.
- `.session` / `.session backup` / `.session id` (fromMe only; sudo-blocked; NEXUS can't run it). `session-backups/` is 0700 + git-ignored.
- Tests 77/77 incl. the patch on real upstream index.js; real-Baileys RF~ round trip and snapshot restore verified. Not live-tested. Deploy: `mellow-port/SESSION-UPDATE.md`.
- Removed the live SESSION_ID from this file (it remains in git history — re-link to invalidate it).
- Pairing fix: "Couldn't link device". Pairing sockets now identify as desktop Chrome (Mac OS) on WhatsApp Web's current version (via `globalThis.__rfPairing`, stamped in the socket-health block), not Mellow's "Android (Mellow)" OTHER_WEB_CLIENT. Linked = `creds.account`/`registered` (requestPairingCode writes a placeholder `me`). PAIRING_NUMBER format check. Tests 79/79.

## 2026-12-01 — Song card tweaks + .asticker crop

- Card: "🎧/🎬 *Downloading…*" on top, title/artist/length block, footer `*© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*`.
- `.asticker` options: `crop` [left|right|top|bottom|centre|N%], `fit` (default), `1:05` start (now applies to picture AND sound — was sound only), `Ns` length, `saved`. Image targets crop too. Verified with real ffmpeg on coloured landscape/portrait clips. Tests 82/82.
- `.asticker`: bare time moves picture+sound; `video 0:12` / `sound 1:05` move one (the old behaviour = `sound <time>`).

## 2026-12-01 — .vv broken after a WhatsApp update

- Newer WhatsApp strips the media key from quoted view-once copies (and opened view-once media is deleted server-side), so `.vv` downloads failed. `rf/commands/viewonce.js`: `cacheViewOnceMedia` saves every incoming view-once photo/video/voice on arrival (rf/data/viewonce, 48 h, 300 MB, `VV_CACHE=0` off); `resolveViewOnceMedia` reveals cache → quote → Mellow store original (key revived from JSON/base64); clear failure reasons + `[RF-VV]` logs. Used by `.vv` and NEXUS open_viewonce. Real Baileys encrypt→store-JSON→decrypt verified. Tests 88/88.
- `.asticker` crop is now 2-D: left/right and top/bottom independent; a corner ("bottom left") = that quarter (auto 2x); `2x`/`zoom 2` zoom; `crop 30% 80%` exact spot. Verified on a 4-colour clip with real ffmpeg.
- Menu: Mellow built-ins are no longer a name dump at the end. Each gets a written one-liner (`LIVE_INFO` in rf/commands/menu.js) inside the matching section, plus new 🧰 TOOLS & FUN and 👑 OWNER sections. Unknown future plugins are placed by category with their own tidied description. Fixed the stale ".nexus — Relay to the Nexus API" line.

## 2026-12-01 — Tic-tac-toe (.ttt)

- New plugin (the old one was a server-only `.plugin` install; ours replaces any `ttt`/`tictactoe`/`xo`/`tic`/`tictac` command 6 s after boot). Engine `rf/lib/ttt-engine.js`: n×n, k-in-a-row (3×3/4×4/5×5), AI easy/medium/hard/impossible (exact minimax on 3×3 — proven never to lose vs all 533 lines; depth-limited alpha-beta on big boards, ≤130 ms).
- `rf/commands/ttt.js`: challenges (@mention / reply / DM pvp, accept/decline), open lobbies (join), vs NEXUS (second = NEXUS opens), plain-number moves via rfhooks, wrong-turn/taken guards, 3-min turn timeout with warning, resign/owner cancel, rematch with swapped sides, `ttt_stats` table + `.ttt stats` / `.ttt top`. Menu 🎮 GAMES; NEXUS hint. Tests 98/98.

## 2026-12-01 — TikTok search
- `plugins/rf-tiktok.js`: `.tiktok <words>` (top match, card + video, tries next 2 on failure), `.tiktok search <words>` (list of 8) + `.tiktok <n>` (per-chat, 10 min). TikWM `/api/feed/search` primary, Bing `site:tiktok.com` fallback; download via TikWM direct file or the existing chain. NEXUS hint. Tests 102/102. Not live-tested.
- Song card credit: 🎤 only when confident (an "Artist - Title" music upload, or a VEVO/Topic/Official artist channel), otherwise 📺 <channel>. `.ytv` only splits "X - Y" titles when the upload looks like music. Tests 102/102.

## 2026-12-01 — Sound sticker extraction / removal
- `rf/lib/audio-sticker.js`: decoder patch (Message field 134 / StickerMessage field 26 re-read from raw bytes after the normal decode; nested/quoted decodes covered; idempotent; applied when the plugin loads). Verified with real Baileys.
- `.asticker audio [mp3]`, `mute`, `grab` (sound sticker, video or voice note); swapping a sound sticker's sound; round video notes (ptvMessage); clearer "no sound" replies. Tests 107/107.

## 2026-12-01 — NEXUS "came back empty" on big asks
- Root cause: final tools-off round on Claude dropped tool definitions while history held tool_use, so the request failed; the rescue ignored `lastText`. Fix: final round keeps tools + `tool_choice: none` (Gemini `toolConfig NONE`), with a fallback for accounts rejecting tool_choice; rescue uses lastText and logs the reason; Claude per-call timeout = max(NEXUS, CLAUDE), ≥120 s on Opus, timeout retried once; 12 rounds + 4-min turn budget; "On it" progress reply after 25 s. Tests 110/110 (new nexus-loop test loads the real nexus.js). Doc: `mellow-port/NEXUS-LONG-TURNS.md`.

## 2026-12-01 — Scheduling, daily airing, smoother NEXUS, autopilot with free will
- `nexus_tasks` gains `kind` ('nexus'|'command'), `schedule` (JSON), `label` (migrations). `rf/services/task-runner.js` fires them: repeats move to the next slot first, stale daily/weekly slots (>1h, bot offline) are skipped, failing command tasks DM the owner. Scheduled command runs don't quote a stand-in message.
- `.task` (`rf/commands/tasks.js`, owner-only, sudo-blocked): daily/weekly/every/at/in/tomorrow; command or `ask` (NEXUS); list/stop/run. `.airing daily 9am [all]` / `off` (one per chat).
- NEXUS `schedule_action`: `repeat` + `command`. Multi-tool flow: parallel read-only tools, per-turn repeat handling, `send_update` (≤2), typing presence, tool-aware "On it" note, MULTI-STEP prompt block.
- Autopilot (`rf/services/autopilot.js`, `.nexus auto …`, `autopilot` tool): code-built snapshot (deadlines 24h, next class, monitors down, waiting DMs, @mentions incl. LID, birthdays, anime, high-priority todos) with once-only keys; no AI call when nothing new (except one daily free moment on free/full); freedom levels watch/free/full via a tool guard (free = act on his own stuff, propose anything involving others; full = may send_message, ≤3/day); blocked commands; "On my own" footer; own history thread (`historyId`); jobs it schedules run under the same guard; quiet hours; runs in the background from the scheduler. Tests 126/126. Doc: `mellow-port/NEXUS-AUTOPILOT.md`.

## 2026-12-01 — Disk janitor
- Server filled up from: 7 nightly full-DB backups (msg_cache = 30 days of text), Mellow store media copies of every message (1 day), PM2 logs (Bad MAC spam, emptied only at boot), yt-dlp leftovers in /tmp (its timeout path unlinks the extension-less name), gallery-dl tmp/download dirs, and a DB file that never shrinks.
- `rf/services/janitor.js`: temp leftovers >30 min, store media >12 h / >300 MB, view-once >48 h, backups keep 3 (BACKUP_KEEP; scheduler default 7→3), PM2 logs >20 MB emptied, WAL checkpoint each run + nightly VACUUM (+ post-VACUUM checkpoint; real SQLite 59→2.9 MB). Never touches session/config/data/pins/node_modules. Scheduler every 30 min + nightly 03:xx; launcher runs a file-only pass at boot; `.clean` / `.clean deep` with a space report. Tests 131/131. Doc: `mellow-port/CLEANUP.md`.

## 2026-12-01 — "Online but doesn't see my commands" (every ~1.5 days)
- Cause: Baileys' multi-file auth store truncates then writes each key file; a full disk or a kill mid-write (RAM at its 1 GB cap) leaves empty Signal session / pre-key / creds files → every incoming message from the owner fails to decrypt (Bad MAC / No session) while sending still works. Matches the disk-full rhythm.
- `rf/lib/auth-state.js`: drop-in `useSafeMultiFileAuthState` (same files/format): temp file + rename, unsaved writes kept in memory and served to Baileys, janitor on ENOSPC, retries; one store per folder per process (reconnects see unsaved keys); stops writing if the folder is swapped. Stamped by `RF-PATCH:auth-state` (falls back to Baileys' store). Verified with real Baileys rc14 (reads/writes each other's files; makeWASocket runs on it).
- `rf/services/decrypt-watch.js`: wraps `signalRepository.decryptMessage/decryptGroupMessage`; 3 consecutive non-duplicate failures from one own device → (1) repair: flush, free disk, deleteSession + assertSessions(force), pre-key check/digest, DM "resend"; (2) restart 3+ min later if still failing (not when keys exist only in memory); (3) after that restart, self re-link by pairing code (`rf/lib/relink.js`): code DMed through the old link, new link built in session-relink/, swapped in only after WhatsApp confirms, old device logged out (guard ignores that 401), PM2 restart. `RF_AUTO_RELINK=0` → instructions only. Steps persisted in session-backups/state.json.
- `.session` shows decrypt health + unsaved keys; `.session repair`; `.session relink`. Doc: `mellow-port/SESSION-REPAIR.md`.

## 2026-12-01 — Same-day late posting; call block
- Missed daily/weekly slots (bot offline) now run late if the newest missed slot is still today (WAT), once; earlier days dropped (10-min grace past midnight). `.task` runner + `.every` reminders.
- `.callblock` (`rf/commands/callblock.js`, owner-only, sudo/autopilot-blocked): person by chat/reply/mention/number (PN + LID), `group`, `list`, `off`, `all on|off`, `msg`, `notify`; `sock.ev.on('call')` → `rejectCall` on offer (10 s timeout, stale replays ignored), counts, note to owner hourly per caller, optional auto-reply. NEXUS hint. Doc: `mellow-port/CALLBLOCK.md`. Tests 153/153.

## 2026-12-01 — YouTube "Header overflow"; TikTok search empty
- YouTube now sends ~18 KB of response headers (new 13 KB `connection-allowlist-report-only`); Node's 16 KB default made yt-search 2.13.1 (latest) fail with HPE_HEADER_OVERFLOW (reproduced on Node 22, live). `rf/lib/yt-find.js`: `raiseHeaderLimit()` (http/https request + get default `maxHeaderSize` 256 KB unless set; dasu looks up `https.request` per call), `searchYouTube()` = yt-search → yt-dlp `ytsearch8:` backup (flat JSON mapped to yt-search's shape; verified with real yt-dlp 2026.11.23), `shortError()` (no JSON dumps). Wired into `.play`/`.ytv`.
- TikTok: TikWM `/api/feed/search` is Cloudflare-challenged from server IPs (403 "Just a moment…"; download API still 200). Bing ignores `site:` for servers. Added DuckDuckGo html (`uddg` links + titles; 202 = its bot check → treated as a failure, not bypassed), Bing `u=a1` decoding; when neither TikWM nor DDG answers, `.tiktok <words>` says so and falls back to `.ytv`. NEXUS hint updated. Tests 163/163. Doc: `mellow-port/SEARCH-FIX.md`.

## 2026-12-01 — Automatic restarts; RELINK file
- User still had to renew the session; asked for automatic renewal every 12 h. A new link always needs the phone (QR/code), so: `rf/services/auto-restart.js` restarts every `RF_AUTO_RESTART_HOURS` (12) at an idle moment (5 min without inbound; forced 2 h later), and after `RF_DEAF_MINUTES` (90) with no incoming messages at all between 08:00–23:00 WAT (max every 3 h). Keys flushed first; next boot skips Mellow's "connected" DM (`quietBoot`, consumed by the hooks stamp; also set by the decrypt-watch restart). A `RELINK` file in mellow-md → on connect the bot DMs a link code (file removed). `.session` shows uptime / last auto restart. Tests 168/168.

## 2026-12-02 — ROOT CAUSE of "online but ignores commands": unfinished offline catch-up
- User's console (RF_DIAG=1) after restart: a burst of `[RF-IN] append` group messages, then silence; their new `.ping`/`.menu` never arrived; restart didn't help; only a new session did.
- Baileys (rc14 and 7.0.0) answers `<ib><offline_preview/>` with ONE `<ib><offline_batch count=100/>` and never continues; with a backlog >100 the device never gets `<ib><offline/>`, so live messages queue behind it (and arrive as "append" if at all). whatsmeow (latest, via proxy.golang.org) never sends offline_batch and only listens for preview/offline.
- `rf/services/offline-sync.js` (attached in `attachSessionGuard` before connect): removes Baileys' preview listener (verified on a real rc14 socket: listener replaced, no request sent), logs backlog/caught-up, and if the server waits (nothing flowing 5 s after the preview / quiet 3 s after items / 15 s after an empty request) asks for the next batch until `offline` arrives (max 400).
- `lib/handlers.js`: recent appends (<3 min, -30 s skew) from anyone are handled like notify; `isLiveUpsert()` in helpers used by rfhooks (stats, antiword, antidelete relay, view-once, inbound tracking). `[RF-IN]` shows message age. Tests 172/172.

## 2026-12-02 — NEXUS knows about media in the chat
- The live msg cache skipped non-text messages, so NEXUS never knew a sticker/photo/voice note was sent unless it was replied to. `mediaLabel()` (helpers) tags media: ‹sticker› / ‹animated sticker› / ‹sound sticker› / ‹photo› / ‹view-once photo› / ‹video 1:15› / ‹GIF› / ‹video note 0:09› / ‹voice note 0:07› / ‹audio 3:55› / ‹document: name› / ‹location: name› / ‹contact: name› / ‹N contacts› / ‹poll: q›; cached as the content (caption appended). Chat context (20 rows, 1500 chars) collapses repeated tags per sender (‹sticker› ×20); its header and the system prompt say NEXUS knows media was sent and by whom, but sees contents only when attached/replied. Group stats still count text only. Tests 174/174.

## 2026-12-03 — Flight recorder: why does the server stop?
- The panel console only shows the current run, so a stop left no evidence. `rf/services/blackbox.js` (started from the session guard, once per process) appends JSON lines to `rf/data/blackbox.log` (git-ignored, rotated at 512 KB → last 1500 lines): boot, a beat every minute (every 10 s while ffmpeg/yt-dlp run or memory ≥ 70%): bot RSS/heap, container memory from cgroup v2/v1 (used, limit, peak, anon, oom_kill), heavy jobs from /proc, last command name; `exit`/`signal` records with `globalThis.__rfExitReason` (set by every RF restart path).
- On the next start `analyzePrevious` judges the previous run: abrupt end + memory ≥ 90% (or anon ≥ 85%, or OOM kills during the run, or a heavy job running) → "ran out of memory"; abrupt + normal memory and ≥ 3 min down → "stopped from outside (panel/schedule/host)"; clean exit but ≥ 3 min down → "server stopped after that"; quick restarts stay quiet. Logged ([RF-BLACKBOX]), recorded as `outage`, and DMed to the owner once after connecting. `.health` (owner, sudo-blocked) shows memory now + last 5 stops.
- Also fixed a date-dependent `.airing daily` test (its nextOccurrence stub used the real clock). Tests 183/183.

## 2026-12-03 — .antivo destination
- `.antivo to me|here|<number>` (owner's own WhatsApp only; sudo refused): one global destination (`antivo_to` config) like antidelete's — the owner's DM (default), any number's DM, or a chat such as a private vault group. A capture is never sent back into the chat it came from (goes to the owner's DM instead), and a failed delivery falls back to the DM. Status shows "Saved to"; menu, plugin usage and NEXUS hint updated. Tests 184/184.

## 2026-12-03 — .asticker on a voice note: "ffmpeg failed: Error opening output files: Invalid argument"
- Cause (reproduced with real ffmpeg 6.1): `runFfmpeg` named input and output `<base>.<ext>`; a voice note is .ogg in → .ogg out, so both were the SAME file and ffmpeg refused ("Output … same as Input #0 - exiting" → EINVAL). Also hit .webp images (crop → .webp) and .m4a songs with a start time. Songs/videos worked, which is why it went unnoticed.
- Fix: `<base>-in.<ext>` / `<base>-out.<ext>`. `ffmpegReason()` reports ffmpeg's real reason instead of the generic "Error opening output files" line (full tail logged as [RF-AST]); no-audio input → "there's no sound in it" (or "no sound at 1:05 … shorter than that?"). New `tests/ffmpeg-real.test.mjs` runs the helpers against real ffmpeg (skipped if absent). Tests 187/187.

## 2026-12-03 — First flight-recorder report; spike tracking
- First real stop (22:27, down 37 min): abrupt end, memory 637/1178 MB at the last reading but the kernel peak had reached 1076 MB (91%) during the run. The old verdict said "stopped from outside", which a spike between readings can't rule out. Now: `findSpike()` brackets when the run's peak happened (first reading showing the final running max) and what ran then; an abrupt end with a spike ≥ 85% → verdict "unclear" ("spiked to 1076 MB (91%) around 21:58 while ffmpeg running, last command .ytv — no Stop in the Activity tab → it crashed on a spike"). Readings go every 10 s for the rest of a run once its peak passes 85%. `.health` shows "Highest this run" and each stop's spike. Tests 188/188.
