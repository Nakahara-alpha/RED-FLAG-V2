# Tic-tac-toe (.ttt)

A new RED FLAG plugin (`plugins/rf-ttt.js`, `rf/commands/ttt.js`, `rf/lib/ttt-engine.js`).
About 6 s after boot it replaces any older tic-tac-toe plugin installed with `.plugin`
(any command named `ttt`, `tictactoe`, `xo`, `tic` or `tictac`), so you don't need to
delete the old one. To remove it anyway: `.delplugin <name>`.

## Play
| Command | What happens |
|---|---|
| `.ttt @someone` (or reply to their message with `.ttt`) | challenge; they reply **accept** or **decline** (2 min), then a coin toss picks who starts |
| `.ttt open` | anyone in the chat types **join** (3 min) |
| `.ttt ai` / `.ttt ai easy · medium · hard · impossible` | you vs NEXUS (default hard) |
| `.ttt pvp` | in a DM: challenge the person you're chatting with |
| add `4` or `5` | 4×4 or 5×5 board, 4 in a row |
| add `second` | NEXUS makes the first move |

During a game, players just **send the square's number** (`5`), with no prefix. Numbers
from people who aren't playing are ignored, so the chat can carry on.
`.ttt board` re-shows it, `.ttt quit` resigns, and the owner can `.ttt end` any game.
After a game either player types **rematch** (3 min). Sides swap, so the other person starts.

## NEXUS levels
- **easy** — mostly random, sometimes takes a free win.
- **medium** — always wins/blocks, otherwise a shallow look-ahead or a guess.
- **hard** — always wins/blocks, best move with the odd human slip.
- **impossible** — perfect on 3×3 (tested against every possible game: never loses);
  strongest search on 4×4/5×5 (slowest move ~130 ms).

NEXUS answers in the same message as your move, with the occasional dry remark.

## Timeouts, stats
- 3 min per move (`TTT_TURN_MINUTES`), with a 1-minute warning, then the idle player loses.
- `.ttt stats [@someone]`: record vs players and vs NEXUS, across all chats.
- `.ttt top`: this chat's leaderboard (3 pts a win, 1 a draw).
  Stored in the bot's SQLite DB (`ttt_stats`).

## Notes
- Games live in memory: a restart ends any game in progress. Stats are kept.
- If commands are owner-only (public mode off), only you and sudo users can *start*
  games. Anyone you challenge can still accept, join and play, because those are plain
  messages.

Tests: 98/98 overall (10 for tic-tac-toe, including the perfect-play proof).
