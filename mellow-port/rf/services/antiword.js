// Banned-word filter for groups. Enforced from rf/services/rfhooks.js on every
// incoming message, not from Mellow's handler, so it works even for public
// groups and for messages that aren't commands.
import { isToggled, listAntiwords, bumpWarn, resetWarns } from '../db/queries.js';
import { isOwnerMsg, isGroupAdmin, botIsAdmin, senderJid, mentionTag, resolvePhoneJid } from '../lib/helpers.js';

function warnLimit() {
  const n = parseInt(process.env.WARN_LIMIT, 10);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when `body` contains one of `words` as a whole word/phrase. */
export function findBannedWord(body, words = []) {
  const text = String(body || '');
  if (!text) return null;
  for (const word of words) {
    const w = String(word || '').trim();
    if (!w) continue;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(w)}($|[^\\p{L}\\p{N}_])`, 'iu');
    if (re.test(text)) return w;
  }
  return null;
}

// HARDEN #5: one "need admin" notice per chat per boot.
const adminNoticeSent = new Set();

/**
 * Returns true if the message was handled (deleted). Admins and the owner are
 * exempt. Repeat offenders are warned and then removed at WARN_LIMIT (default 3).
 */
export async function checkAntiword(sock, msg, body) {
  const chatId = msg?.key?.remoteJid;
  if (!chatId || !chatId.endsWith('@g.us') || msg?.key?.fromMe) return false;
  if (!isToggled(chatId, 'antiword', false)) return false;

  const words = listAntiwords(chatId);
  if (!words.length) return false;
  const hit = findBannedWord(body, words);
  if (!hit) return false;

  const sender = senderJid(msg, sock);
  if (!sender) return false;
  let senderPn = sender;
  if (sender.endsWith('@lid')) {
    try { senderPn = await resolvePhoneJid(sock, sender); } catch { /* keep LID */ }
  }
  if (isOwnerMsg(msg, sock) || await isGroupAdmin(sock, chatId, senderPn)) return false;

  const canModerate = await botIsAdmin(sock, chatId);
  if (!canModerate) {
    // Can't enforce — announce once and STOP. Don't accumulate warnings while
    // powerless: otherwise a user racks up strikes they can't see enforced and
    // gets kicked the instant the bot is later promoted to admin.
    if (!adminNoticeSent.has(chatId)) {
      adminNoticeSent.add(chatId);
      try {
        await sock.sendMessage(chatId, {
          text: '🛡️ Antiword is on here, but I need *admin rights* to delete messages and remove repeat offenders.',
        });
      } catch { /* group may be gone */ }
    }
    return false;
  }

  try { await sock.sendMessage(chatId, { delete: msg.key }); } catch { /* already gone */ }

  const count = bumpWarn(chatId, senderPn);
  const limit = warnLimit();

  if (count >= limit) {
    try {
      await sock.groupParticipantsUpdate(chatId, [senderPn], 'remove');
      await sock.sendMessage(chatId, {
        text: `🚫 ${mentionTag(senderPn)} removed — ${count}/${limit} warnings (banned word: *${hit}*).`,
        mentions: [senderPn],
      });
      resetWarns(chatId, senderPn); // fresh start if they rejoin
      return true;
    } catch { /* fall through to warn text if removal failed */ }
  }
  try {
    await sock.sendMessage(chatId, {
      text: `⚠️ ${mentionTag(senderPn)} that word is banned here. Warning ${count}/${limit}.`,
      mentions: [senderPn],
    });
  } catch { /* group may be gone */ }
  return true;
}
