// .task — schedule the bot itself: run any command (or a NEXUS instruction) in
// this chat at a time, once or on repeat. All times WAT.
//
//   .task daily 9am airing              every day at 09:00, run .airing here
//   .task monday 8am news               weekly
//   .task every 2h ping                 interval (min 15 min; 1 h for "ask")
//   .task at 18:30 play calm down       once, today/tomorrow at 18:30
//   .task in 2h ytv lofi                once, in 2 hours
//   .task tomorrow 9am tagall standup   once
//   .task daily 8am ask hype me up with today's deadlines   → NEXUS does it
//   .task list [all] · .task stop <id> · .task run <id>
import { reply, PREFIX, parseWhen, parseClockTime, parseDuration, fmtDT, fmtDuration, wat } from '../lib/helpers.js';
import { addNexusTask, listNexusTasks, cancelNexusTask, getNexusTask } from '../db/queries.js';
import { nextOccurrence } from './productivity.js';
import { describeSchedule } from '../services/task-runner.js';

// Commands a task may never run (credentials, bot control, recursion, spam).
export const TASK_BLOCKED = new Set(['nexus', 'nx', 'session', 'sessionid', 'sid', 'menu', 'help', 'task', 'tasks',
  'restart', 'update', 'setvar', 'delvar', 'getvar', 'allvars', 'plugin', 'delplugin', 'setsudo', 'delsudo']);
const MIN_COMMAND_INTERVAL_MS = 15 * 60 * 1000;
const MIN_ASK_INTERVAL_MS = 60 * 60 * 1000;
const DOW = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7,
  mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6, sun: 7 };
const dowOf = (t) => DOW[String(t || '').toLowerCase().replace(/s$/, '')] || DOW[String(t || '').toLowerCase()];

/** "9am" / "21:30" / "9" → "HH:MM", else null. */
function hhmm(token) {
  const t = parseClockTime(token);
  return t ? `${String(t.hh).padStart(2, '0')}:${String(t.mm).padStart(2, '0')}` : null;
}

/**
 * Parse a repeat like "daily 9am", "every day 21:00", "mondays 8am",
 * "every 2h", "hourly". Returns { schedule, label, used } or null.
 */
export function parseRepeat(tokens) {
  const t = tokens.map((x) => String(x).toLowerCase());
  let i = 0;
  if (t[0] === 'every' && (t[1] === 'day' || dowOf(t[1]))) i = 1;
  const head = t[i];
  if (head === 'hourly') return { schedule: { type: 'interval', ms: 3600000 }, label: 'hourly', used: i + 1 };
  if (['daily', 'day', 'everyday'].includes(head)) {
    const time = hhmm(t[i + 1]);
    if (!time) return null;
    const [hh, mm] = time.split(':').map(Number);
    return { schedule: { type: 'daily', hh, mm }, label: `daily at ${time}`, used: i + 2 };
  }
  const dow = dowOf(head);
  if (dow) {
    const time = hhmm(t[i + 1]);
    if (!time) return null;
    const [hh, mm] = time.split(':').map(Number);
    return { schedule: { type: 'weekly', dow, hh, mm }, label: `every ${head.replace(/s$/, '')} at ${time}`, used: i + 2 };
  }
  if (t[0] === 'every' && /^(\d+[dhm])+$/i.test(t[1] || '')) {
    return { schedule: { type: 'interval', ms: parseDuration(t[1]) }, label: `every ${t[1]}`, used: 2 };
  }
  return null;
}

/** Parse a one-shot like "at 18:30", "at tomorrow 9am", "in 2h", "tomorrow 9am". Returns { runAt, used } or null. */
export function parseOnce(tokens, now = Date.now()) {
  const t = tokens.map((x) => String(x).toLowerCase());
  if (t[0] === 'in' && /^(\d+[dhm])+$/i.test(t[1] || '')) return { runAt: now + parseDuration(t[1]), used: 2 };
  let i = t[0] === 'at' ? 1 : 0;
  if (t[i] === 'tomorrow') {
    const time = hhmm(t[i + 1]);
    if (!time) return null;
    const [hh, mm] = time.split(':').map(Number);
    return { runAt: wat(now).add(1, 'day').hour(hh).minute(mm).second(0).millisecond(0).valueOf(), used: i + 2 };
  }
  if (i === 1) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(t[1] || '') && hhmm(t[2])) return { runAt: parseWhen(`${t[1]} ${hhmm(t[2])}`), used: 3 };
    const time = hhmm(t[1]);
    if (time) return { runAt: parseWhen(time), used: 2 };
  }
  return null;
}

/** Full spec: { schedule|null, runAt, label, kind, instruction } or { error }. */
export function parseTaskSpec(args, now = Date.now()) {
  const rep = parseRepeat(args);
  const once = rep ? null : parseOnce(args, now);
  if (!rep && !once) return { error: 'when' };
  const rest = args.slice(rep ? rep.used : once.used);
  const ask = String(rest[0] || '').toLowerCase() === 'ask';
  let instruction = (ask ? rest.slice(1) : rest).join(' ').trim();
  if (!ask) instruction = instruction.replace(/^[.!#/]/, '');
  if (!instruction) return { error: 'what' };
  const schedule = rep ? rep.schedule : null;
  if (schedule?.type === 'interval') {
    const min = ask ? MIN_ASK_INTERVAL_MS : MIN_COMMAND_INTERVAL_MS;
    if (schedule.ms < min) return { error: `interval-${min}` };
  }
  const runAt = rep ? nextOccurrence(schedule, now) : once.runAt;
  if (!runAt || runAt <= now) return { error: 'past' };
  return { schedule, runAt, label: rep ? rep.label : 'once', kind: ask ? 'nexus' : 'command', instruction };
}

async function commandExists(name) {
  try {
    const { commandHandler } = await import('../../lib/command.js');
    return Boolean(commandHandler.getCommand(name));
  } catch { return true; } // registry unavailable (tests) — checked again when it runs
}

function usage(p) {
  return [
    '⏰ *Scheduled tasks* — the bot does it for you (WAT)',
    '',
    `┣ \`${p}task daily 9am airing\` — every day`,
    `┣ \`${p}task monday 8am news\` — every week`,
    `┣ \`${p}task every 2h <command>\` — interval (min 15m)`,
    `┣ \`${p}task at 18:30 <command>\` · \`${p}task in 2h …\` · \`${p}task tomorrow 9am …\` — once`,
    `┗ \`${p}task daily 8am ask <instruction>\` — NEXUS does it (min 1h interval)`,
    '',
    `\`${p}task list\` · \`${p}task stop <id>\` · \`${p}task run <id>\``,
    '_It runs in the chat where you set it._',
  ].join('\n');
}

const whereOf = (chatId, here) => (chatId === here ? 'here' : chatId.endsWith('@g.us') ? 'a group' : 'a DM');
function line(t, here) {
  let schedule = null;
  try { schedule = t.schedule ? JSON.parse(t.schedule) : null; } catch { /* once */ }
  const what = (t.kind || 'nexus') === 'command' ? `\`.${t.instruction}\`` : `🤖 _${String(t.instruction).slice(0, 60)}_`;
  return `*#${t.id}* ${what} — ${t.label || describeSchedule(schedule)} · next ${fmtDT(t.run_at)}${here ? ` · ${whereOf(t.chat_id, here)}` : ''}`;
}

export async function handleTask(sock, msg, args = [], mellow = {}, deps = {}) {
  const p = PREFIX();
  const chatId = mellow.chatID || msg.key.remoteJid;
  const sub = String(args[0] || '').toLowerCase();
  const runner = deps.runNow || (async (t) => {
    const { runTaskNow } = await import('../services/task-runner.js');
    return runTaskNow(sock, t);
  });

  if (!sub || sub === 'help') return reply(sock, msg, usage(p));
  if (sub === 'list' || sub === 'ls') {
    const all = String(args[1] || '').toLowerCase() === 'all';
    const rows = listNexusTasks(30, all ? null : chatId);
    if (!rows.length) return reply(sock, msg, all ? '⏰ No scheduled tasks anywhere.' : `⏰ No scheduled tasks in this chat. *${p}task list all* shows every chat.`);
    return reply(sock, msg, [`⏰ *Scheduled tasks*${all ? '' : ' (this chat)'}`, '', ...rows.map((t) => line(t, all ? chatId : null))].join('\n'));
  }
  if (/^(stop|cancel|del|delete|rm|remove)$/.test(sub)) {
    const id = parseInt(args[1], 10);
    if (!id) return reply(sock, msg, `Usage: *${p}task stop <id>* (see *${p}task list*)`);
    return reply(sock, msg, cancelNexusTask(id) ? `🛑 Task #${id} stopped.` : `⚠️ No active task #${id}.`);
  }
  if (sub === 'run' || sub === 'test') {
    const id = parseInt(args[1], 10);
    const t = id ? getNexusTask(id) : null;
    if (!t || t.status !== 'pending') return reply(sock, msg, `⚠️ No active task #${args[1] || '?'}.`);
    try { await runner(t); } catch (e) { return reply(sock, msg, `⚠️ Task #${id} failed: ${e.message}`); }
    return;
  }

  const spec = parseTaskSpec(args);
  if (spec.error === 'when') return reply(sock, msg, `⏰ I couldn't read when to run it.\n\n${usage(p)}`);
  if (spec.error === 'what') return reply(sock, msg, `⏰ What should it run? e.g. *${p}task daily 9am airing*`);
  if (spec.error === 'past') return reply(sock, msg, '⏰ That time has already passed.');
  if (spec.error?.startsWith('interval-')) return reply(sock, msg, `⏰ That's too often — the minimum is every ${fmtDuration(Number(spec.error.split('-')[1]))}.`);

  if (spec.kind === 'command') {
    const name = spec.instruction.split(/\s+/)[0].toLowerCase();
    if (TASK_BLOCKED.has(name)) return reply(sock, msg, `⏰ *${p}${name}* can't be scheduled.`);
    if (!(await (deps.commandExists || commandExists)(name))) return reply(sock, msg, `⏰ There's no *${p}${name}* command.`);
  }
  const id = addNexusTask(chatId, spec.runAt, spec.instruction, msg.key.fromMe ? 'owner' : 'member', { kind: spec.kind, schedule: spec.schedule, label: spec.label });
  const what = spec.kind === 'command' ? `*${p}${spec.instruction}*` : `NEXUS: _${spec.instruction}_`;
  return reply(sock, msg, `⏰ Task *#${id}* set — ${what} ${spec.schedule ? spec.label : `on ${fmtDT(spec.runAt)}`} in this chat.\nFirst run: ${fmtDT(spec.runAt)} (in ${fmtDuration(spec.runAt - Date.now())}).\n_Stop it: ${p}task stop ${id}_`);
}

export const commands = [{ name: 'task', aliases: ['tasks', 'cron'], execute: handleTask }];
