// View-once TEXT support (WhatsApp, Nov 2026) + view-once auto-capture.
//
//   .vo <text>                 send <text> as a view-once text in this chat
//   .vo (reply to a text)      re-send the replied text as view-once
//   .vo to <number> <text>     send a view-once text to another number
//   .antivo on|off             auto-save view-once messages from this chat
//   .antivo global on|off      ...from every chat
//   .antivo mode all|text      capture text + media (default) or text only
//   .antivo status
//
// Reveal (.vv) of view-once text lives in plugins/vv.js via revealQuotedText().
// Captured/revealed copies always go to the owner's own DM, never the chat.
import { generateWAMessageFromContent, downloadMediaMessage } from '@whiskeysockets/baileys';
import { reply, PREFIX, dmOwner, senderPhoneJid, resolvePhoneJid, jidNum, groupMeta, fmtDT } from '../lib/helpers.js';
import { GLOBAL, getConfig, setConfig, isToggled, getCachedMsg } from '../db/queries.js';
import { viewOnceInfo, buildViewOnceText, mediaPayload, commandContext, formatRevealedText } from '../lib/viewonce.js';

const MAX_TEXT = 4096;
const MAX_CAPTURE_BYTES = 50 * 1024 * 1024;

// ── sending ──────────────────────────────────────────────────────────────────
/** Send a view-once text. Returns the sent message key. Throws on failure. */
export async function sendViewOnceText(sock, jid, text, opts = {}) {
  const body = String(text ?? '').trim();
  if (!body) throw new Error('empty text');
  if (body.length > MAX_TEXT) throw new Error(`text is too long (${body.length}/${MAX_TEXT} characters)`);
  const content = buildViewOnceText(body, opts);
  const full = generateWAMessageFromContent(jid, content, { userJid: sock?.user?.id });
  await sock.relayMessage(jid, full.message, { messageId: full.key.id });
  return full.key;
}

function parseTarget(raw) {
  const s = String(raw || '').trim();
  if (/@(s\.whatsapp\.net|g\.us|lid)$/i.test(s)) return { jid: s, label: s.endsWith('@g.us') ? 'that group' : `+${jidNum(s)}` };
  const digits = s.replace(/\D/g, '');
  if (!digits) return { error: 'no number given' };
  if (digits[0] === '0') return { error: `${s} is in local form — use the country code (e.g. 234…)` };
  if (!/^\d{7,15}$/.test(digits)) return { error: `${s} isn't a valid international number` };
  return { jid: `${digits}@s.whatsapp.net`, label: `+${digits}` };
}

async function handleVo(sock, msg, args = [], mellow = {}) {
  const chatId = msg.key.remoteJid;
  const p = PREFIX();
  let target = { jid: chatId, label: 'this chat' };
  let words = [...args];

  if (words[0]?.toLowerCase() === 'to') {
    target = parseTarget(words[1]);
    if (target.error) return reply(sock, msg, `👁️ ${target.error}.\nUsage: *${p}vo to 2348012345678 your message*`);
    words = words.slice(2);
  }

  let text = words.join(' ').trim();
  if (!text) {
    const ctx = commandContext(msg);
    const quoted = viewOnceInfo(mellow.quotedMessage || ctx?.quotedMessage);
    if (quoted.kind === 'text') text = quoted.text.trim();
  }
  if (!text) {
    return reply(sock, msg,
      `👁️ *View-once text*\n\n` +
      `• *${p}vo <text>* — send it here as view-once\n` +
      `• reply to a text with *${p}vo* — re-send that text as view-once\n` +
      `• *${p}vo to <number> <text>* — send it to someone else`);
  }

  try {
    await sendViewOnceText(sock, target.jid, text);
  } catch (err) {
    return reply(sock, msg, `👁️ Couldn't send the view-once text: ${err.message}`);
  }
  // Remove the visible ".vo secret" command so only the view-once remains.
  if (target.jid === chatId && msg.key.fromMe && process.env.VO_KEEP_COMMAND !== '1') {
    try { await sock.sendMessage(chatId, { delete: msg.key }); } catch { /* best effort */ }
  } else if (target.jid !== chatId) {
    return reply(sock, msg, `👁️ View-once text sent to ${target.label}.`);
  }
}

// ── reveal (used by .vv and NEXUS) ───────────────────────────────────────────
/**
 * Work out the text of a quoted view-once text. Falls back to the live message
 * cache when WhatsApp withheld the text from the quoted copy (it often does).
 * Returns { ok, text, info } or { ok:false, reason }.
 */
export function quotedViewOnceText(quotedMessage, stanzaId, cacheLookup = getCachedMsg) {
  const info = viewOnceInfo(quotedMessage);
  if (info.kind === 'text' && info.viewOnce && info.text) return { ok: true, text: info.text, info };
  if (info.kind && info.kind !== 'text') return { ok: false, reason: 'media', info };
  if (info.kind === 'text' && !info.viewOnce) return { ok: false, reason: 'not-view-once', info };
  // Withheld or empty view-once: try the cache by message id.
  if (stanzaId) {
    let row = null;
    try { row = cacheLookup(stanzaId); } catch { /* cache unavailable */ }
    if (row?.content && (!row.type || row.type === 'text')) return { ok: true, text: row.content, info, cached: row };
  }
  return { ok: false, reason: info.viewOnce ? 'withheld' : 'not-view-once', info };
}

// ── auto-capture ─────────────────────────────────────────────────────────────
const seen = new Set();
function once(id) {
  if (seen.has(id)) return false;
  seen.add(id);
  if (seen.size > 500) seen.delete(seen.values().next().value);
  return true;
}

export function antivoEnabled(chatId) {
  return isToggled(chatId, 'antivo', false) || isToggled(GLOBAL, 'antivo', false);
}

async function chatLabel(sock, chatId) {
  if (!chatId.endsWith('@g.us')) return 'DM';
  try { return (await groupMeta(sock, chatId))?.subject || 'a group'; } catch { return 'a group'; }
}

/** Passive hook: forward an incoming view-once (text, and media unless mode=text) to the owner's DM. */
export async function captureViewOnce(sock, m) {
  const chatId = m?.key?.remoteJid;
  if (!chatId || chatId === 'status@broadcast' || m.key.fromMe || !m.message) return false;
  if (!antivoEnabled(chatId)) return false;
  const info = viewOnceInfo(m.message);
  if (!info.viewOnce || info.empty) return false;
  const textOnly = getConfig(GLOBAL, 'antivo_mode', 'all') === 'text';
  if (info.kind !== 'text' && textOnly) return false;
  if (!once(`${chatId}:${m.key.id}`)) return false;

  let sender = senderPhoneJid(m, sock);
  if (sender?.endsWith('@lid')) sender = await resolvePhoneJid(sock, sender);
  const from = `${m.pushName ? `${m.pushName} ` : ''}(+${jidNum(sender)})`;
  const where = await chatLabel(sock, chatId);
  const tsSec = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0);
  const when = fmtDT(tsSec > 0 ? tsSec * 1000 : Date.now());

  if (info.kind === 'text') {
    await dmOwner(sock, formatRevealedText(info.text, { from, where, when }));
    return true;
  }
  const size = Number(info.node?.fileLength?.toString?.() ?? info.node?.fileLength ?? 0);
  if (size > MAX_CAPTURE_BYTES) {
    await dmOwner(sock, `👁️ View-once ${info.kind} from ${from} in ${where} was too large to save.`);
    return true;
  }
  let buffer;
  try { buffer = await downloadMediaMessage(m, 'buffer', {}); }
  catch (e) {
    await dmOwner(sock, `👁️ View-once ${info.kind} from ${from} in ${where} couldn't be downloaded (${e.message}).`);
    return true;
  }
  const header = `👁️ *View-once ${info.kind}*\nFrom: ${from}\nChat: ${where}\nSent: ${when}`;
  const caption = info.text ? `${header}\n\n${info.text}` : header;
  const payload = mediaPayload(info.kind, buffer, info.node, caption);
  if (!payload) return false;
  await dmOwner(sock, payload);
  // audio/stickers carry no caption — send the details separately.
  if (info.kind === 'audio' || info.kind === 'sticker') await dmOwner(sock, header);
  return true;
}

async function handleAntivo(sock, msg, args = []) {
  const chatId = msg.key.remoteJid;
  const p = PREFIX();
  const [a, b] = args.map(x => String(x || '').toLowerCase());
  const yes = v => ['on', 'enable', '1', 'true'].includes(v);
  const no = v => ['off', 'disable', '0', 'false'].includes(v);

  if (a === 'global' && (yes(b) || no(b))) {
    setConfig(GLOBAL, 'antivo', yes(b) ? '1' : '0');
    return reply(sock, msg, `👁️ View-once auto-save is *${yes(b) ? 'ON for every chat' : 'OFF globally'}*.${no(b) ? ' (Chats you switched on individually still capture.)' : ''}`);
  }
  if (a === 'mode' && ['all', 'text'].includes(b)) {
    setConfig(GLOBAL, 'antivo_mode', b);
    return reply(sock, msg, `👁️ Auto-save now captures *${b === 'all' ? 'view-once text, photos, videos and voice notes' : 'view-once text only'}*.`);
  }
  if (yes(a) || no(a)) {
    setConfig(chatId, 'antivo', yes(a) ? '1' : '0');
    return reply(sock, msg, `👁️ View-once auto-save is *${yes(a) ? 'ON' : 'OFF'}* in this chat. Copies go to your DM only.`);
  }
  const here = isToggled(chatId, 'antivo', false);
  const global = isToggled(GLOBAL, 'antivo', false);
  const mode = getConfig(GLOBAL, 'antivo_mode', 'all');
  return reply(sock, msg,
    `👁️ *View-once auto-save*\n` +
    `This chat: *${here ? 'ON' : 'OFF'}* · Global: *${global ? 'ON' : 'OFF'}* · Mode: *${mode}*\n\n` +
    `• *${p}antivo on/off* — this chat\n` +
    `• *${p}antivo global on/off* — every chat\n` +
    `• *${p}antivo mode all/text* — what to capture\n\n` +
    `Saved copies go to your own DM, never back into the chat.`);
}

export const commands = [
  { name: 'vo', aliases: ['votext', 'once'], execute: handleVo },
  { name: 'antivo', aliases: ['antiviewonce', 'avo'], execute: handleAntivo },
];
