// .clean — free disk space now and show what's using it.
//   .clean        the regular cleanup (also runs by itself every 30 min)
//   .clean deep   tighter: media older than 2 h, 1 backup, compact the database
import { reply } from '../lib/helpers.js';

export async function handleClean(sock, msg, args = [], _mellow = {}, deps = {}) {
  const deep = /^(deep|all|max|hard|full)$/i.test(args[0] || '');
  const J = deps.janitor || await import('../services/janitor.js');
  const r = await J.runJanitor({ deep });
  const rep = await J.diskReport();
  const freedLines = r.items.length
    ? r.items.map((i, n) => `${n === r.items.length - 1 ? '┗' : '┣'} ${i.label}: ${J.fmtBytes(i.bytes)}${i.count ? ` (${i.count})` : ''}`)
    : ['┗ nothing to clear — already tidy'];
  const top = rep.rows.slice(0, 8).map((row, n, a) => `${n === a.length - 1 ? '┗' : '┣'} ${row.label}: ${J.fmtBytes(row.bytes)}`);
  return reply(sock, msg, [
    `🧹 *Cleanup${deep ? ' (deep)' : ''} done* — freed *${J.fmtBytes(r.freed)}*`,
    ...freedLines,
    '',
    `💾 *Using the most space* — total ${J.fmtBytes(rep.total)}`,
    ...top,
    '',
    deep ? '_It also runs by itself every 30 min, and compacts the database nightly._' : '_.clean deep — tighter limits + compact the database. Runs by itself every 30 min._',
  ].join('\n'));
}

export const commands = [{ name: 'clean', aliases: ['cleanup', 'storage'], execute: handleClean }];
