// Group-admin compatibility commands used by the owner's menu: .everyone,
// .tagnotadmin, .warns, .resetwarn, .stats and .poll. Kept separate from the
// stock Mellow plugins so the menu names work even when upstream has different
// names (tag/getwarn/warnreset).
import {
  reply, PREFIX, jidNum, senderPhoneJid, resolvePhoneJid,
  isOwnerMsg, isGroupAdmin, groupMeta, fmtDT,
} from '../lib/helpers.js';
import {
  getWarns as rfGetWarns, resetWarns as rfResetWarns,
  topStats, chatHourHistogram, statsTrackingSince,
} from '../db/queries.js';

async function canModerate(sock, msg) {
  if (isOwnerMsg(msg, sock)) return true;
  let sender = senderPhoneJid(msg, sock);
  if (sender?.endsWith('@lid')) sender = await resolvePhoneJid(sock, sender);
  return isGroupAdmin(sock, msg.key.remoteJid, sender);
}

async function targetFromMsg(sock, msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo || {};
  const raw = ctx.participant || ctx.mentionedJid?.[0];
  if (!raw) return null;
  return resolvePhoneJid(sock, raw);
}

async function tagGroup(sock, msg, args, nonAdmin) {
  const chatId = msg.key.remoteJid;
  if (!chatId?.endsWith('@g.us')) return reply(sock, msg, 'This command only works in groups.');
  if (!(await canModerate(sock, msg))) return reply(sock, msg, 'Only group admins can use this command.');

  let meta;
  try { meta = await groupMeta(sock, chatId); } catch { return reply(sock, msg, 'Could not read this group\'s member list.'); }

  const ids = [];
  const seen = new Set();
  for (const p of meta?.participants || []) {
    if (nonAdmin && p.admin) continue;
    let id = p.phoneNumber || p.jid || p.id;
    if (!id) continue;
    if (id.endsWith('@lid')) {
      try { id = await resolvePhoneJid(sock, id); } catch { /* keep LID */ }
    }
    const key = jidNum(id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  if (!ids.length) return reply(sock, msg, 'No matching members found.');

  const body = args.join(' ').trim() || (nonAdmin ? '📢 Attention!' : '📢 Attention everyone!');
  const text = `${body}\n\n${ids.map(id => `@${jidNum(id)}`).join(' ')}`;
  try {
    await sock.sendMessage(chatId, { text, mentions: ids }, { quoted: msg });
  } catch (e) {
    return reply(sock, msg, `Could not tag members: ${e.message}`);
  }
}

async function stockWarnApi() {
  try { return await import('../../lib/index.js'); } catch { return null; }
}

async function handleWarns(sock, msg) {
  const chatId = msg.key.remoteJid;
  if (!chatId?.endsWith('@g.us')) return reply(sock, msg, 'This command only works in groups.');
  if (!(await canModerate(sock, msg))) return reply(sock, msg, 'Only group admins can check warnings.');
  const target = await targetFromMsg(sock, msg);
  if (!target) return reply(sock, msg, `Usage: *${PREFIX()}warns @user* (or reply to their message).`);

  const api = await stockWarnApi();
  let stock = 0;
  if (api?.getWarns) {
    try { stock = Number(await api.getWarns(chatId, target)) || 0; } catch { stock = 0; }
  }
  const antiword = Number(rfGetWarns(chatId, target)) || 0;
  const total = stock + antiword;
  const breakdown = stock || antiword ? ` (commands ${stock} · antiword ${antiword})` : '';
  return reply(sock, msg, {
    text: `⚠️ @${jidNum(target)} has *${total}* warning${total === 1 ? '' : 's'}${breakdown}.`,
    mentions: [target],
  });
}

async function handleResetWarn(sock, msg) {
  const chatId = msg.key.remoteJid;
  if (!chatId?.endsWith('@g.us')) return reply(sock, msg, 'This command only works in groups.');
  if (!(await canModerate(sock, msg))) return reply(sock, msg, 'Only group admins can reset warnings.');
  const target = await targetFromMsg(sock, msg);
  if (!target) return reply(sock, msg, `Usage: *${PREFIX()}resetwarn @user* (or reply to their message).`);

  const api = await stockWarnApi();
  if (api?.setWarns) {
    try { await api.setWarns(chatId, target, 0); } catch { /* RF store still clears */ }
  }
  rfResetWarns(chatId, target);
  return reply(sock, msg, {
    text: `✅ Cleared all warnings for @${jidNum(target)}.`,
    mentions: [target],
  });
}

async function handleStats(sock, msg) {
  const chatId = msg.key.remoteJid;
  if (!chatId?.endsWith('@g.us')) return reply(sock, msg, 'This command only works in groups.');
  if (!(await canModerate(sock, msg))) return reply(sock, msg, 'Only group admins can see group stats.');

  const rows = topStats(chatId, 10);
  if (!rows.length) return reply(sock, msg, '📊 No group message stats yet — I start counting from now.');

  let meta = null;
  try { meta = await groupMeta(sock, chatId); } catch { /* names fall back to numbers */ }
  const nameByNum = new Map();
  for (const p of meta?.participants || []) {
    const name = p.name || p.notify || p.username || null;
    if (!name) continue;
    for (const j of [p.id, p.phoneNumber, p.jid, p.lid].filter(Boolean)) {
      const num = jidNum(j);
      if (!nameByNum.has(num)) nameByNum.set(num, name);
    }
  }

  const lines = rows.map((r, i) => {
    const who = nameByNum.get(jidNum(r.user_id)) || `+${jidNum(r.user_id)}`;
    return `${i + 1}. ${who} — ${r.count} msg${r.count === 1 ? '' : 's'}`;
  });

  const hist = chatHourHistogram(chatId);
  const peak = Object.entries(hist).sort((a, b) => b[1] - a[1])[0];
  let peakLine = '';
  if (peak) {
    const h = Number(peak[0]);
    const next = (h + 1) % 24;
    peakLine = `\n*Peak hour:* ${String(h).padStart(2, '0')}:00–${String(next).padStart(2, '0')}:00 (${peak[1]} msgs)`;
  }
  const since = statsTrackingSince(chatId);
  const sinceLine = since ? `\n_Tracking since ${fmtDT(since)}_` : '';

  return reply(sock, msg, `📊 *Group activity*\n${lines.join('\n')}${peakLine}${sinceLine}`);
}

async function handlePoll(sock, msg, args) {
  const chatId = msg.key.remoteJid;
  if (!chatId?.endsWith('@g.us')) return reply(sock, msg, 'This command only works in groups.');
  const parts = args.join(' ').split('|').map(s => s.trim()).filter(Boolean);
  const [name, ...values] = parts;
  if (!name || values.length < 2 || values.length > 12) {
    return reply(sock, msg,
      `Usage: *${PREFIX()}poll <question> | <option 1> | <option 2>*\nExample: \`${PREFIX()}poll lunch? | rice | beans\``);
  }
  try {
    await sock.sendMessage(chatId, {
      poll: { name, values, selectableCount: 1 },
    }, { quoted: msg });
  } catch (e) {
    return reply(sock, msg, `Could not create poll: ${e.message}`);
  }
}

export const commands = [
  { name: 'everyone', execute: (sock, msg, args) => tagGroup(sock, msg, args, false) },
  { name: 'tagnotadmin', execute: (sock, msg, args) => tagGroup(sock, msg, args, true) },
  { name: 'warns', execute: handleWarns },
  { name: 'resetwarn', execute: handleResetWarn },
  { name: 'stats', execute: handleStats },
  { name: 'poll', execute: handlePoll },
];
