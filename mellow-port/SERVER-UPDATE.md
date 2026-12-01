# Server recovery and voice-note transcription

This update is prepared locally; it has not been deployed to OptikLink.

## Install on the existing RED FLAG Mellow port

1. Stop the OptikLink server and download a backup of the files being replaced.
2. Upload `container-index.js` as `/home/container/index.js`, replacing the old
   launcher. Keep `BOT_JS_FILE=index.js`.
3. Extract `nexus-powerpack.zip` into `/home/container/mellow-md/`, overwriting
   matching code files. Its `lib`, `plugins` and `rf` folders belong directly
   inside `mellow-md`. The bundle also contains the launcher: that copy must be
   uploaded separately to `/home/container/index.js` as described in step 2.
4. Keep `config.env`, `session/`, and all database files. This is an update to an
   existing port, not a complete fresh installation. Do not upload this local
   staging folder's minimal `package.json` over Mellow's package manifest.
5. In `/home/container/mellow-md/config.env`, set `RF_DIAG=1` for diagnosis and
   add `GROQ_API_KEY` if missing. Keep your existing `SESSION_ID` for this update.
6. Start the server. Look for all patch markers reporting `applied`, then
   `[RF] handler reliability fix 11.05 active` and
   `[RF-HEALTH] recovery monitor armed (Baileys 7 compatible)`.

The launcher recovers missing Mellow base files without cloning into the occupied
directory, preserving existing files. See `LAUNCHER-RECOVERY.md` for details.

## Transcribe a voice note

Reply to a voice note or audio message with `.transcribe` or `.vn`. Your configured
prefix also works. The requested audio is sent to Groq Whisper for transcription;
Gemini/Claude keys do not substitute for `GROQ_API_KEY`. The command accepts up to
20 MiB, times out stalled downloads, reports key/quota errors, and splits long
transcripts into multiple replies. Other voice notes are not auto-transcribed.

## What changed for the bot going silent

- The old monitor checked `sock.ws.readyState`. Baileys 7 exposes `isOpen`, so
  that check skipped monitoring. The replacement supports both interfaces.
- Two failed socket probes during inactivity trigger a clean PM2 process
  restart using the saved session. A sustained event buffer blockage also
  triggers recovery. A quiet chat with successful probes does not restart.
- Successful query probes are not counted as incoming messages. They establish
  transport health, not proof that WhatsApp is delivering message events.
- Closing/replacing a socket cancels its monitor and pending restart, preventing
  old socket callbacks from terminating a replacement connection.
- Hook setup now occurs before the connection greeting can fail.
- The handler processes all batch entries, reads wrapped disappearing commands,
  and runs commands independently of reactions and message-cache downloads.
  Duplicate commands are claimed after permission checks.

These are verified code defects, not confirmation of the exact live-server
failure. No authentication credentials or live WhatsApp connection were tested.

## If commands stop again

With `RF_DIAG=1`, send `.ping` and keep the surrounding OptikLink console output
before restarting. Include `[RF-HEALTH]`, `[RF-IN]`, `[RF-DIAG]`, and `[RF] command`
lines; omit session IDs and API keys. Command arguments are not logged by the
new incoming-command trace. Turn diagnostics off after investigation by setting
`RF_DIAG=0` and restarting.

- `connection=close status=401`: WhatsApp logged the device out. Check Linked
  devices; recovery cannot restore revoked credentials.
- `connection=close status=440`: the connection was replaced. Check for another
  running bot using the same linked session.
- Query probes pass but no incoming trace appears after `.ping`: the transport
  responds, but this does not confirm message delivery. Keep those logs for the
  next investigation rather than assuming a new session ID is the solution.
- Incoming/command traces appear: inspect the permission or command error lines
  that follow. This points to dispatch or execution rather than transport.

Local tests mock WhatsApp, Groq, Git, installation, and PM2. They cover launcher
recovery/preservation, socket timeouts/replacement/buffering, batch/wrapped
commands, reaction/cache failures, replay deduplication, transcription limits
and errors, and idempotent patching. A separate compatibility check applied the
patches to the current public Mellow upstream source.

```sh
node --experimental-vm-modules --test mellow-port/tests/*.test.mjs
```
