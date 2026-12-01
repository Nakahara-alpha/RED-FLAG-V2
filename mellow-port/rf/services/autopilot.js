// NEXUS autopilot — NEXUS checks in on its own, uses its own judgment, and
// acts for the owner. It always tells him what it did.
//
// Every N hours (default 3, never in quiet hours, default 23:00-08:00 WAT):
//   1. Build a snapshot IN CODE (no AI): deadlines due within 24 h, the next
//      class today, uptime monitors that are down, DMs waiting on his reply,
//      @mentions of him in groups, birthdays today/tomorrow, followed anime
//      airing soon, high-priority todos. Each item is only brought up once.
//   2. Nothing new, no standing orders, and (except once a day on "free"/"full")
//      → stop: no AI call, no cost.
//   3. Otherwise wake NEXUS with the snapshot + his standing orders. What it may
//      do depends on its FREEDOM level:
//        watch — look things up, DM him
//        free  — (default) also act on HIS stuff by its own judgment: reminders,
//                todos, notes, memory, follows, its own follow-up tasks, harmless
//                commands into his DM. Anything involving other people it
//                proposes in the DM instead.
//        full  — also message people and groups itself (max 3 a day by default,
//                NEXUS_AUTO_MAX_SENDS), every one reported to him.
//      Never: group admin, bot settings/files/shell, deleting his things, money.
//   4. It DMs him once (or stays silent with SKIP); anything it did on its own
//      is listed under the message.
// Off by default. Controls: ".nexus auto on|off|now|every 2h|quiet 23-8|freedom free|orders …".
import { GLOBAL, getConfig, setConfig, getDb, listDeadlines, listTodos, timetableForDay, listTrackedAnime, listMonitors, listBirthdays, addNexusTurn } from '../db/queries.js';
import { wat, fmtDT, fmtDuration, jidNum, ownerJid, dmOwner, groupMeta } from '../lib/helpers.js';

export const AUTOPILOT_CHAT = 'nexus-autopilot'; // its own conversation thread
export const FREEDOM = ['watch', 'free', 'full'];
const K = {
  on: 'nexus_auto', every: 'nexus_auto_every', quiet: 'nexus_auto_quiet', next: 'nexus_auto_next',
  last: 'nexus_auto_last', seen: 'nexus_auto_seen', orders: 'nexus_auto_orders', lastResult: 'nexus_auto_result',
  freedom: 'nexus_auto_freedom', spont: 'nexus_auto_spont', sends: 'nexus_auto_sends',
};
const H = 3600 * 1000;
const readJson = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const maxSends = () => Math.max(0, parseInt(process.env.NEXUS_AUTO_MAX_SENDS, 10) || 3);

export function getAutopilot() {
  const quietRaw = getConfig(GLOBAL, K.quiet, '23-8');
  const q = /^(\d{1,2})-(\d{1,2})$/.exec(quietRaw || '');
  const freedom = getConfig(GLOBAL, K.freedom, 'free');
  return {
    on: getConfig(GLOBAL, K.on, '0') === '1',
    everyH: Math.min(24, Math.max(1, Number(getConfig(GLOBAL, K.every, '3')) || 3)),
    quiet: q ? { from: Number(q[1]), to: Number(q[2]) } : null,
    nextAt: Number(getConfig(GLOBAL, K.next, '0')) || 0,
    lastAt: Number(getConfig(GLOBAL, K.last, '0')) || 0,
    lastResult: getConfig(GLOBAL, K.lastResult, ''),
    orders: readJson(getConfig(GLOBAL, K.orders, ''), []),
    freedom: FREEDOM.includes(freedom) ? freedom : 'free',
    spontDay: getConfig(GLOBAL, K.spont, ''),
  };
}
export function setAutopilot(patch) {
  if ('on' in patch) setConfig(GLOBAL, K.on, patch.on ? '1' : '0');
  if ('everyH' in patch) setConfig(GLOBAL, K.every, String(patch.everyH));
  if ('quiet' in patch) setConfig(GLOBAL, K.quiet, patch.quiet ? `${patch.quiet.from}-${patch.quiet.to}` : 'off');
  if ('nextAt' in patch) setConfig(GLOBAL, K.next, String(patch.nextAt));
  if ('lastAt' in patch) setConfig(GLOBAL, K.last, String(patch.lastAt));
  if ('lastResult' in patch) setConfig(GLOBAL, K.lastResult, String(patch.lastResult).slice(0, 300));
  if ('orders' in patch) setConfig(GLOBAL, K.orders, JSON.stringify(patch.orders.slice(0, 15)));
  if ('freedom' in patch && FREEDOM.includes(patch.freedom)) setConfig(GLOBAL, K.freedom, patch.freedom);
  if ('spontDay' in patch) setConfig(GLOBAL, K.spont, String(patch.spontDay));
}

/** True when `now` falls in quiet hours (WAT, may wrap midnight). */
export function inQuietHours(now, quiet) {
  if (!quiet || quiet.from === quiet.to) return false;
  const h = wat(now).hour();
  return quiet.from < quiet.to ? h >= quiet.from && h < quiet.to : h >= quiet.from || h < quiet.to;
}
/** The first moment after `now` that is outside quiet hours. */
export function quietEnd(now, quiet) {
  let d = wat(now).minute(0).second(0).millisecond(0);
  for (let i = 0; i < 26 && inQuietHours(d.valueOf(), quiet); i++) d = d.add(1, 'hour');
  return Math.max(d.valueOf(), now);
}

// ── what it may do ───────────────────────────────────────────────────────────
const LOOK = ['get_deadlines', 'get_todos', 'get_today_classes', 'get_reminders', 'get_expenses', 'get_memory',
  'get_news', 'read_url', 'web_lookup', 'get_airing_anime', 'get_group_activity', 'get_my_activity',
  'search_history', 'scheduled_actions', 'get_lyrics'];
// Acting on HIS stuff — its own judgment, no one else involved.
const ACT = ['remember_fact', 'add_reminder', 'add_todo', 'add_note', 'add_idea', 'stash_link', 'follow_anime',
  'add_recurring_reminder', 'add_habit', 'schedule_action', 'cancel_scheduled_action', 'run_command'];
const TOOLS_BY_FREEDOM = {
  watch: new Set(LOOK),
  free: new Set([...LOOK, ...ACT]),
  full: new Set([...LOOK, ...ACT, 'send_message']),
};
// Commands it never runs on its own, at any level (other people, admin, the bot itself).
export const AUTOPILOT_BLOCKED_COMMANDS = new Set([
  'kick', 'remove', 'add', 'promote', 'demote', 'mute', 'unmute', 'gcname', 'gcdesc', 'gpp', 'gclabel', 'revoke', 'leave',
  'invite', 'tagall', 'everyone', 'tag', 'hidetag', 'tagnotadmin', 'warn', 'warnreset', 'resetwarn', 'poll',
  'block', 'unblock', 'setsudo', 'delsudo', 'getsudo', 'setvar', 'delvar', 'getvar', 'allvars', 'plugin', 'delplugin',
  'restart', 'update', 'session', 'sessionid', 'sid', 'task', 'tasks', 'cron', 'backup', 'antilink', 'antiword',
  'antidelete', 'antivo', 'welcome', 'goodbye', 'enable', 'disable', 'autostatus', 'addpp', 'rmpp', 'prefix', 'aza',
  'delete', 'edit', 'vo', 'pc', 'relay', 'esp', 'led', 'ttt', 'nexus', 'nx', 'menu', 'help', 'clean',
  'callblock', 'blockcall', 'blockcalls', 'anticall', 'nocall',
]);
const MAX_COMMANDS_PER_CHECKIN = 2;

/**
 * The tool guard for one check-in at a freedom level. Returns { guard, after }.
 * guard(name, args) → null to allow, or the reason it's refused (the model sees it).
 */
export function makeGuard(freedom, { sendsToday = () => 0, countSend = () => {} } = {}) {
  const allowed = TOOLS_BY_FREEDOM[freedom] || TOOLS_BY_FREEDOM.watch;
  let commands = 0;
  const guard = (name, args = {}) => {
    if (!allowed.has(name)) {
      if (freedom === 'watch') return 'watch mode: you can only look things up — suggest anything else to him in your DM';
      if (name === 'send_message') return 'messaging other people needs his OK at this freedom level — propose it in your DM (draft the message) and let him decide';
      return 'not available on autopilot — mention it to him instead';
    }
    if (name === 'schedule_action' && args.where && !['here', 'dm'].includes(args.where)) return 'on autopilot, schedule things in his DM only';
    if (name === 'schedule_action' && args.command && AUTOPILOT_BLOCKED_COMMANDS.has(String(args.command).replace(/^[.!#/]/, '').split(/\s+/)[0].toLowerCase())) {
      return 'not a command you schedule on your own';
    }
    if (name === 'run_command') {
      const cmd = String(args.text || '').trim().replace(/^[.!#/]/, '').split(/\s+/)[0].toLowerCase();
      if (AUTOPILOT_BLOCKED_COMMANDS.has(cmd)) return `"${cmd}" isn't something you do on your own — suggest it to him`;
      if (commands >= MAX_COMMANDS_PER_CHECKIN) return `you've run ${MAX_COMMANDS_PER_CHECKIN} commands this check-in — that's plenty`;
      commands++;
    }
    if (name === 'send_message' && sendsToday() >= maxSends()) {
      return `you've already messaged ${maxSends()} people on your own today — tell him instead`;
    }
    return null;
  };
  const after = (name, _args, result) => { if (name === 'send_message' && result?.ok) countSend(); };
  return { guard, after };
}

// ── the snapshot ─────────────────────────────────────────────────────────────
const seenSet = () => new Set(readJson(getConfig(GLOBAL, K.seen, ''), []));
function markSeen(keys) {
  const list = [...seenSet(), ...keys];
  setConfig(GLOBAL, K.seen, JSON.stringify(list.slice(-400)));
}
const snip = (t) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > 90 ? `${s.slice(0, 89)}…` : s;
};

// msg_cache readers (injectable for tests)
function waitingDms(now, selfJids) {
  return getDb().prepare(`SELECT m.msg_id, m.chat_id, m.push_name, m.sender, m.content, m.ts FROM msg_cache m
    WHERE m.from_me = 0 AND m.chat_id NOT LIKE '%@g.us' AND m.chat_id NOT LIKE '%@newsletter' AND m.chat_id NOT LIKE '%broadcast%'
      AND m.ts BETWEEN ? AND ? AND m.ts = (SELECT MAX(ts) FROM msg_cache WHERE chat_id = m.chat_id)
    ORDER BY m.ts DESC LIMIT 8`).all(now - 24 * H, now - 45 * 60 * 1000)
    .filter((r) => !selfJids.includes(r.chat_id));
}
function mentionsOf(now, digits) {
  if (!digits.length) return [];
  const like = digits.map(() => 'content LIKE ?').join(' OR ');
  return getDb().prepare(`SELECT msg_id, chat_id, push_name, sender, content, ts FROM msg_cache
    WHERE from_me = 0 AND chat_id LIKE '%@g.us' AND ts > ? AND (${like}) ORDER BY ts DESC LIMIT 6`)
    .all(now - 24 * H, ...digits.map((d) => `%@${d}%`));
}

/** Everything new worth considering: [{ key, text }], most urgent first. */
export async function buildSnapshot(sock, now = Date.now(), deps = {}) {
  const q = {
    listDeadlines, listTodos, timetableForDay, listTrackedAnime, listMonitors, listBirthdays,
    waitingDms, mentionsOf, groupName: async (jid) => (await groupMeta(sock, jid))?.subject, ...deps,
  };
  const seen = deps.seen || seenSet();
  const today = wat(now);
  const day = today.format('YYYY-MM-DD');
  const items = [];
  const add = (key, text) => { if (!seen.has(key)) items.push({ key, text }); };

  for (const d of q.listDeadlines().filter((x) => x.due_at > now && x.due_at - now <= 24 * H).slice(0, 5)) {
    add(`d:${d.id}`, `Deadline: ${d.course} — ${d.task} (due ${fmtDT(d.due_at)}, in ${fmtDuration(d.due_at - now)})`);
  }
  const dow = today.day() === 0 ? 7 : today.day();
  const hhmm = today.format('HH:mm');
  const nextClass = q.timetableForDay(dow).find((c) => c.start > hhmm);
  if (nextClass) add(`c:${day}:${nextClass.id}`, `Next class today: ${nextClass.course} at ${nextClass.start}${nextClass.location ? ` (${nextClass.location})` : ''}`);
  for (const m of q.listMonitors().filter((x) => x.last_status === 'down')) {
    add(`mon:${m.id}:${m.last_change || 0}`, `Monitor DOWN: ${m.name || m.url} (${m.last_detail || 'unreachable'} since ${fmtDT(m.last_change || now)})`);
  }
  const selfJids = [ownerJid(sock), sock?.user?.lid ? `${jidNum(sock.user.lid)}@lid` : null].filter(Boolean);
  for (const r of q.waitingDms(now, selfJids).slice(0, 4)) {
    add(`w:${r.msg_id}`, `Unanswered DM from ${r.push_name || `+${jidNum(r.sender || r.chat_id)}`} (${fmtDuration(now - r.ts)} ago): "${snip(r.content)}"`);
  }
  const digits = [String(process.env.OWNER_NUMBER || '').split(',')[0].replace(/\D/g, ''), jidNum(sock?.user?.id), sock?.user?.lid ? jidNum(sock.user.lid) : '']
    .filter((x, i, a) => x && a.indexOf(x) === i);
  for (const r of q.mentionsOf(now, digits).slice(0, 4)) {
    let where = 'a group';
    try { where = (await q.groupName(r.chat_id)) || where; } catch { /* name is optional */ }
    add(`@:${r.msg_id}`, `@mentioned in ${where} by ${r.push_name || `+${jidNum(r.sender)}`} (${fmtDuration(now - r.ts)} ago): "${snip(r.content)}"`);
  }
  const tomorrow = today.add(1, 'day');
  for (const b of q.listBirthdays()) {
    if (b.day === today.date() && b.month === today.month() + 1) add(`b:${b.id}:${day}`, `Birthday TODAY: ${b.name}`);
    else if (b.day === tomorrow.date() && b.month === tomorrow.month() + 1) add(`b:${b.id}:${day}:tmr`, `Birthday tomorrow: ${b.name}`);
  }
  for (const a of q.listTrackedAnime().filter((x) => x.next_air_at && x.next_air_at > now && x.next_air_at - now <= 12 * H)) {
    add(`a:${a.id}:${a.next_air_at}`, `New episode soon: ${a.title} (${fmtDT(a.next_air_at)})`);
  }
  for (const t of q.listTodos().filter((x) => x.priority > 0).slice(0, 3)) add(`t:${day}:${t.id}`, `High-priority todo: ${t.task}`);
  return items;
}

// ── the check-in ─────────────────────────────────────────────────────────────
const FREEDOM_RULES = {
  watch: 'You are on WATCH: look things up if useful, then tell him. You cannot act or message anyone else.',
  free: `You have FREE WILL for him: use your own judgment about what would genuinely help and DO it, not just report it — set a reminder he'll need, add a todo, note or idea, remember something useful, follow an anime he'd want, schedule a follow-up for yourself (schedule_action, in his DM), or run a harmless command into his DM (at most ${MAX_COMMANDS_PER_CHECKIN}). Anything that involves OTHER people — messaging someone, posting in a group — you propose in your DM (draft it) and let him decide.`,
  full: `You have FULL FREE WILL for him: use your own judgment and act — reminders, todos, notes, memory, follows, follow-ups for yourself, harmless commands into his DM (at most ${MAX_COMMANDS_PER_CHECKIN}) — and you MAY message people or groups yourself (send_message) when you're confident it's exactly what he'd want, at most ${maxSends()} a day. Messages go out from HIS number, so write like him, keep it short, and never start beef, make promises, or share his private info.`,
};

function autopilotPrompt(now, items, orders, freedom, spontaneous) {
  return [
    `[AUTOPILOT CHECK-IN — ${fmtDT(now)} WAT. Nobody messaged you; you're checking in on him on your own.]`,
    items.length
      ? `New since your last check-in:\n${items.map((i) => `- ${i.text}`).join('\n')}`
      : spontaneous
        ? "Nothing new on his lists. This is your once-a-day free moment: if you genuinely have something for him — a thought, something he'd enjoy, a nudge, a plan — go for it; otherwise SKIP."
        : 'Nothing new on his lists.',
    orders.length ? `His standing orders for your check-ins:\n${orders.map((o, n) => `${n + 1}. ${o}`).join('\n')}` : '',
    FREEDOM_RULES[freedom] || FREEDOM_RULES.watch,
    'Never: group admin, bot settings or files, deleting his things, anything with money. Your final text is ONE short DM to him the way a sharp friend gives a heads-up: most urgent first, related things together, no greeting fluff, at most ~6 lines. Do not repeat what you told him in recent check-ins. If nothing is worth his attention and you did nothing, reply with exactly: SKIP',
  ].filter(Boolean).join('\n\n');
}

/** Today's count of messages it sent to other people on its own (persisted). */
export function sendCounter(now, read = getConfig, write = setConfig) {
  const day = wat(now).format('YYYY-MM-DD');
  const state = readJson(read(GLOBAL, K.sends, ''), {});
  let count = state.day === day ? Number(state.count) || 0 : 0;
  return {
    sendsToday: () => count,
    countSend: () => { count++; write(GLOBAL, K.sends, JSON.stringify({ day, count })); },
  };
}

/**
 * One check-in. Returns { status: 'off'|'not-due'|'quiet'|'nothing'|'skip'|'sent'|'error', text?, actions? }.
 * force=true (".nexus auto now") ignores on/off, timing, quiet hours and "nothing new".
 */
export async function runAutopilot(sock, now = Date.now(), { force = false } = {}, deps = {}) {
  const s = deps.settings || getAutopilot();
  const save = deps.setAutopilot || setAutopilot;
  if (!force) {
    if (!s.on) return { status: 'off' };
    if (now < s.nextAt) return { status: 'not-due' };
    if (inQuietHours(now, s.quiet)) {
      save({ nextAt: quietEnd(now, s.quiet) });
      return { status: 'quiet' };
    }
    save({ nextAt: now + s.everyH * H }); // claim the slot first: at most one check-in per slot
  }
  const items = await (deps.buildSnapshot || buildSnapshot)(sock, now, deps.snapshotDeps || {});
  const today = wat(now).format('YYYY-MM-DD');
  // With free will it may reach out once a day even when nothing is new (after 10:00).
  const spontaneous = !items.length && s.freedom !== 'watch' && s.spontDay !== today && wat(now).hour() >= 10;
  if (!items.length && !s.orders.length && !spontaneous && !force) {
    save({ lastAt: now, lastResult: 'nothing new' });
    return { status: 'nothing' };
  }
  if (spontaneous) save({ spontDay: today });

  const counter = deps.sendCounter || sendCounter(now);
  const { guard, after } = makeGuard(s.freedom, counter);
  let text, actions = [];
  try {
    const ask = deps.askNexus || (await import('./nexus.js')).askNexus;
    ({ text, actions = [] } = await ask(autopilotPrompt(now, items, s.orders, s.freedom, spontaneous || (force && !items.length)), {
      sock, chatId: ownerJid(sock), historyId: AUTOPILOT_CHAT, scheduled: true,
      autonomous: true, autonomyLevel: s.freedom, toolGuard: guard, afterTool: after,
      speaker: { jid: null, name: 'autopilot', role: 'owner' },
    }));
  } catch (e) {
    console.error('[RF] autopilot failed:', e.message);
    save({ lastAt: now, lastResult: `error: ${e.message}` });
    return { status: 'error', text: e.message };
  }
  (deps.markSeen || markSeen)(items.map((i) => i.key));
  let out = String(text || '').trim();
  if (!out || /^SKIP\b/i.test(out) || out.startsWith('🤔')) out = '';
  const did = (actions || []).filter(Boolean);
  if (!out && !did.length) {
    save({ lastAt: now, lastResult: 'nothing worth a ping' });
    return { status: 'skip' };
  }
  // Whatever it did on its own is always listed, even if its message forgot to.
  const footer = did.length ? `${out ? '\n\n' : ''}_On my own:_\n${did.map((a) => `• ${String(a).slice(0, 160)}`).join('\n')}` : '';
  const message = `${out || 'Handled a couple of things while checking in.'}${footer}`;
  await (deps.dmOwner || dmOwner)(sock, `⚡ ${message}`);
  // So a follow-up in his DM ("what do you mean?" / "yes send it") has the context.
  try { (deps.addNexusTurn || addNexusTurn)(ownerJid(sock), 'assistant', message); } catch { /* best effort */ }
  save({ lastAt: now, lastResult: did.length ? `acted (${did.length}) and DMed` : 'sent a check-in' });
  return { status: 'sent', text: message, actions: did };
}
