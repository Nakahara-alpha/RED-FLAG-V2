# "Online but doesn't see my commands": fixed at the root, repaired automatically

## The real cause (found 2 Dec from your console)
Your console showed a burst of messages after each restart, all tagged `append` (the label for old history), and then nothing. Your new commands never arrived.

After every connect, WhatsApp first hands a device what it missed. Once the device has caught up, WhatsApp switches it to live messages.
- Baileys, the WhatsApp library Mellow uses, asks for one batch of 100 missed items and never asks for the next.
- With more than 100 waiting, which busy groups reach after any short outage, the bot never caught up. New messages queued behind the backlog, and a restart repeated the same thing.
- A new session "fixed" it only because a brand-new device has nothing to catch up on.

**Fix** (`rf/services/offline-sync.js`):
- The bot no longer makes that one-off request. whatsmeow, a widely used Go WhatsApp library, never makes it either, and WhatsApp then sends the whole backlog by itself.
- If WhatsApp still waits to be asked, the bot keeps asking for the next batch until it's told it's caught up.
- Messages sent in the last 3 minutes count as live even while they're still tagged `append`, from anyone.

The console now shows the catch-up:
`[RF-SYNC] WhatsApp is holding 340 missed item(s)…` then `[RF-SYNC] caught up: 340 item(s) in 12s — live messages from now on`.
With `RF_DIAG=1`, each `[RF-IN]` line also shows the message's age.

## Also fixed earlier: keys emptied by a full disk
Every day or two the bot stayed online and scheduled posts still went out, but your commands got no answer. Only a new SESSION_ID fixed it.

Sending a message only needs the other person's keys, and the bot can always fetch those again. Reading a message needs the encryption session your phone built with this linked device. Baileys (the WhatsApp library Mellow uses) saves those keys by emptying each key file and then writing it. When the disk was full, or the panel killed the bot mid-write (RAM was at its 1 GB limit), a key file was left empty or half-written.

After that, every message from your phone arrived as something the bot couldn't decrypt (the "Bad MAC" errors in the log), and Mellow never saw it. The full disk and the 1.5-day rhythm are the same problem.

## What changed
1. **Keys can't be emptied any more** (`rf/lib/auth-state.js`):
   - Every key is written to a temp file and then swapped in, so a file is always either the old version or the new one.
   - If the disk is full, the newest keys stay in memory, the bot keeps reading with them, frees space (janitor), and saves them as soon as it can.
   - It uses the same files and format as before, so nothing needs re-linking to switch.
2. **A watchdog for your messages** (`rf/services/decrypt-watch.js`). If 3 messages in a row from your own phone can't be decrypted, it repairs in steps:
   - **Repair the keys.** It saves pending keys, frees disk if needed, resets the broken session, and builds a fresh one with your phone right away. Your phone switches to it on the bot's next message. It also checks the keys stored on WhatsApp's side. You get one DM saying what was missed: *resend your last command*.
   - **Restart.** If it's still failing 3+ minutes later, PM2 restarts the bot with the keys reloaded. It won't restart if keys only exist in memory (disk full); it tells you instead.
   - **Re-link by code.** If it still fails after that restart, it DMs you an 8-character code, which you enter under **Linked devices → Link a device → Link with phone number instead**.
     - It builds the new link on the side and only switches once WhatsApp confirms it. Then it removes the old device from your Linked devices and restarts into the new one. No SESSION_ID, no panel.
     - If you don't enter the code, nothing changes. Restart it from the panel to get a fresh code.
     - With `RF_AUTO_RELINK=0` it only tells you how to re-link.
3. **Commands**
   - `.session` now shows "Reading your messages: ✅ fine" (or what's failing and which repair step ran), plus any keys not yet saved.
   - `.session repair` runs the repair step now.
   - `.session relink` moves you to a fresh link by code whenever you want.

## Install
1. Extract `nexus-powerpack.zip` into `/home/container/mellow-md/`.
   - Keep your config.env, session, data and the rf/db folder.
   - No new SESSION_ID is needed.
2. Restart.
3. The launcher (`/home/container/index.js`, from earlier updates) re-applies the patches on every boot. Check the console for these lines:
   - `[RF-PATCH] ✓ RF-PATCH:auth-state (index.js) — applied`: the new key storage is on.
   - `[RF-SESSION] using the saved session for +…`: your current link is still used.

If the new storage ever fails to load, Mellow's own storage is used instead.

## Automatic restarts (no phone needed)
A bot can't make a new link by itself, because WhatsApp makes your phone approve every linked device (QR or code). What it does on its own:
- **Every 12 hours** it restarts at a quiet moment (nobody has messaged it for 5 minutes).
- **If nothing at all comes in for 90 minutes** between 08:00 and 23:00, it restarts (at most every 3 hours).
- A restart takes about 15 seconds and keeps the same link. Messages sent meanwhile arrive after.
- You don't get the "connected" DM after these automatic restarts.
- To change it, set `RF_AUTO_RESTART_HOURS` (0 = off) and `RF_DEAF_MINUTES` (0 = off).

## When it can't hear you at all
Instead of making a new session ID:
1. In the panel, open **File Manager** and create an empty file named **RELINK** inside `mellow-md`.
2. Restart.
3. The bot DMs you an 8-character code; enter it under **Linked devices → Link a device → Link with phone number instead**.

It switches to the new link by itself. The file is removed so it only happens once. `.session relink` does the same when it can hear you.

## If it happens again
- The log shows `[RF-DECRYPT]` lines (what failed and what it did) and `[RF-SESSION]` lines (keys that couldn't be saved).
- Run `.clean` to see what's using the disk.
- Two bots on one session also break keys, and the guard already stands down if it sees that ("connection replaced").

Tests: real Baileys rc14 reads and writes the new key files identically, and the watchdog sees failures through Baileys' real decrypt path. Not run against live WhatsApp.
