# Scheduling, daily airing, smoother NEXUS, and autopilot with free will

## 1. Scheduled tasks (`.task`): the bot runs things by itself
Runs in the chat where you set it. Times are WAT. Survives restarts.

| Command | Does |
|---|---|
| `.task daily 9am airing` | every day at 09:00, runs `.airing` here |
| `.task monday 8am news` | every Monday |
| `.task every 2h <command>` | every 2 hours (minimum 15 min) |
| `.task at 18:30 play calm down` | once, at 18:30 |
| `.task in 2h ytv lofi` · `.task tomorrow 9am …` | once |
| `.task daily 8am ask hype me up with my deadlines` | NEXUS does it with its tools (minimum 1 h interval) |
| `.task list` (`list all` = every chat) · `.task stop <id>` · `.task run <id>` (test it now) | manage |

- **Command tasks** run the command directly with no AI, so they're instant and free.
- **"ask" tasks** wake NEXUS with your instruction.
- **Missed slots:** if the bot was offline at a daily or weekly slot, it still posts late as long as it's the same day (WAT), once. Slots from earlier days are dropped, so there's never a burst. The same goes for `.every` reminders.
- **Failures:** a command that fails DMs you with how to stop it.
- **Off-limits:** session, menu, restart, update, setvar, plugin, `.task` itself, and so on can't be scheduled.
- **Who can use it:** owner only (blocked for sudo).

## 2. Anime airing list in a group, daily
In the group: **`.airing daily 9am`** (add `all` to include every show, not just the top picks).
- `.airing daily` shows when it drops. `.airing daily off` stops it.
- One daily list per chat: setting a new time replaces the old one.
- It's a scheduled `.airing` task, so it also shows up in `.task list`.

## 3. NEXUS scheduling (just ask)
"Post the airing list here every day at 9" or "every Monday 8am remind the group about the meeting".
NEXUS's `schedule_action` now takes:
- **`repeat`:** `daily 09:00`, `monday 8am`, `every 2h`, `hourly`
- **`command`:** runs a bot command directly, with no AI at fire time

`scheduled_actions` lists jobs with whether they repeat, and `cancel_scheduled_action` stops them.

## 4. Smoother multi-tool flow
- **Parallel lookups:** independent lookups in one round (news + AniList + deadlines…) run at the same time.
- **No repeats:** a repeated lookup in the same turn reuses the first result. A repeated *action* that already worked is refused, so nothing gets double-posted.
- **`send_update`:** on a long job NEXUS can post one short progress line (max 2 per turn).
- **"typing…"** shows while it works.
- **Progress note:** after 25 s the "On it" note says what it's doing ("pulling the news", "checking AniList").
- **Prompting:** it's told to batch independent lookups and finish with one natural message, not a step log.

## 5. Autopilot: NEXUS with free will
`.nexus auto on`, and NEXUS checks in by itself every 3 h (never during quiet hours, default 23:00–08:00).

**What it looks at:**
- deadlines due within 24 h
- your next class today
- monitors that are down
- DMs waiting on your reply
- @mentions of you in groups
- birthdays today or tomorrow
- followed anime airing soon
- high-priority todos
- your standing orders

Each thing is only ever brought up once.

**Cost:**
- No AI call if nothing is new.
- On `free`/`full` it gets one "free moment" a day, after 10:00, to reach out on its own if it has something for you.

**Freedom levels** (`.nexus auto freedom …`):
| Level | It may |
|---|---|
| `watch` | look things up and tell you |
| `free` (default) | use its own judgment and **act for you**: reminders, todos, notes, ideas, memory, follows, its own follow-up jobs, up to 2 harmless commands into your DM. Anything involving **other people** it drafts and asks you first |
| `full` | all of `free`, plus **message people and groups itself** from your number, max 3 a day (`NEXUS_AUTO_MAX_SENDS`) |

**At every level:**
- Never group admin, bot settings/files/shell, deleting your things, or money.
- Everything it did on its own is listed under its DM ("_On my own:_ • …").
- Jobs it schedules for itself later run under the same freedom level.

**Other commands:**
- `.nexus auto` (status) · `off` · `now` (check in right away)
- `every 2h` · `quiet 23-8` · `quiet off`
- `orders add <what to keep an eye on>` · `orders` · `orders del <n>` · `orders clear`

You can also just tell NEXUS ("check in on me every 2 hours", "keep an eye on Nigerian tech news for me",
"you can text people yourself now"). It has an `autopilot` tool for that, owner only.

**What happens when it runs:**
- It acts in your DM but keeps its own conversation thread.
- Its DM is also added to your DM thread, so "yes, send it" or "what do you mean?" works as a reply.
- The scheduler runs it in the background, so an AI check-in never holds up reminders.

## Tests
126/126 (`node --experimental-vm-modules --test mellow-port/tests/*.test.mjs`). New suites:
- `scheduling.test.mjs`: parsing, `.task`, the runner (repeats, same-day late posting, failure note), `.airing daily`
- `autopilot.test.mjs`: snapshot, quiet hours, when it stays silent, free-will levels and caps, the "on my own" footer, `.nexus auto`
- `nexus-loop.test.mjs`: parallel calls, repeat handling, send_update, autopilot tool refusal, repeating/command `schedule_action`

Not run against live WhatsApp or a live AI provider.
