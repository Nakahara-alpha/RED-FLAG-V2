import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, makeWat, makeNextOccurrence } from './support.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const wat = makeWat();
const nextOccurrence = makeNextOccurrence(wat);
const NOW = Date.UTC(2026, 11, 1, 16, 40); // Tue 1 Dec 2026, 17:40 WAT
const fmt = (ts) => wat(ts).format('YYYY-MM-DD HH:mm');
const clock = (s) => {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(String(s || '').trim());
  if (!m) return null;
  let hh = +m[1]; const mm = m[2] ? +m[2] : 0;
  if (m[3]?.toLowerCase() === 'pm' && hh < 12) hh += 12;
  if (m[3]?.toLowerCase() === 'am' && hh === 12) hh = 0;
  return hh > 23 || mm > 59 ? null : { hh, mm };
};
const helperStub = (sent) => ({
  wat, PREFIX: () => '.',
  async reply(_s, _m, c) { sent.push(typeof c === 'string' ? c : c.text); },
  parseClockTime: clock,
  parseDuration: (s) => { let ms = 0, ok = false; for (const m of String(s).matchAll(/(\d+)(d|h|m|s)/gi)) { ok = true; ms += +m[1] * { d: 864e5, h: 36e5, m: 6e4, s: 1e3 }[m[2].toLowerCase()]; } return ok ? ms : null; },
  parseWhen: (s) => { const t = /^(\d{1,2}):(\d{2})$/.exec(s || ''); if (!t) return null; let d = wat(NOW).hour(+t[1]).minute(+t[2]).second(0).millisecond(0); if (d.valueOf() <= NOW) d = d.add(1, 'day'); return d.valueOf(); },
  fmtDT: fmt, fmtDuration: (ms) => `${Math.round(ms / 60000)}m`,
  dmOwner: async () => {},
});

// ── .task ────────────────────────────────────────────────────────────────────
async function tasksModule() {
  const sent = [], added = [], cancelled = [];
  let tasks = [];
  const mod = await loadModule('rf/commands/tasks.js', {
    stubs: {
      '../lib/helpers.js': helperStub(sent),
      '../db/queries.js': {
        addNexusTask: (chat, at, instr, by, opts) => { added.push({ chat, at, instr, by, ...opts }); return 7; },
        listNexusTasks: () => tasks, cancelNexusTask: (id) => (cancelled.push(id), id === 7 ? 1 : 0),
        getNexusTask: (id) => tasks.find((t) => t.id === id),
      },
      './productivity.js': { nextOccurrence },
      '../services/task-runner.js': { describeSchedule: () => 'daily' },
    },
    globals: { Date: class extends Date { static now() { return NOW; } } },
  });
  return { mod, sent, added, cancelled, setTasks: (t) => { tasks = t; } };
}

test('repeat / one-off phrases parse to the right schedule', async () => {
  const { mod } = await tasksModule();
  const r = (s) => plain(mod.parseRepeat(s.split(' ')));
  assert.deepEqual(r('daily 9am'), { schedule: { type: 'daily', hh: 9, mm: 0 }, label: 'daily at 09:00', used: 2 });
  assert.deepEqual(r('every day 21:30').schedule, { type: 'daily', hh: 21, mm: 30 });
  assert.deepEqual(r('mondays 8am'), { schedule: { type: 'weekly', dow: 1, hh: 8, mm: 0 }, label: 'every monday at 08:00', used: 2 });
  assert.deepEqual(r('every fri 6pm').schedule, { type: 'weekly', dow: 5, hh: 18, mm: 0 });
  assert.deepEqual(r('every 2h').schedule, { type: 'interval', ms: 7200000 });
  assert.equal(r('hourly').label, 'hourly');
  assert.equal(mod.parseRepeat(['daily', 'whenever']), null);
  assert.equal(fmt(mod.parseOnce(['in', '2h'], NOW).runAt), '2026-12-01 19:40');
  assert.equal(fmt(mod.parseOnce(['tomorrow', '9am'], NOW).runAt), '2026-12-02 09:00');
  assert.equal(fmt(mod.parseOnce(['at', '18:30'], NOW).runAt), '2026-12-01 18:30');
  assert.equal(fmt(mod.parseOnce(['at', '9am'], NOW).runAt), '2026-12-02 09:00'); // already past today → tomorrow
});

test('.task creates command and NEXUS tasks, with guard rails', async () => {
  const h = await tasksModule();
  const run = (args) => h.mod.handleTask({}, { key: { remoteJid: 'g@g.us', fromMe: true } }, args, { chatID: 'g@g.us' }, { commandExists: async (n) => n !== 'nope' });
  await run(['daily', '9am', 'airing']);
  assert.deepEqual(plain(h.added[0]), { chat: 'g@g.us', at: Date.UTC(2026, 11, 2, 8, 0), instr: 'airing', by: 'owner', kind: 'command', schedule: { type: 'daily', hh: 9, mm: 0 }, label: 'daily at 09:00' });
  assert.match(h.sent[0], /Task \*#7\* set — \*\.airing\* daily at 09:00 in this chat\.\nFirst run: 2026-12-02 09:00/);
  await run(['daily', '8am', 'ask', 'hype', 'me', 'up']);
  assert.equal(h.added[1].kind, 'nexus');
  assert.equal(h.added[1].instr, 'hype me up');
  await run(['every', '5m', 'ping']);
  assert.match(h.sent.at(-1), /too often — the minimum is every 15m/);
  await run(['every', '30m', 'ask', 'x']);
  assert.match(h.sent.at(-1), /minimum is every 60m/);
  await run(['daily', '9am', 'session']);
  assert.match(h.sent.at(-1), /can't be scheduled/);
  await run(['daily', '9am', 'nope']);
  assert.match(h.sent.at(-1), /There's no \*\.nope\* command/);
  await run(['someday', 'airing']);
  assert.match(h.sent.at(-1), /couldn't read when/);
  assert.equal(h.added.length, 2);
});

test('.task list / stop / run', async () => {
  const h = await tasksModule();
  const ran = [];
  h.setTasks([{ id: 7, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', label: 'daily at 09:00', run_at: Date.UTC(2026, 11, 2, 8, 0), status: 'pending' }]);
  const run = (args) => h.mod.handleTask({}, { key: { remoteJid: 'g@g.us', fromMe: true } }, args, { chatID: 'g@g.us' }, { runNow: async (t) => ran.push(t.id) });
  await run(['list']);
  assert.match(h.sent[0], /\*#7\* `\.airing` — daily at 09:00 · next 2026-12-02 09:00/);
  await run(['run', '7']);
  assert.deepEqual(plain(ran), [7]);
  await run(['stop', '7']);
  assert.match(h.sent.at(-1), /Task #7 stopped/);
  await run(['stop', '9']);
  assert.match(h.sent.at(-1), /No active task #9/);
});

// ── the runner ───────────────────────────────────────────────────────────────
async function runnerModule() {
  return loadModule('rf/services/task-runner.js', {
    stubs: {
      '../commands/productivity.js': { nextOccurrence },
      '../db/queries.js': { dueNexusTasks: () => [], markNexusTask() {}, rescheduleNexusTask() {}, requeueNexusTask() {} },
      '../lib/helpers.js': { fmtDT: fmt, dmOwner: async () => {}, wat },
    },
  });
}

test('runner: one-shots fire once; repeats move to the next slot first; a slot missed today still runs late', async () => {
  const R = await runnerModule();
  const marked = [], moved = [], ranCmd = [], ranAi = [];
  const tasks = [
    { id: 1, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', run_at: NOW - 60000, schedule: JSON.stringify({ type: 'daily', hh: 17, mm: 39 }) },
    { id: 2, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', run_at: NOW - 3 * 3600000, schedule: JSON.stringify({ type: 'daily', hh: 14, mm: 40 }) },
    { id: 3, chat_id: 'me@s.whatsapp.net', kind: null, instruction: 'pep talk', run_at: NOW - 1000, schedule: null },
    { id: 4, chat_id: 'g@g.us', kind: 'command', instruction: 'ping', run_at: NOW - 5 * 3600000, schedule: JSON.stringify({ type: 'interval', ms: 3600000 }) },
    // offline since yesterday 20:00; today's 20:00 hasn't come yet → yesterday's is dropped
    { id: 5, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', run_at: Date.UTC(2026, 10, 30, 19, 0), schedule: JSON.stringify({ type: 'daily', hh: 20, mm: 0 }) },
    // offline for two days across today's 09:00 → today's goes out late, once
    { id: 6, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', run_at: Date.UTC(2026, 10, 29, 8, 0), schedule: JSON.stringify({ type: 'daily', hh: 9, mm: 0 }) },
    // weekly Monday slot missed yesterday → dropped
    { id: 7, chat_id: 'g@g.us', kind: 'command', instruction: 'news', run_at: Date.UTC(2026, 10, 30, 7, 0), schedule: JSON.stringify({ type: 'weekly', dow: 1, hh: 8, mm: 0 }) },
  ];
  const ran = await R.fireDueTasks({}, NOW, {
    due: () => tasks, mark: (id, st) => marked.push([id, st]), reschedule: (id, at) => moved.push([id, fmt(at)]),
    runCommand: async (_s, t) => ranCmd.push(t.id), runNexus: async (_s, t) => ranAi.push(t.id),
  });
  assert.deepEqual(plain(moved), [[1, '2026-12-02 17:39'], [2, '2026-12-02 14:40'], [4, '2026-12-01 18:40'],
    [5, '2026-12-01 20:00'], [6, '2026-12-02 09:00'], [7, '2026-12-07 08:00']]);
  assert.deepEqual(plain(marked), [[3, 'fired']]);
  assert.deepEqual(plain(ranCmd), [1, 2, 4, 6]); // #2 missed by 3h → still today → posted late; #5/#7 were earlier days
  assert.deepEqual(plain(ranAi), [3]);
  assert.deepEqual(plain(ran), [1, 2, 3, 4, 6]);
  // A 23:59 slot caught just after midnight still counts.
  const late = Date.UTC(2026, 11, 1, 23, 4); // 00:04 WAT on the 2nd
  assert.equal(R.stillDueToday({ type: 'daily', hh: 23, mm: 59 }, Date.UTC(2026, 11, 1, 22, 59), late), true);
  assert.equal(R.stillDueToday({ type: 'daily', hh: 23, mm: 0 }, Date.UTC(2026, 11, 1, 22, 0), late), false);
  assert.equal(R.stillDueToday({ type: 'interval', ms: 3600000 }, 0, late), true);
});

test('runner: a failing command task tells the owner how to stop it', async () => {
  const R = await runnerModule();
  const notes = [];
  await R.fireDueTasks({}, NOW, {
    due: () => [{ id: 9, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', run_at: NOW, schedule: null }],
    mark() {}, reschedule() {}, runCommand: async () => { throw new Error('"airing" refused: AniList is down'); }, notifyOwner: async (t) => notes.push(t),
  });
  assert.match(notes[0], /Scheduled task \*#9\* \(`airing` in a group\) failed: "airing" refused: AniList is down\n_Stop it with \.task stop 9_/);
  assert.equal(R.describeSchedule({ type: 'weekly', dow: 1, hh: 8, mm: 0 }), 'every Mon at 08:00');
  assert.equal(R.describeSchedule({ type: 'interval', ms: 7200000 }), 'every 2h');
});

test('runner: a post lost to a dropped connection keeps its slot and is retried, but not forever', async () => {
  const R = await runnerModule();
  const T = { id: 4, chat_id: 'g@g.us', kind: 'command', instruction: 'airing', run_at: NOW - 60000, schedule: JSON.stringify({ type: 'daily', hh: 17, mm: 39 }) };
  const back = [], notes = [];
  let down = true;
  const deps = { due: () => [T], mark() {}, reschedule() {}, requeue: (id, at) => back.push([id, at]), notifyOwner: async (t) => notes.push(t),
    runCommand: async () => { if (down) throw Object.assign(new Error('WhatsApp was disconnected'), { unsent: true }); } };
  assert.deepEqual(plain(await R.fireDueTasks({}, NOW, deps)), []);
  assert.deepEqual(back, [[4, T.run_at]]);
  assert.equal(notes.length, 0);
  down = false;
  assert.deepEqual(plain(await R.fireDueTasks({}, NOW, deps)), [4]);
  assert.equal(back.length, 1);
  down = true;
  for (let i = 0; i < 7; i++) await R.fireDueTasks({}, NOW, deps);
  assert.ok(back.length < 8 && notes.length >= 1, 'gives up and tells the owner');
});

// ── .airing daily ────────────────────────────────────────────────────────────
async function dailyModule() {
  const sent = [], added = [], cancelled = [];
  let tasks = [];
  const noop = () => {};
  const mod = await loadModule('rf/commands/daily.js', {
    stubs: {
      '../lib/helpers.js': { ...helperStub(sent), naira: (n) => `₦${n}` },
      '../db/queries.js': {
        GLOBAL: 'global', getConfig: (_c, _k, d) => d, setConfig: noop, isToggled: () => false,
        addExpense: noop, expensesSince: () => [], addHabit: noop, listHabits: () => [], removeHabit: noop,
        addTrackedAnime: noop, listTrackedAnime: () => [], removeTrackedAnime: noop,
        addNexusTask: (chat, at, instr, by, opts) => { added.push({ chat, at, instr, by, ...opts }); return 12; },
        listNexusTasks: () => tasks, cancelChatCommandTasks: (chat, cmd) => (cancelled.push([chat, cmd]), 1),
      },
      // the stub lives outside the module's fake clock, so pin its default "now" too
      './productivity.js': { nextOccurrence: (schedule, from = NOW) => nextOccurrence(schedule, from) },
      '../services/scheduler.js': { buildDigest: async () => '' },
      '../services/anime.js': { searchAnime: async () => null, airingBetween: async () => [] },
    },
    globals: { Date: class extends Date { static now() { return NOW; } } },
  });
  const airing = mod.commands.find((c) => c.name === 'airing').execute;
  return { airing, sent, added, cancelled, setTasks: (t) => { tasks = t; } };
}

test('.airing daily 9am drops the list in this group every day; off stops it', async () => {
  const h = await dailyModule();
  const msg = { key: { remoteJid: 'anime@g.us', fromMe: true } };
  await h.airing({}, msg, ['daily', '9am']);
  assert.deepEqual(plain(h.cancelled[0]), ['anime@g.us', 'airing']); // replaces any earlier daily list
  assert.deepEqual(plain(h.added[0]), { chat: 'anime@g.us', at: Date.UTC(2026, 11, 2, 8, 0), instr: 'airing', by: 'owner', kind: 'command', schedule: { type: 'daily', hh: 9, mm: 0 }, label: 'daily at 09:00' });
  assert.match(h.sent[0], /today's airing list will drop here \*daily at 09:00\* WAT\.\nFirst one: 2026-12-02 09:00 · task #12/);
  await h.airing({}, msg, ['daily', '8:30pm', 'all']);
  assert.equal(h.added[1].instr, 'airing all');
  assert.equal(h.added[1].label, 'daily at 20:30');
  h.setTasks([{ kind: 'command', instruction: 'airing all', label: 'daily at 20:30', run_at: Date.UTC(2026, 11, 1, 19, 30) }]);
  await h.airing({}, msg, ['daily']);
  assert.match(h.sent.at(-1), /drops here daily at 20:30 \(next 2026-12-01 20:30\)/);
  await h.airing({}, msg, ['daily', 'off']);
  assert.match(h.sent.at(-1), /Daily airing list stopped here/);
});
