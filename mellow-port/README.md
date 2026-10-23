# 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2 — RED FLAG features as Mellow-MD add-ons

Staging area for migrating RED FLAG V2's unique features onto a stock **Mellow-MD**
deploy. Everything here is copied into the bot root. Mellow's own repo
(`origin = DemmyJay-99/Mellow-MD`) never tracks these files, so pulling upstream
updates can't wipe them.

The **visible bot name is `𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2`**. `rf/branding.mjs` rewrites the
stock Mellow-MD strings that plugins can't override (connect banner, `.version`,
`.repo`, `.play`, sticker fallbacks, error link) on boot and after a manual
update. It also scrubs the old product wording from every outgoing text/caption
as a safety net, leaving URLs untouched. The `mellow-md/` folder, upstream clone
URL, package name and the `mellow` argument passed to plugins stay unchanged —
those are plumbing, not branding, and renaming them would break updates.

## Model (no fork, no auto-update, you pull updates manually)

- Mellow stays stock. We add features two ways:
  - **Plugins** — plain `plugins/*.js` command files (NEXUS, anime, news, uni,
    productivity, …). New files; `git pull` never touches them.
  - **Two core hooks** that can't be plugins — the **scheduler** (digest, anime
    episode DMs, reminders; needs `sock` at boot) and the no-prefix **`nexus …`
    wake word** (only the message handler sees non-command messages). These are
    stamped into `index.js` and `lib/handlers.js` by `rf/patch.mjs` — never
    committed, re-applied every boot, stripped before every pull.

## AI providers

NEXUS can run on **Gemini** or **Claude** (Anthropic Messages API). Groq remains
voice-note transcription only.

- Add `ANTHROPIC_API_KEY` to the bot's `config.env` (or the panel env).
- With a Claude key present and no explicit choice saved, NEXUS auto-selects
  **Claude Sonnet 5.5**. Otherwise it uses Gemini.
- Owner command: `.aimodel` (aliases `.model`, `.provider`).
  - `.aimodel` — show provider/model/key status
  - `.aimodel provider claude` / `.aimodel provider gemini`
  - `.aimodel sonnet|haiku|opus` — pick a Claude model (auto-switches to Claude)
  - `.aimodel use claude opus` — set both at once
  - `.aimodel list` — model ids
  - `.aimodel reset` — clear the saved provider/model and auto-detect again
- Optional keys: `AI_PROVIDER=claude|gemini`, `CLAUDE_MODEL=claude-sonnet-5-5`,
  `CLAUDE_EFFORT=low|medium|high|xhigh|max` (default `medium`),
  `CLAUDE_MAX_TOKENS` (default `8192`), `CLAUDE_TIMEOUT_MS` (default `90000`).
- `.ai` (aliases `.ask`, `.gpt`) still asks NEXUS; `.ai provider ...`,
  `.ai model ...` and `.ai use ...` share the owner-only settings above.

## Install (on the Mellow host)

1. Copy `rf/` into the Mellow root, and (later) our plugin files into `plugins/`.
2. Set the start command to the boot wrapper:
   ```bash
   node rf/boot.mjs
   ```
   It stamps the patches (idempotent) then launches Mellow's `index.js`.
3. Keep `AUTO_UPDATE_BOT` unset/false.

## Updating Mellow (when you want upstream's changes)

```bash
node rf/update.mjs
```
Strips our stamps → `git pull` → `yarn install` only if deps changed → re-stamps.
Conflict-free because the two core files are pristine at pull time. Your `rf/**`
and plugin files are untracked by Mellow, so they ride through untouched.

## Files

- `rf/patch.mjs` — idempotent, fail-safe patcher. `apply` | `restore` | `check`.
  If Mellow upstream moves an anchor line, `apply` refuses that file and warns
  loudly instead of corrupting it — fix the anchor here and re-run.
- `rf/branding.mjs` — visible-name pass. Exact, idempotent replacements; a
  missing upstream anchor warns but never blocks boot. `applyBranding()` is
  exported for `rf/update.mjs` and the CLI can be run directly.
- `rf/boot.mjs` — start wrapper: `apply()` then launch Mellow.
- `rf/update.mjs` — the manual update ritual above; re-applies branding after
  the pull.

## Contract for ported code (next steps)

- `rf/services/scheduler.js` must export `startScheduler(sock)` and (optional)
  `setSock(sock)` — the boot hook calls `setSock` on reconnects so only one
  interval ever runs.
- A `plugins/nexus.js` command (name `nexus`, alias `nx`) must exist for the wake
  word to resolve; until it does, the wake branch simply no-ops.

## Verified

`rf/patch.mjs` was applied against a clean Mellow-MD checkout: both blocks land in
the right place, the patched `index.js` and `lib/handlers.js` pass `node --check`,
re-apply is a no-op, and `restore` returns both files to pristine upstream.
