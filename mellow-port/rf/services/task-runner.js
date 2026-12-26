// Fires scheduled tasks (the nexus_tasks table). Two kinds:
//   'nexus'   — wake NEXUS with an instruction; it acts with its tools and its
//               final text is posted (what schedule_action always did)
//   'command' — run a bot command directly in that chat (e.g. "airing" every
//               morning in a group). No AI involved, so it's instant and free.
// Repeating tasks (schedule JSON: daily / weekly / interval) stay pending and
// just move to their next slot BEFORE running (at-most-once per slot). A daily
// or weekly slot missed while the bot was offline still runs late as long as
// it's the same day (WAT); slots from earlier days are dropped, never a burst.
import { nextOccurrence } from '../commands/productivity.js';
import { dueNexusTasks, markNexusTask, rescheduleNexusTask, requeueNexusTask } from '../db/queries.js';
import { fmtDT, dmOwner, wat } from '../lib/helpers.js';

const MAX_RESENDS = 5;
const resends = new Map(); // `${task id}:${slot}` → times put back because WhatsApp was disconnected

const LATE_GRACE_MS = 10 * 60 * 1000; // a 23:59 slot caught at 00:00 still counts

/** The newest slot at or before `now`, walking forward from the due slot `slotAt`. */
export function latestSlot(schedule, slotAt, now) {
  let s = slotAt;
  for (let i = 0; i < 1000; i++) {
    const n = nextOccurrence(schedule, s);
    if (!n || n > now) break;
    s = n;
  }
  return s;
}

/**
 * Should a due repeating slot still run? Intervals always; daily/weekly only if
 * the newest missed slot was today (WAT): late is fine, yesterday's is not.
 */
export function stillDueToday(schedule, slotAt, now) {
  if (!schedule || schedule.type === 'interval') return true;
  const s = latestSlot(schedule, slotAt, now);
  return now - s <= LATE_GRACE_MS || wat(s).format('YYYY-MM-DD') === wat(now).format('YYYY-MM-DD');
}
const roleOf = (t) => (t.created_by === 'owner' || !t.created_by || /^autopilot:/.test(t.created_by) ? 'owner' : 'member');

export function describeSchedule(schedule) {
  if (!schedule) return 'once';
  const hhmm = (s) => `${String(s.hh).padStart(2, '0')}:${String(s.mm).padStart(2, '0')}`;
  if (schedule.type === 'daily') return `daily at ${hhmm(schedule)}`;
  if (schedule.type === 'weekly') return `every ${['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][schedule.dow]} at ${hhmm(schedule)}`;
  if (schedule.type === 'interval') {
    const m = Math.round(schedule.ms / 60000);
    return m % 60 ? `every ${m}m` : `every ${m / 60}h`;
  }
  return 'repeating';
}

async function runCommand(sock, t) {
  const { getTool } = await import('./nexus.js');
  const r = await getTool('run_command').run({ text: t.instruction }, {
    sock, chatId: t.chat_id, isGroup: t.chat_id.endsWith('@g.us'), scheduled: true,
    speaker: { jid: null, name: 'scheduled task', role: roleOf(t) },
  });
  if (r?.error) throw Object.assign(new Error(r.error), { unsent: r.unsent === true });
  return r;
}

async function runNexus(sock, t, now) {
  const { askNexus } = await import('./nexus.js');
  const { resolveMentions } = await import('../commands/nexus.js');
  let schedule = null;
  try { schedule = t.schedule ? JSON.parse(t.schedule) : null; } catch { /* one-shot */ }
  const repeat = schedule ? ` This repeats ${describeSchedule(schedule)} — do today's run.` : '';
  const prompt = `[SCHEDULED ACTION firing now (${fmtDT(now)}) — there is no new message from the owner; you set this earlier and it is time.${repeat} Carry it out with your tools (run_command posts anything the bot can do; send_message texts any number for real). Your FINAL TEXT below is posted to the chat as your message — make it exactly what should appear there; if a tool already posted everything, make it one short line.]\nTask: ${t.instruction}`;
  // A job the autopilot scheduled for itself runs under the same freedom level.
  let autonomy = {};
  if (/^autopilot:/.test(t.created_by || '')) {
    const { makeGuard, sendCounter } = await import('./autopilot.js');
    const level = t.created_by.split(':')[1] || 'watch';
    const { guard, after } = makeGuard(level, sendCounter(now));
    autonomy = { autonomous: true, autonomyLevel: level, toolGuard: guard, afterTool: after };
  }
  const { text } = await askNexus(prompt, {
    ...autonomy,
    sock, chatId: t.chat_id, isGroup: t.chat_id.endsWith('@g.us'), scheduled: true,
    // Carry WHO created it: an owner-scheduled task may use owner-only tools;
    // a member's task stays member-scoped when it fires.
    speaker: { jid: null, name: 'scheduled action', role: roleOf(t) },
  });
  if (text && !text.startsWith('🤔')) {
    const mentions = await resolveMentions(sock, t.chat_id, text).catch(() => []);
    await sock.sendMessage(t.chat_id, { text, ...(mentions.length ? { mentions } : {}) });
  }
}

/** Run one task right now (".task run <id>"), without touching its schedule. */
export async function runTaskNow(sock, t, deps = {}) {
  const d = { runCommand, runNexus, ...deps };
  if ((t.kind || 'nexus') === 'command') return d.runCommand(sock, t);
  return d.runNexus(sock, t, Date.now());
}

/** Fire every due task once. Returns the ids that ran. */
export async function fireDueTasks(sock, now = Date.now(), deps = {}) {
  const d = {
    due: dueNexusTasks, mark: markNexusTask, reschedule: rescheduleNexusTask, requeue: requeueNexusTask,
    runCommand, runNexus, notifyOwner: (text) => dmOwner(sock, text), ...deps,
  };
  const ran = [];
  for (const t of d.due(now)) {
    let schedule = null;
    if (t.schedule) { try { schedule = JSON.parse(t.schedule); } catch { schedule = null; } }
    if (schedule) {
      const next = nextOccurrence(schedule, now);
      if (!next) { d.mark(t.id, 'cancelled'); continue; }
      d.reschedule(t.id, next);
      if (!stillDueToday(schedule, t.run_at, now)) continue; // only earlier days' slots were missed
    } else {
      d.mark(t.id, 'fired');
    }
    try {
      if ((t.kind || 'nexus') === 'command') await d.runCommand(sock, t);
      else await d.runNexus(sock, t, now);
      ran.push(t.id);
      resends.delete(`${t.id}:${t.run_at}`);
    } catch (e) {
      // Nothing left the bot (disconnected): put the slot back and try again.
      const slot = `${t.id}:${t.run_at}`, tries = resends.get(slot) || 0;
      if (e.unsent && tries < MAX_RESENDS) {
        resends.set(slot, tries + 1);
        d.requeue(t.id, t.run_at);
        console.warn(`[RF] task #${t.id} couldn't post (WhatsApp disconnected); trying again shortly`);
        continue;
      }
      resends.delete(slot);
      console.error(`[RF] task #${t.id} failed:`, e.message);
      if ((t.kind || 'nexus') === 'command') {
        const where = t.chat_id.endsWith('@g.us') ? 'a group' : 'a chat';
        await d.notifyOwner(`⚠️ Scheduled task *#${t.id}* (\`${t.instruction}\` in ${where}) failed: ${String(e.message).slice(0, 200)}\n_Stop it with .task stop ${t.id}_`);
      }
    }
  }
  return ran;
}
