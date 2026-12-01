# Call block: calls from chosen chats end by themselves

The bot is a linked device on your number, so it sees every incoming call. When the caller is on your list, it declines the call as it rings. Declining on one device ends the call on all of them: your phone stops ringing and the caller sees the call declined. They can still text you. Use `.block` if you want them blocked completely.

| Command | Does |
|---|---|
| `.callblock` in someone's chat | block their calls |
| `.callblock @user` · reply with `.callblock` · `.callblock 2348012345678` | block that person |
| `.callblock group` (in a group) | decline group calls started in that group |
| `.callblock list` | who's blocked and how many calls each |
| `.callblock off 2` · `.callblock off @user` · `.callblock off` in their chat | let them call again |
| `.callblock all on` / `off` | decline every call (do-not-disturb) |
| `.callblock msg I can't take calls, text me` · `msg off` | auto-reply to a declined caller (at most once every 10 min each) |
| `.callblock notify off` / `on` | the note to you when a call is declined (default on, at most hourly per caller) |

- **Covers:** voice and video calls, and group calls they start.
- **Matching:** a person is matched by phone number and by LID, so chats WhatsApp addresses by LID still match.
- **Who can use it:** owner only (blocked for sudo and for NEXUS on autopilot). You can also just tell NEXUS "stop X from calling me".
- **Nightly do-not-disturb:** `.task daily 23:00 callblock all on` and `.task daily 7am callblock all off`.
- **Aliases:** `.blockcall`, `.anticall`, `.nocall`.

Not tested against live WhatsApp.
