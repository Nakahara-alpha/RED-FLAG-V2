# Reliable sessions (session guard)

Mellow's stock loader (`lib/session.js`) is the usual reason the bot "fucks up":
- **Stops itself.** Any session error at boot, even a network blip fetching the
  gist, runs `npm stop`. PM2 stops and the bot stays dead until restarted by hand.
- **Restores a stale login.** WhatsApp writes `creds.json` without crash protection.
  If it gets corrupted, Mellow re-downloads the ORIGINAL creds from the gist, which no
  longer match the key files on disk → decrypt errors / "Waiting for this message".
- **Idles after a logout.** It stops reconnecting but keeps running, so it looks online
  in the panel, and restarting re-imports the same dead creds.
- **One gist account, creds only, no retry.**

`rf/lib/session-guard.js` replaces that loader. The launcher stamps it into
`index.js` on every boot (RF-PATCH:session / session-validate / session-guard).
Mellow's own files stay untouched.

## What it does
1. **Local first.** A healthy saved session is always used and never overwritten.
   "Healthy" follows Baileys: linked = `creds.me` is set (Mellow also demanded a
   `registered` flag, which isn't what decides whether Baileys can log in).
2. **Full snapshots.** Every 30 min while connected, plus on each connect, the
   whole session folder (creds and all key files) is copied to
   `session-backups/snapshots/`. The newest 3 are kept, and half-written files are
   skipped. If `creds.json` breaks, the newest snapshot is restored before the
   gist is touched. The broken folder is kept as `session-backups/corrupt-…`.
3. **SESSION_ID, any shape, with retries:**
   - `RF~…`: your own self-contained session ID (see `.session id`). No gist, no
     generator site, no network needed.
   - a gist id, `Mellow~<id>`, or a full gist URL from **any** account. Uses the
     GitHub API, then raw-URL fallbacks (set `SESSION_GIST_OWNER` for a different
     generator account).
   - base64 / gzip-base64 `creds.json`.
   Network errors are retried. If GitHub is down, the bot waits a minute and
   restarts instead of dying. If `OWNER_NUMBER` is set, creds for another number
   are refused.
4. **Logged out → retired.** On a 401 logout the session is marked dead, moved to
   `session-backups/logged-out-…`, and the bot restarts. A dead session (or a
   SESSION_ID for it) is never imported again.
5. **Pairing-code fallback.** Set `PAIRING_NUMBER=234…` in config.env. When there
   is nothing usable, the console prints an 8-character code: WhatsApp → Linked
   devices → Link a device → *Link with phone number instead*. No generator site needed.
   - The pairing socket identifies as **desktop Chrome (Mac OS)** on WhatsApp Web's
     current version (fetched from web.whatsapp.com). Mellow pairs as an unknown
     "Android (Mellow)" client (companion type OTHER_WEB_CLIENT) on Baileys' bundled
     version, a common cause of *"Couldn't link device"*. Pick another identity with
     `PAIRING_BROWSER=chrome|safari|edge|firefox`. After linking, Mellow's normal
     socket settings are used again.
   - A code lives about 2-3 minutes. When it expires, the half-paired creds are
     thrown away and a fresh code is printed. A session only counts as linked once
     WhatsApp confirms it (`creds.account`).
   - A local-format number (`0801…`) is refused with a clear message.
6. **Never `npm stop`.** If boot can't continue it logs why, waits (1-5 min) and
   exits for PM2 to retry, so fixing config.env is enough.
7. **Two copies on one session.** After 4 "connection replaced" in 10 min, this
   copy stands down for 15 minutes so the two don't corrupt the session for
   everyone. Turn it off with `RF_REPLACED_STOP=0`.

`session-backups/` is created private (0700) and git-ignored.

## .session (owner's own WhatsApp only — sudo and NEXUS can't run it)
| Command | Does |
|---|---|
| `.session` | health, account, where the session came from, snapshots, fallbacks |
| `.session backup` | snapshot right now |
| `.session id` | your own `RF~` session ID, sent **only to your own chat** (Message yourself) and saved at `session-backups/SESSION_ID.txt` |

The `RF~` ID holds `creds.json` plus app-state keys (~1 KB). It's portable and
doesn't need any gist. It's a full login for the account: never share it, and
never run two servers on it. The on-server snapshots are still the best restore,
because they include every key.

## Install
Extract `nexus-powerpack.zip` into `/home/container/mellow-md/`, keep `config.env`
and `session/`, restart. Expected log lines: the patcher shows `RF-PATCH:session`,
`session-validate` and `session-guard` as applied, then
`[RF-SESSION] using the saved session for +234…` and, once connected,
`[RF-SESSION] session snapshot saved (N files)`. Your current SESSION_ID keeps working.

Recommended: add `PAIRING_NUMBER=<your number>` to config.env as a safety net.

## Verification
- 77/77 tests (`node --experimental-vm-modules --test mellow-port/tests/*.test.mjs`), including the
  patch applied to the real current Mellow `index.js`.
- Real Baileys 7.0.0-rc14 run: a real multi-file session exported to `RF~` and imported on a
  "new server" loads identical creds and app-state keys. A corrupted creds.json is
  restored from snapshot with creds and pre-keys intact.
- Not run against a live WhatsApp account (pairing code, live logout).
