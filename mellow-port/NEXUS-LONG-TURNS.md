# NEXUS: big requests no longer "come back empty"

**What happened.** On the final round NEXUS takes its tools away so the model has to
answer in text. On Claude the history then still contained tool_use blocks with no
tool definitions, so the final request failed. The rescue then ignored the text NEXUS
had already written and replied "🤔 That one came back empty". Big open-ended asks
("do something big") chain the most tool calls, and Opus is the slowest model, so they
hit this every time.

**Fixes**
- Final round keeps the tool definitions and forbids new calls (Claude
  `tool_choice: none`; Gemini function-calling mode `NONE`). If an account rejects
  tool_choice, the call is repeated without it and any new tool call is ignored.
- If the final call still fails, NEXUS sends the text it had already written. If
  there's none, it says it ran out of time or errored. The console logs one line:
  `[RF] NEXUS turn ended without a final answer: rounds=… tools_ok=… error=…`.
- Claude calls use the Claude timeout (`CLAUDE_TIMEOUT_MS`, 90 s), and **at least 2 min
  on Opus**. A timed-out call is retried once instead of twice.
- More room for big jobs: **12 rounds** (`NEXUS_ROUNDS`, 4-20) inside a **4-minute
  turn budget** (`NEXUS_TURN_BUDGET_MS`). At 75% of the budget the next round is the
  final one, with a note to tell you what got done and what's left.
- After **30 s** (`NEXUS_PROGRESS_MS`) with nothing in the chat yet it says "⚡ Still
  working on it." If the answer is ready within 20 s of that, the note is edited into it.

Tests: `tests/nexus-loop.test.mjs` loads the real `rf/services/nexus.js` with a
scripted Claude. It checks the final round (tools kept, tool_choice none, Opus
timeout), the rescue when the final call times out, and accounts that reject
tool_choice. Not run against the live Anthropic API.
