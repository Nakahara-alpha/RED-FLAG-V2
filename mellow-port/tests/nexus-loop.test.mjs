// NEXUS agent loop on Claude: the final, tools-off round must keep the tool
// definitions (the history holds tool_use blocks) and forbid new calls with
// tool_choice none; a failing final call falls back to text already written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModule } from './support.mjs';

const noop = () => {};
const list = () => [];

async function loadNexus({ claudeComplete, env = {} }) {
  const helperNames = ['wat', 'parseWhen', 'fmtDT', 'fetchBuffer', 'fetchJson', 'groupMeta', 'botIsAdmin', 'jidNum', 'mentionTag', 'ownerJid', 'PREFIX', 'quotedInfo', 'downloadQuoted', 'contentTypeOf', 'unwrapMessage', 'isViewOnce', 'resolvePhoneJid'];
  const helpers = Object.fromEntries(helperNames.map((n) => [n, noop]));
  Object.assign(helpers, { wat: () => ({ format: () => 'Tue 1 Dec 2026, 17:40', hour: () => 17, day: () => 2 }), PREFIX: () => '.', jidNum: (j) => String(j || '').split('@')[0] });
  const queryNames = ['addReminder', 'addDeadline', 'addTimetable', 'addNote', 'addIdea', 'addTodo', 'addExpense', 'addBirthday', 'addReadLater', 'addTrackedAnime', 'addRecurring', 'addHabit', 'listDeadlines', 'listTodos', 'timetableForDay', 'listReminders', 'expensesSince', 'listTrackedAnime', 'activeSince', 'statsTrackingSince', 'ownerLastActivity', 'ownerActivityByChat', 'oldestCachedMsg', 'addNexusTurn', 'recentNexusTurns', 'trimNexusHistory', 'countNexusTurns', 'newNexusTurnsSince', 'getNexusSummary', 'setNexusSummary', 'searchCachedMsgs', 'addNexusMemory', 'listNexusMemory', 'addNexusTask', 'listNexusTasks', 'cancelNexusTask', 'listOwnerContacts', 'saveOwnerContact', 'deleteOwnerContact'];
  const queries = Object.fromEntries(queryNames.map((n) => [n, /^(list|recent|newNexus|timetable|expenses|active|ownerA|search)/.test(n) ? list : noop]));
  const logs = [];
  const mod = await loadModule('rf/services/nexus.js', {
    stubs: {
      '../lib/helpers.js': helpers,
      '../lib/sudo-guard.js': { sudoBlocked: () => false },
      '../commands/productivity.js': { nextOccurrence: noop },
      '../commands/news.js': { fetchHeadlines: async () => [] },
      '../commands/menu.js': { searchCommands: () => [{ name: 'ping', desc: 'Latency', usage: 'ping', example: 'ping' }], refreshRegistry: async () => [] },
      '../commands/viewonce.js': { sendViewOnceText: noop, quotedViewOnceText: noop, resolveViewOnceMedia: noop, revealFailureText: noop },
      '../lib/viewonce.js': { formatRevealedText: noop, mediaPayload: noop },
      '../services/anime.js': { airingBetween: async () => [] },
      './ai-client.js': {
        aiChat: async () => '', claudeComplete, claudeReady: () => true, currentClaudeModel: () => 'claude-opus-5-5', currentProvider: () => 'claude',
        geminiComplete: noop, geminiReady: () => false, providerLabel: () => 'Claude', providerNoKeyMessage: () => 'no key', CLAUDE_TIMEOUT_MS: 90000,
      },
      '../db/queries.js': queries,
      child_process: { execSync: noop }, fs: { default: fs }, path: { default: path }, url: { fileURLToPath },
    },
    globals: {
      setTimeout: (fn, ms) => ({ unref() {} }), clearTimeout: noop, URL, fetch: async () => { throw new Error('offline'); },
      process: { env: env, cwd: () => '/x' },
      console: { log: noop, warn: noop, error: (...a) => logs.push(a.join(' ')) },
    },
  });
  return { mod, logs };
}

const toolUse = (id) => ({ content: [{ type: 'text', text: 'Let me look at my commands first.' }, { type: 'tool_use', id, name: 'get_commands', input: {} }] });

test('Claude: after a tool-hungry turn, the final round keeps the tools and sets tool_choice none', async () => {
  const calls = [];
  const claudeComplete = async (messages, opts) => {
    calls.push({ tools: !!opts.tools, toolChoice: opts.toolChoice, timeoutMs: opts.timeoutMs, last: JSON.parse(JSON.stringify(messages.at(-1))) });
    if (opts.toolChoice?.type === 'none') return { content: [{ type: 'text', text: 'Here is something big I put together.' }] };
    return toolUse(`t${calls.length}`);
  };
  const { mod } = await loadNexus({ claudeComplete, env: { NEXUS_ROUNDS: '5' } });
  const out = await mod.askNexus('do something big', { chatId: 'c@s.whatsapp.net', speaker: { name: 'Owner', role: 'owner' } });
  assert.equal(out.text, 'Here is something big I put together.');
  assert.equal(calls.length, 5);
  assert.ok(calls.slice(0, 4).every((c) => c.tools && !c.toolChoice));
  assert.deepEqual(JSON.parse(JSON.stringify(calls[4].toolChoice)), { type: 'none' });
  assert.equal(calls[4].tools, true);              // definitions still sent for the tool_use history
  assert.ok(calls[0].timeoutMs >= 120000);         // Opus gets at least 2 minutes per call
});

test('Claude: if the final call fails, the text NEXUS already wrote is sent instead of "came back empty"', async () => {
  let n = 0;
  const claudeComplete = async (_m, opts) => {
    n++;
    if (opts.toolChoice) { const e = new Error('claude: request timed out'); throw e; }
    return toolUse(`t${n}`);
  };
  const { mod, logs } = await loadNexus({ claudeComplete, env: { NEXUS_ROUNDS: '4' } });
  const out = await mod.askNexus('do something big', { chatId: 'c@s.whatsapp.net' });
  assert.equal(out.text, 'Let me look at my commands first.');
  assert.doesNotMatch(out.text, /came back empty/);
  assert.match(logs.join('\n'), /NEXUS turn ended without a final answer: rounds=4 .*error=claude: request timed out/);
});

test('Claude: an account that rejects tool_choice still gets a text answer', async () => {
  let n = 0;
  const claudeComplete = async (_m, opts) => {
    n++;
    if (opts.toolChoice) { const e = new Error('claude 400: tool_choice none not supported'); e.status = 400; e.body = 'tool_choice: none not supported'; throw e; }
    if (n >= 4) return { content: [{ type: 'text', text: 'Done thinking.' }, { type: 'tool_use', id: 'late', name: 'get_commands', input: {} }] };
    return toolUse(`t${n}`);
  };
  const { mod } = await loadNexus({ claudeComplete, env: { NEXUS_ROUNDS: '3' } });
  const out = await mod.askNexus('x', { chatId: 'c@s.whatsapp.net' });
  assert.equal(out.text, 'Done thinking.');      // the late tool call on the final round is ignored
});
