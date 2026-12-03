// .health — is the server healthy, and why did it stop last time?
// Memory (the server's and the bot's), what heavy jobs are running, and the
// last few stops the flight recorder (rf/services/blackbox.js) worked out.
import { reply, fmtDT } from '../lib/helpers.js';

const VERDICT = { memory: 'ran out of memory', outside: 'stopped from outside (panel / schedule / host)', stopped: 'server stopped after a restart', unclear: 'a memory spike or an outside stop' };

export function healthText(h, fmt = fmtDT) {
  const lines = ['🩺 *Health*', `Up ${h.uptime}`];
  if (h.cg?.used) {
    const pct = h.cg.limit ? ` (${Math.round((h.cg.used / h.cg.limit) * 100)}%)` : '';
    lines.push(`Memory: server ${h.cg.used}${h.cg.limit ? ` / ${h.cg.limit}` : ''} MB${pct}${h.cg.peak ? ` · peak ${h.cg.peak} MB` : ''} · bot ${h.rss} MB`);
  } else {
    lines.push(`Memory: bot ${h.rss} MB (the server's total isn't readable here)`);
  }
  if (h.spike) lines.push(`Highest this run: ${h.spike}`);
  if (h.cg?.oom) lines.push(`⚠️ The system has killed ${h.cg.oom} process${h.cg.oom === 1 ? '' : 'es'} for using too much memory`);
  lines.push(h.jobs.length ? `Running now: ${h.jobs.join(', ')}` : 'Running now: nothing heavy');
  if (h.outages.length) {
    lines.push('', '*Last stops*');
    h.outages.forEach((o, i) => lines.push(`${i === h.outages.length - 1 ? '┗' : '┣'} ${fmt(o.from)} — down ${o.gap} — ${VERDICT[o.verdict] || o.verdict}${o.spike ? ` (spiked to ${o.spike})` : ''}`));
  } else {
    lines.push('', '_No stops recorded since the flight recorder started._');
  }
  return lines.join('\n');
}

export async function handleHealth(sock, msg, _args = [], _mellow = {}, deps = {}) {
  const box = deps.blackbox || (await import('../services/blackbox.js'));
  return reply(sock, msg, healthText(box.healthReport(), deps.fmt));
}

export const commands = [{ name: 'health', aliases: ['crashes'], execute: handleHealth }];
