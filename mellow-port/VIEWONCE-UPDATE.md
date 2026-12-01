# View-once text update (WhatsApp, Nov 2026)

WhatsApp now lets people send **text** as view-once (before it was only photos,
videos and voice notes). This update teaches the bot to read, reveal, capture
and send view-once text.

## Install

1. Stop the OptikLink server.
2. Extract `nexus-powerpack.zip` into `/home/container/mellow-md/`, overwriting
   matching files. Keep `config.env`, `session/` and the database files.
3. Start the server. The boot log should say
   `[RF] hooks attached — scheduler + live msg-cache + antiword + view-once capture + brand scrub`.

No new keys or packages are needed.

## Commands (owner only)

| Command | What it does |
|---|---|
| `.vv` (reply to a view-once) | Reveals it here. Now works for view-once **text** too, as well as photos, videos and voice notes. |
| `.vv me` | Sends it to your own DM instead. |
| `.vo <text>` | Sends `<text>` as a view-once text in this chat and deletes your `.vo` command, so only the view-once is left. Aliases `.votext`, `.once`. |
| `.vo` (reply to a text) | Re-sends the replied text as view-once. |
| `.vo to <number> <text>` | Sends a view-once text to another number (country code, no leading 0). |
| `.antivo on` / `off` | Auto-saves every view-once that arrives in this chat into your DM, as it arrives. Aliases `.antiviewonce`, `.avo`. |
| `.antivo global on` / `off` | Same for every chat. |
| `.antivo mode all` / `text` | Capture text + photos/videos/voice (default) or text only. |
| `.antivo` | Shows the current settings. |

NEXUS understands it too: reply to a view-once and say *"nexus open this"*, or
*"nexus send Tunde 'meet at 6' as view once"* (its `send_message` tool has a
`view_once` option).

## How it behaves

- Captured and revealed copies go **only to your DM**, never back to the chat.
- When you reply to a view-once text, WhatsApp often removes the text from the
  quoted copy. `.vv` then falls back to the bot's live message cache, which only
  works if the bot was online when the message arrived. If it wasn't, `.vv` says
  so. Turning on `.antivo` is the reliable way to keep them.
- Each message is captured once, even if WhatsApp delivers it twice.
- Media over 50 MB is not downloaded; you get a note instead.
- Your own view-once messages and status updates are never captured.

## If sent view-once texts show as "unsupported" on phones

The exact wrapper WhatsApp's own apps use for view-once text is not public. The
bot sends `viewOnceMessageV2` with the inner `viewOnce` flag set. If recipients
see an unsupported message, set one of these in `config.env` and restart:

```
VIEWONCE_TEXT_WRAPPER=v1    # viewOnceMessage
VIEWONCE_TEXT_WRAPPER=ext   # viewOnceMessageV2Extension
VIEWONCE_TEXT_WRAPPER=none  # flag only, no wrapper
```

Set `VO_KEEP_COMMAND=1` if you want `.vo` to leave your command message in the chat.

## Sound stickers: not included

WhatsApp's sound stickers have no field in the WhatsApp protocol definitions
Baileys ships with (checked 7.0.0-rc14 and GitHub `master`, 1 Dec 2026). The bot
cannot send them, and an incoming one decodes without its sound. Support can be
added once Baileys updates its protocol file.

## Verification

`node --experimental-vm-modules --test mellow-port/tests/*.test.mjs` → 42/42
pass (9 new view-once tests). A view-once text built by the bot was encoded and
decoded with the real Baileys 7.0.0-rc14 protobuf in all four wrapper modes, and
the text and `viewOnce` flag survived each time. Not tested against a live WhatsApp
account: whether phones render the sent message, and whether linked devices receive
the text of view-once messages, still need a live check.
