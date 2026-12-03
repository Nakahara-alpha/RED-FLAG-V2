// View-once TEXT support (WhatsApp, Nov 2026) + view-once auto-capture.
//
//   .vo <text>                 send <text> as a view-once text in this chat
//   .vo (reply to a text)      re-send the replied text as view-once
//   .vo to <number> <text>     send a view-once text to another number
//   .antivo on|off             auto-save view-once messages from this chat
//   .antivo global on|off      ...from every chat
//   .antivo mode all|text      capture text + media (default) or text only
//   .antivo to me|here|<number>  where the copies go: your DM (default), this
//                              chat (e.g. a private vault group), or any number
//   .antivo status
//
// Reveal (.vv) of view-once text lives in plugins/vv.js via revealQuotedText().
// Captured/revealed copies always go to the owner's own DM, never the chat.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateWAMessageFromContent, downloadMediaMessage, downloadContentFromMessage } from '@whiskeysockets/baileys';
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

// Where captured view-onces go: 'me' (the owner's DM, default), another
// number's DM, or a chat such as a private "vault" group. One setting for all
// chats, like antidelete's destination.
export function antivoTarget() {
  const t = getConfig(GLOBAL, 'antivo_to', 'me');
  return !t || t === 'me' ? null : t;
}
/** Send a capture to the chosen place — never back into the chat it came from. */
async function deliverCapture(sock, sourceChat, content) {
  const payload = typeof content === 'string' ? { text: content } : content;
  const to = antivoTarget();
  if (!to || to === sourceChat) return dmOwner(sock, payload); // reposting it there would show it to everyone
  try {
    return await sock.sendMessage(to, payload);
  } catch (e) {
    console.error(`[RF-VV] couldn't deliver a view-once to ${to}: ${e.message} — sent to your DM instead`);
    return dmOwner(sock, payload);
  }
}

/** Passive hook: forward an incoming view-once (text, and media unless mode=text) to the chosen place (default: owner's DM). */
export async function captureViewOnce(sock, m, { prefetched } = {}) {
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
    await deliverCapture(sock, chatId, formatRevealedText(info.text, { from, where, when }));
    return true;
  }
  const size = Number(info.node?.fileLength?.toString?.() ?? info.node?.fileLength ?? 0);
  if (size > MAX_CAPTURE_BYTES) {
    await deliverCapture(sock, chatId, `👁️ View-once ${info.kind} from ${from} in ${where} was too large to save.`);
    return true;
  }
  let buffer = prefetched;
  if (!buffer?.length) try { buffer = await downloadMediaMessage(m, 'buffer', {}); }
  catch (e) {
    await deliverCapture(sock, chatId, `👁️ View-once ${info.kind} from ${from} in ${where} couldn't be downloaded (${e.message}).`);
    return true;
  }
  const header = `👁️ *View-once ${info.kind}*\nFrom: ${from}\nChat: ${where}\nSent: ${when}`;
  const caption = info.text ? `${header}\n\n${info.text}` : header;
  const payload = mediaPayload(info.kind, buffer, info.node, caption);
  if (!payload) return false;
  await deliverCapture(sock, chatId, payload);
  // audio/stickers carry no caption — send the details separately.
  if (info.kind === 'audio' || info.kind === 'sticker') await deliverCapture(sock, chatId, header);
  return true;
}

// ── view-once MEDIA: save on arrival, reveal in layers ──────────────────────
// .vv used to download through the copy of the view-once quoted in the owner's
// reply. Newer WhatsApp builds strip the media key from that quoted copy, and
// the server deletes view-once media once it is opened, so .vv failed. Now:
//   1. every view-once photo/video/voice that reaches the bot is downloaded at
//      once into rf/data/viewonce/ (VV_CACHE_HOURS, default 48h, 300 MB cap);
//   2. .vv reveals from that cache, then from the quoted copy (if it still has
//      a key), then from the original in Mellow's message store;
//   3. it logs which layer failed and why.
const VV_DIR = () => process.env.VV_CACHE_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'viewonce');
const VV_TTL_MS = () => (Number(process.env.VV_CACHE_HOURS) || 48) * 3600 * 1000;
const VV_CAP_BYTES = 300 * 1024 * 1024;
const safeId = (id) => String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);

/** Turn a JSON-revived binary field (Buffer JSON, {0:..,1:..}, base64) back into bytes. */
export function toBytes(v) {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === 'string') return v ? Buffer.from(v, 'base64') : null;
  if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length && keys.every((k) => /^\d+$/.test(k))) return Buffer.from(keys.sort((a, b) => a - b).map((k) => v[k]));
  }
  return null;
}
const hasKey = (node) => (toBytes(node?.mediaKey)?.length || 0) > 0;
function downloadable(node) {
  return { ...node, mediaKey: toBytes(node.mediaKey), fileSha256: toBytes(node.fileSha256), fileEncSha256: toBytes(node.fileEncSha256) };
}
async function streamToBuffer(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

function pruneCache(dir) {
  try {
    const now = Date.now();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.bin')).map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { f, size: st.size, at: st.mtimeMs };
    }).sort((a, b) => b.at - a.at);
    let total = 0;
    for (const x of files) {
      total += x.size;
      if (now - x.at > VV_TTL_MS() || total > VV_CAP_BYTES) {
        fs.rmSync(path.join(dir, x.f), { force: true });
        fs.rmSync(path.join(dir, x.f.replace(/\.bin$/, '.json')), { force: true });
      }
    }
  } catch { /* best effort */ }
}

/** Save an incoming view-once's media right away. Returns { buffer } or null. */
export async function cacheViewOnceMedia(sock, m, deps = {}) {
  if (process.env.VV_CACHE === '0') return null;
  const chatId = m?.key?.remoteJid;
  if (!chatId || chatId === 'status@broadcast' || !m.message || !m.key.id) return null;
  const info = viewOnceInfo(m.message);
  if (!info.viewOnce || !info.node || info.kind === 'text') return null;
  const size = Number(info.node.fileLength?.toString?.() ?? info.node.fileLength ?? 0);
  if (size > MAX_CAPTURE_BYTES) return null;
  const dir = VV_DIR();
  const id = safeId(m.key.id);
  if (fs.existsSync(path.join(dir, `${id}.bin`))) return { buffer: fs.readFileSync(path.join(dir, `${id}.bin`)) };
  let buffer;
  try {
    buffer = await (deps.downloadMediaMessage || downloadMediaMessage)(m, 'buffer', {});
  } catch (e) {
    console.error(`[RF-VV] view-once ${info.kind} arrived but couldn't be saved (key present: ${hasKey(info.node)}): ${e.message}`);
    return null;
  }
  if (!buffer?.length) return null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${id}.bin`), buffer, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    kind: info.kind, mimetype: info.node.mimetype, caption: info.node.caption || '', ptt: !!info.node.ptt,
    fileName: info.node.fileName, chat: chatId, at: Date.now(),
  }), { mode: 0o600 });
  pruneCache(dir);
  return { buffer };
}

/**
 * Get the media of a quoted view-once: cache → quoted copy → stored original.
 * Returns { ok:true, buffer, kind, node, source } or { ok:false, reason, detail }.
 *   reason: 'not-view-once' | 'no-key' (nothing had a usable key) | 'expired' (WhatsApp deleted it)
 */
export async function resolveViewOnceMedia(quotedMessage, stanzaId, deps = {}) {
  const info = viewOnceInfo(quotedMessage);
  const tried = [];
  let expired = false;
  const id = safeId(stanzaId);

  // 1) saved on arrival
  if (id) {
    try {
      const dir = VV_DIR();
      const bin = path.join(dir, `${id}.bin`);
      if (fs.existsSync(bin)) {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
        return { ok: true, buffer: fs.readFileSync(bin), kind: meta.kind, node: meta, source: 'cache' };
      }
      tried.push('cache: not saved');
    } catch (e) { tried.push(`cache: ${e.message}`); }
  }

  const download = deps.downloadContentFromMessage || downloadContentFromMessage;
  const attempt = async (label, node, kind) => {
    if (!hasKey(node)) { tried.push(`${label}: no media key`); return null; }
    try {
      const buffer = await streamToBuffer(await download(downloadable(node), kind));
      if (buffer.length) return buffer;
      tried.push(`${label}: empty`);
    } catch (e) {
      tried.push(`${label}: ${e.message}`);
      if (/\b(403|404|410)\b|gone|not found/i.test(e.message)) expired = true;
    }
    return null;
  };

  // 2) the quoted copy in the reply
  if (info.node && info.kind !== 'text' && (info.viewOnce || info.wrapped)) {
    const buffer = await attempt('quote', info.node, info.kind);
    if (buffer) return { ok: true, buffer, kind: info.kind, node: info.node, source: 'quote' };
  }

  // 3) the original, as Mellow's store saved it when it arrived
  if (id) {
    try {
      const getStored = deps.getStoredMessage || (async (mid) => (await import('../../lib/store.js')).default.getMessage(mid));
      const stored = await getStored(stanzaId);
      const orig = stored?.message ? viewOnceInfo(stored.message) : null;
      if (!orig) tried.push('store: original not saved');
      else if (!orig.node || orig.kind === 'text') tried.push('store: no media in original');
      else {
        const buffer = await attempt('store', orig.node, orig.kind);
        if (buffer) return { ok: true, buffer, kind: orig.kind, node: orig.node, source: 'store' };
      }
    } catch (e) { tried.push(`store: ${e.message}`); }
  }

  const isVo = info.viewOnce || info.wrapped || info.empty;
  const reason = !isVo ? 'not-view-once' : expired ? 'expired' : 'no-key';
  return { ok: false, reason, detail: tried.join(' | ') };
}

/** User-facing explanation for a failed reveal. */
export function revealFailureText(reason) {
  if (reason === 'expired') return '👁️ WhatsApp already deleted that view-once from its servers (it was opened, or it\'s too old), and the bot hadn\'t saved it.';
  if (reason === 'no-key') return '👁️ Newer WhatsApp hides the key for view-once media in replies, and the bot hadn\'t saved this one when it arrived (it may have come in while the bot was offline). New view-once messages are saved automatically, so .vv works on those.';
  return 'Quoted message is not a view-once message.';
}

async function targetLabel(sock, to, chatId) {
  if (!to) return 'your DM';
  if (to === chatId) return 'this chat';
  if (to.endsWith('@g.us')) {
    try { return `the group *${(await groupMeta(sock, to))?.subject || 'group'}*`; } catch { return 'a group'; }
  }
  return `+${jidNum(to)}'s DM`;
}

async function setAntivoTarget(sock, msg, raw) {
  const chatId = msg.key.remoteJid;
  const p = PREFIX();
  if (!msg.key.fromMe) return reply(sock, msg, '👁️ Only the bot owner\'s own WhatsApp can choose where saved view-onces go.');
  const v = raw.toLowerCase();
  const selfChat = !chatId.endsWith('@g.us') && [sock?.user?.id, sock?.user?.lid].filter(Boolean).some(j => jidNum(j) === jidNum(chatId));
  let to;
  if (!raw) {
    return reply(sock, msg, `👁️ Saved view-onces go to *${await targetLabel(sock, antivoTarget(), chatId)}*.\n` +
      `• *${p}antivo to me* — your DM\n• *${p}antivo to here* — this chat (use a private group)\n• *${p}antivo to 2348012345678* — any number`);
  }
  if (['me', 'dm', 'mine', 'myself', 'reset'].includes(v) || (['here', 'this'].includes(v) && selfChat)) to = 'me';
  else if (['here', 'this', 'this chat', 'this group'].includes(v)) to = chatId;
  else if (/@(g\.us|s\.whatsapp\.net|lid)$/.test(v)) to = v;
  else {
    const n = raw.replace(/\D/g, '');
    if (n.length < 7 || n.length > 15) return reply(sock, msg, `👁️ That isn't a number I can use. Try *${p}antivo to me*, *${p}antivo to here* or *${p}antivo to 2348012345678*.`);
    if (n.startsWith('0')) return reply(sock, msg, '👁️ Use the full international number (country code, no leading 0), e.g. 2348012345678.');
    to = `${n}@s.whatsapp.net`;
  }
  setConfig(GLOBAL, 'antivo_to', to);
  const where = await targetLabel(sock, to === 'me' ? null : to, chatId);
  const warn = to !== 'me' && to.endsWith('@g.us') ? '\n_Everyone in that group will see them, so use a private group. A view-once sent IN that group still only goes to your DM._' : '';
  return reply(sock, msg, `👁️ Saved view-onces now go to *${where}*.${warn}`);
}

async function handleAntivo(sock, msg, args = []) {
  const chatId = msg.key.remoteJid;
  const p = PREFIX();
  const [a, b] = args.map(x => String(x || '').toLowerCase());
  const yes = v => ['on', 'enable', '1', 'true'].includes(v);
  const no = v => ['off', 'disable', '0', 'false'].includes(v);

  if (['to', 'dest', 'send', 'target', 'where'].includes(a)) return setAntivoTarget(sock, msg, args.slice(1).join(' ').trim());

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
    return reply(sock, msg, `👁️ View-once auto-save is *${yes(a) ? 'ON' : 'OFF'}* in this chat.${yes(a) ? ` Copies go to ${await targetLabel(sock, antivoTarget(), chatId)}.` : ''}`);
  }
  const here = isToggled(chatId, 'antivo', false);
  const global = isToggled(GLOBAL, 'antivo', false);
  const mode = getConfig(GLOBAL, 'antivo_mode', 'all');
  return reply(sock, msg,
    `👁️ *View-once auto-save*\n` +
    `This chat: *${here ? 'ON' : 'OFF'}* · Global: *${global ? 'ON' : 'OFF'}* · Mode: *${mode}*\n` +
    `Saved to: *${await targetLabel(sock, antivoTarget(), chatId)}*\n\n` +
    `• *${p}antivo on/off* — this chat\n` +
    `• *${p}antivo global on/off* — every chat\n` +
    `• *${p}antivo mode all/text* — what to capture\n` +
    `• *${p}antivo to me / here / <number>* — where copies go\n\n` +
    `A copy never goes back into the chat it came from.`);
}

export const commands = [
  { name: 'vo', aliases: ['votext', 'once'], execute: handleVo },
  { name: 'antivo', aliases: ['antiviewonce', 'avo'], execute: handleAntivo },
];
