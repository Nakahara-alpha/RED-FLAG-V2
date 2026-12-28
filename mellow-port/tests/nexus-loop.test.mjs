// NEXUS agent loop on Claude: the final, tools-off round must keep the tool
// definitions (the history holds tool_use blocks) and forbid new calls with
// tool_choice none; a failing final call falls back to text already written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadModule, makeWat, makeNextOccurrence } from './support.mjs';

const noop = () => {};
const list = () => [];

async function loadNexus({ claudeComplete, env = {}, fetchHeadlines = async () => [], queriesOver = {} }) {
  const helperNames = ['reply', 'wat', 'parseWhen', 'fmtDT', 'fetchBuffer', 'fetchJson', 'groupMeta', 'botIsAdmin', 'jidNum', 'mentionTag', 'ownerJid', 'PREFIX', 'quotedInfo', 'downloadQuoted', 'contentTypeOf', 'unwrapMessage', 'isViewOnce', 'resolvePhoneJid'];
  const helpers = Object.fromEntries(helperNames.map((n) => [n, noop]));
  const realWat = makeWat();
  Object.assign(helpers, {
    wat: (ts) => Object.assign(realWat(ts), { format: () => 'Tue 1 Dec 2026, 17:40' }), PREFIX: () => '.', jidNum: (j) => String(j || '').split('@')[0],
    fmtDT: (ts) => new Date(ts).toISOString().slice(0, 16), ownerJid: () => 'owner@s.whatsapp.net',
    parseClockTime: (t) => { const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(String(t || '')); if (!m) return null; let hh = +m[1]; if (m[3]?.toLowerCase() === 'pm' && hh < 12) hh += 12; return { hh, mm: m[2] ? +m[2] : 0 }; },
    parseDuration: (t) => { const m = /^(\d+)(h|m)$/i.exec(String(t || '')); return m ? +m[1] * (m[2].toLowerCase() === 'h' ? 3600000 : 60000) : null; },
    parseWhen: () => null, fmtDuration: () => '',
  });
  const nextOccurrence = makeNextOccurrence(realWat);
  const queryNames = ['addReminder', 'addDeadline', 'addTimetable', 'addNote', 'addIdea', 'addTodo', 'addExpense', 'addBirthday', 'addReadLater', 'addTrackedAnime', 'addRecurring', 'addHabit', 'listDeadlines', 'listTodos', 'timetableForDay', 'listReminders', 'expensesSince', 'listTrackedAnime', 'activeSince', 'statsTrackingSince', 'ownerLastActivity', 'ownerActivityByChat', 'oldestCachedMsg', 'addNexusTurn', 'recentNexusTurns', 'trimNexusHistory', 'countNexusTurns', 'newNexusTurnsSince', 'getNexusSummary', 'setNexusSummary', 'searchCachedMsgs', 'addNexusMemory', 'listNexusMemory', 'addNexusTask', 'listNexusTasks', 'cancelNexusTask', 'listOwnerContacts', 'saveOwnerContact', 'deleteOwnerContact', 'getNexusTask'];
  const queries = { ...Object.fromEntries(queryNames.map((n) => [n, /^(list|recent|newNexus|timetable|expenses|active|ownerA|search)/.test(n) ? list : noop])), ...queriesOver };
  const logs = [];
  const mod = await loadModule('rf/services/nexus.js', {
    stubs: {
      '../lib/helpers.js': helpers,
      '../lib/sudo-guard.js': { sudoBlocked: () => false },
      '../commands/productivity.js': { nextOccurrence },
      './productivity.js': { nextOccurrence },
      '../services/task-runner.js': { describeSchedule: () => 'daily' },
      '../commands/news.js': { fetchHeadlines },
      '../commands/menu.js': { searchCommands: () => [{ name: 'ping', desc: 'Latency', usage: 'ping', example: 'ping' }], refreshRegistry: async () => [] },
      '../commands/viewonce.js': { sendViewOnceText: noop, quotedViewOnceText: noop, resolveViewOnceMedia: noop, revealFailureText: noop },
      '../lib/viewonce.js': { formatRevealedText: noop, mediaPayload: noop },
      '../services/anime.js': { airingBetween: async () => [] },
      './wake-gate.js': { isConnectionError: () => false },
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


// ── smoother multi-tool flow ─────────────────────────────────────────────────
const say = (text) => ({ content: [{ type: 'text', text }] });
const uses = (...calls) => ({ content: calls.map(([name, input], i) => ({ type: 'tool_use', id: `u${i}${name}${JSON.stringify(input)}`, name, input })) });
function scripted(...turns) {
  let i = 0;
  return async () => turns[Math.min(i++, turns.length - 1)];
}

test('independent lookups in one round run in parallel; a repeated lookup is answered from the first result', async () => {
  let active = 0, maxActive = 0;
  const fetched = [];
  const fetchHeadlines = async (topic) => {
    fetched.push(topic); active++; maxActive = Math.max(maxActive, active);
    for (let i = 0; i < 5; i++) await null; // yield so a parallel call can start
    active--;
    return [{ title: `${topic} headline`, source: 'x' }];
  };
  const { mod } = await loadNexus({
    fetchHeadlines,
    claudeComplete: scripted(uses(['get_news', { topic: 'tech' }], ['get_news', { topic: 'sports' }]), uses(['get_news', { topic: 'tech' }]), say('Here you go.')),
  });
  const out = await mod.askNexus('news?', { chatId: 'c@s.whatsapp.net' });
  assert.equal(out.text, 'Here you go.');
  assert.equal(maxActive, 2);                             // both ran at once
  assert.deepEqual(JSON.parse(JSON.stringify(fetched)), ['tech', 'sports']); // the repeat didn't fetch again
});

test('send_update posts a short progress line (repeat refused, max 2); autopilot can only look things up', async () => {
  const sent = [];
  const sock = { user: { id: 'owner@s.whatsapp.net' }, sendMessage: async (jid, c) => { sent.push([jid, c.text]); } };
  const { mod } = await loadNexus({
    claudeComplete: scripted(uses(['send_update', { text: 'got the news, making stickers' }]), uses(['send_update', { text: 'got the news, making stickers' }]), say('All done.')),
  });
  const out = await mod.askNexus('big job', { chatId: 'c@s.whatsapp.net', sock, progress: {} });
  assert.equal(out.text, 'All done.');
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['c@s.whatsapp.net', '⚡ got the news, making stickers']]);

  const auto = await loadNexus({ claudeComplete: async () => say('x') });
  const ctx = { chatId: 'nexus-autopilot', autonomous: true, sock };
  assert.match((await auto.mod.getTool('send_update').run({ text: 'hi' }, ctx)).error, /autopilot/);
  assert.ok(auto.mod.AUTONOMOUS_TOOLS.has('get_news'));
  assert.ok(!auto.mod.AUTONOMOUS_TOOLS.has('run_command') && !auto.mod.AUTONOMOUS_TOOLS.has('send_message'));
});

test('autopilot turns are refused anything but read-only tools (without a freedom guard)', async () => {
  let toolResults = null;
  let n = 0;
  const claudeComplete = async (messages) => {
    n++;
    if (n === 1) return uses(['send_message', { to: '+2348000000000', text: 'hi' }], ['get_news', {}]);
    toolResults = JSON.parse(JSON.stringify(messages.at(-1).content));
    return say('SKIP');
  };
  const { mod } = await loadNexus({ claudeComplete, fetchHeadlines: async () => [{ title: 't', source: 's' }] });
  const out = await mod.askNexus('[AUTOPILOT CHECK-IN]', { chatId: 'owner@s.whatsapp.net', historyId: 'nexus-autopilot', autonomous: true, speaker: { role: 'owner' } });
  assert.equal(out.text, 'SKIP');
  const byTool = Object.fromEntries(toolResults.map((r) => [r.tool_use_id.replace(/^u\d/, '').replace(/\{.*$/, ''), r.content]));
  assert.match(byTool.send_message, /not on autopilot/);
  assert.match(byTool.get_news, /"ok":true/);

  // With a guard (freedom level), the guard decides.
  let seenGuard = [];
  const guarded = await loadNexus({ claudeComplete: scripted(uses(['add_todo', { task: 'x' }]), say('done')) });
  await guarded.mod.askNexus('[AUTOPILOT]', { chatId: 'owner@s.whatsapp.net', autonomous: true, speaker: { role: 'owner' },
    toolGuard: (name) => { seenGuard.push(name); return 'nope from guard'; } });
  assert.deepEqual(JSON.parse(JSON.stringify(seenGuard)), ['add_todo']);
});

test('schedule_action can repeat and can run a bot command directly', async () => {
  const added = [];
  const { mod } = await loadNexus({
    claudeComplete: async () => say('x'),
    queriesOver: { addNexusTask: (chat, at, instr, by, opts) => { added.push({ chat, instr, by, ...opts }); return 41; } },
  });
  const tool = mod.getTool('schedule_action');
  const r = await tool.run({ instruction: 'post the airing list', repeat: 'daily 9am', command: '.airing' }, { chatId: 'anime@g.us', speaker: { role: 'owner' } });
  assert.equal(r.ok, true);
  assert.match(r.summary, /scheduled #41 daily at 09:00 \(first .*\): run "\.airing"/);
  assert.deepEqual(JSON.parse(JSON.stringify(added[0])), { chat: 'anime@g.us', instr: 'airing', by: 'owner', kind: 'command', schedule: { type: 'daily', hh: 9, mm: 0 }, label: 'daily at 09:00' });
  assert.match((await tool.run({ instruction: 'x', repeat: 'every 10m' }, { chatId: 'c' })).error, /too often — minimum 1 hour/);
  assert.match((await tool.run({ instruction: 'x', repeat: 'daily 9am', command: 'session' }, { chatId: 'c' })).error, /can't be scheduled/);
  assert.match((await tool.run({ instruction: 'x', repeat: 'sometimes' }, { chatId: 'c' })).error, /couldn't read repeat/);
});

test('owner title: plain "supreme Red Flag" is restyled; the ordinary phrase is left alone', async () => {
  const { mod } = await loadNexus({ claudeComplete: async () => ({ content: [] }) });
  assert.equal(mod.fixOwnerTitle('Yes, my supreme Red Flag.'), 'Yes, my supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺.');
  assert.equal(mod.fixOwnerTitle('The Supreme RED FLAG has spoken'), 'The Supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 has spoken');
  assert.equal(mod.fixOwnerTitle('bow to the supreme redflag'), 'bow to the supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺');
  assert.equal(mod.fixOwnerTitle("that's a red flag ngl"), "that's a red flag ngl");
  assert.equal(mod.fixOwnerTitle('The Supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 is right'), 'The Supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 is right');
});

test('owner title: a final reply that drops the styling gets it back', async () => {
  const claudeComplete = async () => ({ content: [{ type: 'text', text: 'At your service, supreme Red Flag.' }] });
  const { mod } = await loadNexus({ claudeComplete, env: { ANTHROPIC_API_KEY: 'x', OWNER_NAME: 'The Supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺' } });
  const out = await mod.askNexus('hi', { chatId: 'c@s.whatsapp.net', speaker: { role: 'owner', name: 'me', jid: 'owner@s.whatsapp.net' } });
  assert.match(out.text, /supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺/);
});

test('a request answered by a song is not done again with the next request', async () => {
  const rows = [], seen = [];
  const claudeComplete = async (messages) => {
    const plainMessages = JSON.parse(JSON.stringify(messages));
    if (plainMessages.at(-1).content[0].type === 'text') seen.push(plainMessages);
    const last = plainMessages.at(-1).content[0];
    return last.type === 'text' ? { content: [{ type: 'tool_use', id: 't', name: 'get_commands', input: {} }] } : { content: [] };
  };
  const { mod } = await loadNexus({ claudeComplete, queriesOver: {
    addNexusTurn: (_c, role, content) => { rows.push({ role, content }); }, recentNexusTurns: () => rows.slice(),
  } });
  const snap = '[Recent messages in this chat, oldest first:\nOwner: hi\n]\n\n';
  await mod.askNexus(`${snap}play versatile`, { chatId: 'c@s.whatsapp.net' });
  assert.deepEqual(rows.map((r) => r.role), ['user', 'assistant']);
  assert.equal(rows[0].content, 'play versatile');
  await mod.askNexus(`${snap}mirage lyrics`, { chatId: 'c@s.whatsapp.net' });
  const second = seen.at(-1);
  assert.deepEqual(second.map((m) => m.role), ['user', 'assistant', 'user'], 'the old request is closed before the new one');
  assert.match(second.at(-1).content[0].text, /Recent messages[\s\S]*mirage lyrics$/, 'the live request still carries the chat');
});
