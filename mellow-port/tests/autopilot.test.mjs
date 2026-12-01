import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, makeWat } from './support.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const wat = makeWat();
const NOW = Date.UTC(2026, 11, 1, 16, 40); // Tue 1 Dec 2026, 17:40 WAT
const H = 3600000;
const fmt = (ts) => wat(ts).format('YYYY-MM-DD HH:mm');
const noop = () => {};

async function autopilot() {
  return loadModule('rf/services/autopilot.js', {
    stubs: {
      '../db/queries.js': {
        GLOBAL: 'global', getConfig: (_c, _k, d) => d, setConfig: noop, getDb: () => { throw new Error('no db in tests'); },
        listDeadlines: () => [], listTodos: () => [], timetableForDay: () => [], listTrackedAnime: () => [],
        listMonitors: () => [], listBirthdays: () => [], addNexusTurn: noop,
      },
      '../lib/helpers.js': {
        wat, fmtDT: fmt, fmtDuration: (ms) => `${Math.round(ms / 60000)}m`,
        jidNum: (j) => String(j || '').split('@')[0].split(':')[0], ownerJid: () => '2340000000000@s.whatsapp.net',
        dmOwner: async () => {}, groupMeta: async () => ({ subject: 'Anime Hub' }),
      },
    },
    globals: { process: { env: { OWNER_NUMBER: '2340000000000' } } },
  });
}
const sock = { user: { id: '2340000000000:3@s.whatsapp.net', lid: '99887766@lid' } };

test('snapshot: what is new, most urgent first, each thing only once', async () => {
  const A = await autopilot();
  const deps = {
    seen: new Set(['w:old']),
    listDeadlines: () => [{ id: 1, course: 'CSC201', task: 'assignment 3', due_at: NOW + 15 * H }, { id: 2, course: 'MTH', task: 'far away', due_at: NOW + 72 * H }],
    timetableForDay: (dow) => (dow === 2 ? [{ id: 5, course: 'GST101', start: '16:00' }, { id: 6, course: 'PHY102', start: '19:00', location: 'LT2' }] : []),
    listMonitors: () => [{ id: 3, name: 'my site', last_status: 'down', last_detail: 'HTTP 502', last_change: NOW - H }],
    waitingDms: () => [{ msg_id: 'old', push_name: 'Ade', content: 'seen' }, { msg_id: 'w1', chat_id: '2348011111111@s.whatsapp.net', push_name: 'Tolu', content: 'you coming tonight?', ts: NOW - 2 * H }],
    mentionsOf: (_now, digits) => (digits.includes('99887766') ? [{ msg_id: 'm1', chat_id: 'x@g.us', push_name: 'Kemi', content: '@99887766 your take?', ts: NOW - 30 * 60000 }] : []),
    listBirthdays: () => [{ id: 4, name: 'Mum', day: 2, month: 12 }],
    listTrackedAnime: () => [{ id: 8, title: 'Frieren', next_air_at: NOW + 3 * H }],
    listTodos: () => [{ id: 9, task: 'renew passport', priority: 1 }, { id: 10, task: 'meh', priority: 0 }],
  };
  const items = await A.buildSnapshot(sock, NOW, deps);
  assert.deepEqual(plain(items.map((i) => i.text)), [
    'Deadline: CSC201 — assignment 3 (due 2026-12-02 08:40, in 900m)',
    'Next class today: PHY102 at 19:00 (LT2)',
    'Monitor DOWN: my site (HTTP 502 since 2026-12-01 16:40)',
    'Unanswered DM from Tolu (120m ago): "you coming tonight?"',
    '@mentioned in Anime Hub by Kemi (30m ago): "@99887766 your take?"', // matched on his LID too
    'Birthday tomorrow: Mum',
    'New episode soon: Frieren (2026-12-01 20:40)',
    'High-priority todo: renew passport',
  ]);
  assert.ok(!items.some((i) => /Ade/.test(i.text)));  // already brought up before
});

test('quiet hours wrap midnight', async () => {
  const A = await autopilot();
  const q = { from: 23, to: 8 };
  assert.equal(A.inQuietHours(Date.UTC(2026, 11, 1, 22, 30), q), true);  // 23:30 WAT
  assert.equal(A.inQuietHours(Date.UTC(2026, 11, 2, 5, 0), q), true);    // 06:00 WAT
  assert.equal(A.inQuietHours(NOW, q), false);                           // 17:40 WAT
  assert.equal(fmt(A.quietEnd(Date.UTC(2026, 11, 1, 22, 30), q)), '2026-12-02 08:00');
});

async function run(A, settings, over = {}) {
  const log = { saved: [], asked: [], dms: [], seen: [], turns: [] };
  const r = await A.runAutopilot(sock, over.now ?? NOW, { force: !!over.force }, {
    settings: { on: true, everyH: 3, quiet: { from: 23, to: 8 }, nextAt: 0, orders: [], freedom: 'watch', spontDay: '', ...settings },
    setAutopilot: (p) => log.saved.push(plain(p)),
    buildSnapshot: async () => over.items ?? [],
    askNexus: async (prompt, ctx) => { log.asked.push({ prompt, ctx }); return { text: over.reply ?? 'SKIP', actions: over.actions || [] }; },
    sendCounter: { sendsToday: () => 0, countSend: () => {} },
    dmOwner: async (_s, t) => log.dms.push(t),
    markSeen: (keys) => log.seen.push(...keys),
    addNexusTurn: (...a) => log.turns.push(a),
  });
  return { r, log };
}

test('autopilot stays silent unless it is on, due, outside quiet hours, and something is new', async () => {
  const A = await autopilot();
  assert.equal((await run(A, { on: false })).r.status, 'off');
  assert.equal((await run(A, { nextAt: NOW + 1 })).r.status, 'not-due');
  const quiet = await run(A, {}, { now: Date.UTC(2026, 11, 1, 22, 30) });
  assert.equal(quiet.r.status, 'quiet');
  assert.equal(fmt(quiet.log.saved[0].nextAt), '2026-12-02 08:00');
  const nothing = await run(A, {});
  assert.equal(nothing.r.status, 'nothing');
  assert.equal(nothing.log.asked.length, 0);                  // no AI call when nothing is new
  assert.equal(nothing.log.saved[0].nextAt, NOW + 3 * H);     // slot claimed before any work
  // With free will it may reach out once a day even when nothing is new…
  const spont = await run(A, { freedom: 'free' });
  assert.equal(spont.log.asked.length, 1);
  assert.match(spont.log.asked[0].prompt, /once-a-day free moment/);
  assert.ok(spont.log.saved.some((p) => p.spontDay === '2026-12-01'));
  // …but only once.
  assert.equal((await run(A, { freedom: 'free', spontDay: '2026-12-01' })).log.asked.length, 0);
});

test('autopilot asks NEXUS read-only, then DMs or stays quiet', async () => {
  const A = await autopilot();
  const items = [{ key: 'd:1', text: 'Deadline: CSC201 — assignment 3' }];
  const skip = await run(A, { orders: ['ping me if naira crashes'] }, { items, reply: 'SKIP' });
  assert.equal(skip.r.status, 'skip');
  assert.deepEqual(skip.log.dms, []);
  assert.deepEqual(skip.log.seen, ['d:1']);                   // not brought up again
  const ctx = skip.log.asked[0].ctx;
  assert.equal(ctx.autonomous, true);
  assert.equal(ctx.chatId, '2340000000000@s.whatsapp.net');   // acts in his DM…
  assert.equal(ctx.historyId, 'nexus-autopilot');             // …with its own conversation thread
  assert.equal(ctx.autonomyLevel, 'watch');
  assert.equal(typeof ctx.toolGuard, 'function');
  assert.match(skip.log.asked[0].prompt, /AUTOPILOT CHECK-IN[\s\S]*- Deadline: CSC201 — assignment 3[\s\S]*1\. ping me if naira crashes[\s\S]*reply with exactly: SKIP/);

  const sent = await run(A, {}, { items, reply: 'CSC201 assignment 3 is due by 8:40 tomorrow — start tonight.' });
  assert.equal(sent.r.status, 'sent');
  assert.deepEqual(sent.log.dms, ['⚡ CSC201 assignment 3 is due by 8:40 tomorrow — start tonight.']);
  assert.equal(sent.log.turns[0][0], '2340000000000@s.whatsapp.net'); // follow-ups in his DM have context

  // Whatever it did on its own is always listed under its message.
  const acted = await run(A, { freedom: 'free' }, { items, reply: 'Set you a reminder for the assignment.', actions: ['reminder #4 set for Wed 02 Dec, 07:00: start CSC201'] });
  assert.equal(acted.log.dms[0], '⚡ Set you a reminder for the assignment.\n\n_On my own:_\n• reminder #4 set for Wed 02 Dec, 07:00: start CSC201');
  const quietAct = await run(A, { freedom: 'free' }, { items, reply: 'SKIP', actions: ['todo #9 added: renew passport'] });
  assert.equal(quietAct.r.status, 'sent');                    // it acted, so it tells him even if it "skipped" talking
  assert.match(quietAct.log.dms[0], /_On my own:_\n• todo #9 added: renew passport/);

  const forced = await run(A, { on: false, nextAt: NOW + H }, { force: true, items: [] });
  assert.equal(forced.r.status, 'skip');                     // ".nexus auto now" always checks
  assert.equal(forced.log.asked.length, 1);
});

test('.nexus auto: on / every / quiet / orders / status / now', async () => {
  const sent = [];
  const helpers = {
    reply: async (_s, _m, c) => sent.push(typeof c === 'string' ? c : c.text), PREFIX: () => '.', getText: noop, jidNum: (j) => String(j).split('@')[0],
    groupMeta: noop, ownerNumbers: () => [], senderPhoneJid: noop, isOwnerMsg: () => true, resolvePhoneJid: noop, unwrapMessage: (m) => m,
    downloadFromMsg: noop, downloadQuoted: noop, ownerJid: () => 'me@s.whatsapp.net', fmtDT: fmt,
  };
  const mod = await loadModule('rf/commands/nexus.js', {
    stubs: {
      '../services/nexus.js': { askNexus: noop, nexusReady: () => true },
      '../services/ai-client.js': Object.fromEntries(['AI_PROVIDERS', 'CLAUDE_MODELS', 'DEFAULT_CLAUDE_MODEL', 'aiStatus', 'claudeModelLabel', 'currentClaudeModel', 'currentProvider', 'lookupClaudeModel', 'providerLabel', 'providerNoKeyMessage', 'setAiProvider', 'setClaudeModel'].map((n) => [n, noop])),
      '../db/queries.js': { GLOBAL: 'g', clearNexusHistory: noop, listNexusMemory: () => [], deleteNexusMemory: noop, clearNexusMemory: noop, recentMsgs: () => [], delConfig: noop },
      '../lib/helpers.js': helpers,
    },
    globals: { Date: class extends Date { static now() { return NOW; } } },
  });
  let state = { on: false, everyH: 3, quiet: { from: 23, to: 8 }, nextAt: 0, lastAt: 0, lastResult: '', orders: [], freedom: 'free' };
  const fake = { FREEDOM: ['watch', 'free', 'full'], getAutopilot: () => state, setAutopilot: (p) => { state = { ...state, ...p }; }, runAutopilot: async () => ({ status: 'skip' }) };
  const cmd = (args) => mod.handleAutopilot({}, { key: { remoteJid: 'g@g.us', fromMe: true } }, args, { autopilot: fake });

  await cmd(['on', 'every', '2h']);
  assert.equal(state.on, true);
  assert.equal(state.everyH, 2);
  assert.equal(state.nextAt, NOW + 5 * 60000);
  assert.match(sent.at(-1), /Autopilot ON\* — freedom \*free\*\. I'll check in every 2h \(quiet 23:00–08:00\), use my own judgment/);
  await cmd(['quiet', '0-7']);
  assert.deepEqual(plain(state.quiet), { from: 0, to: 7 });
  await cmd(['orders', 'add', 'tell', 'me', 'if', 'BTC', 'drops', '10%']);
  assert.deepEqual(plain(state.orders), ['tell me if BTC drops 10%']);
  await cmd(['orders']);
  assert.match(sent.at(-1), /1\. tell me if BTC drops 10%/);
  await cmd(['orders', 'del', '1']);
  assert.deepEqual(plain(state.orders), []);
  await cmd(['now']);
  assert.match(sent.at(-1), /nothing worth a ping right now/);
  await cmd(['freedom', 'full']);
  assert.equal(state.freedom, 'full');
  assert.match(sent.at(-1), /may now message people and groups from your number/);
  await cmd(['freedom', 'nonsense']);
  assert.match(sent.at(-1), /\*watch\* — looks things up[\s\S]*\*free\*[\s\S]*\*full\*/);
  await cmd([]);
  assert.match(sent.at(-1), /NEXUS autopilot\* — ON\n┣ Freedom: \*full\* · checks in every 2h · quiet 00:00–07:00/);
  await cmd(['off']);
  assert.equal(state.on, false);
  assert.equal(mod.progressLine('get_news'), 'pulling the news');
});


test('freedom levels: watch looks, free acts on his stuff, full may message people (capped)', async () => {
  const A = await autopilot();
  const watch = A.makeGuard('watch').guard;
  assert.equal(watch('get_news'), null);
  assert.match(watch('add_reminder'), /watch mode/);

  const free = A.makeGuard('free').guard;
  for (const t of ['add_reminder', 'add_todo', 'remember_fact', 'follow_anime', 'schedule_action']) assert.equal(free(t, {}), null);
  assert.match(free('send_message', { to: 'x', text: 'y' }), /needs his OK.*propose it in your DM/);
  assert.match(free('group_kick'), /not available on autopilot/);
  assert.match(free('run_shell'), /not available/);
  assert.equal(free('run_command', { text: 'news' }), null);
  assert.equal(free('run_command', { text: 'airing' }), null);
  assert.match(free('run_command', { text: 'weather' }), /run 2 commands this check-in/);   // max 2 per check-in
  assert.match(A.makeGuard('free').guard('run_command', { text: '.tagall hi' }), /isn't something you do on your own/);
  assert.match(free('schedule_action', { where: 'here', command: 'kick 234' }), /not a command you schedule/);

  let count = 0;
  const full = A.makeGuard('full', { sendsToday: () => count, countSend: () => { count++; } });
  assert.equal(full.guard('send_message', { to: 'Tolu', text: 'yo' }), null);
  full.after('send_message', {}, { ok: true });
  full.after('send_message', {}, { error: 'nope' });           // failed sends don't count
  assert.equal(count, 1);
  count = 3;
  assert.match(full.guard('send_message', { to: 'Tolu', text: 'yo' }), /already messaged 3 people on your own today/);
  assert.match(full.guard('group_promote'), /not available/);  // never group admin, even on full
});
