// `.antiword` — configure the group banned-word filter. Enforcement lives in
// rf/services/antiword.js and runs from the socket hook, so this command only
// manages the per-group word list and on/off state.
import {
  addAntiword, removeAntiword, listAntiwords, isToggled, setConfig,
} from '../db/queries.js';
import { reply, PREFIX, isOwnerMsg } from '../lib/helpers.js';

const onOff = (v) => (v ? 'ON ✅' : 'OFF ❌');

function statusText(chatId) {
  const on = isToggled(chatId, 'antiword', false);
  const words = listAntiwords(chatId);
  return `🛡️ *Antiword* — ${onOff(on)}\n` +
    `Banned words: *${words.length}*\n` +
    (words.length ? words.slice(0, 80).map((w, i) => `${i + 1}. ${w}`).join('\n') : 'No words yet.') +
    (words.length > 80 ? `\n…and ${words.length - 80} more.` : '') +
    `\n\n*${PREFIX()}antiword add <word>*\n` +
    `*${PREFIX()}antiword remove <word>*\n` +
    `*${PREFIX()}antiword on|off|list|clear*`;
}

function cleanWord(args) {
  return args.join(' ').trim().toLowerCase();
}

export async function handleAntiword(sock, msg, args = []) {
  const chatId = msg?.key?.remoteJid;
  if (!chatId?.endsWith('@g.us')) {
    return reply(sock, msg, '🛡️ Antiword is a group filter — use it inside the group you want protected.');
  }
  if (!isOwnerMsg(msg, sock)) {
    return reply(sock, msg, '🔒 Only the owner can configure antiword.');
  }

  const sub = String(args[0] || '').toLowerCase();
  if (sub === 'add') {
    const word = cleanWord(args.slice(1));
    if (!word) return reply(sock, msg, `Usage: *${PREFIX()}antiword add <word or phrase>*`);
    if (word.length > 80 || !/[\p{L}\p{N}]/u.test(word)) {
      return reply(sock, msg, '⚠️ Use a real word or phrase (1–80 characters, with at least one letter/number).');
    }
    addAntiword(chatId, word);
    setConfig(chatId, 'antiword', '1');
    return reply(sock, msg, `🛡️ Added *${word}* to the banned list. Antiword is now ${onOff(true)}.`);
  }

  if (sub === 'remove' || sub === 'delete') {
    const word = cleanWord(args.slice(1));
    if (!word) return reply(sock, msg, `Usage: *${PREFIX()}antiword remove <word>*`);
    const removed = removeAntiword(chatId, word);
    return reply(sock, msg, removed
      ? `🗑️ Removed *${word}* from the banned list.`
      : `⚠️ *${word}* is not on this group's banned list.`);
  }

  if (sub === 'on' || sub === 'enable') {
    setConfig(chatId, 'antiword', '1');
    const count = listAntiwords(chatId).length;
    return reply(sock, msg, `🛡️ Antiword is ${onOff(true)}.` +
      (count ? ` ${count} banned word${count === 1 ? '' : 's'} active.` : ' Add one with *' + PREFIX() + 'antiword add <word>*.'));
  }

  if (sub === 'off' || sub === 'disable') {
    setConfig(chatId, 'antiword', '0');
    return reply(sock, msg, `🛡️ Antiword is ${onOff(false)}. The word list is kept.`);
  }

  if (sub === 'clear' || sub === 'reset') {
    const words = listAntiwords(chatId);
    for (const word of words) removeAntiword(chatId, word);
    return reply(sock, msg, `🧹 Cleared *${words.length}* banned word${words.length === 1 ? '' : 's'}. Antiword is still ${onOff(isToggled(chatId, 'antiword', false))}.`);
  }

  return reply(sock, msg, statusText(chatId));
}

export const commands = [
  {
    name: 'antiword',
    aliases: ['bannedword', 'banword'],
    description: 'Group banned-word filter',
    execute: handleAntiword,
  },
];
