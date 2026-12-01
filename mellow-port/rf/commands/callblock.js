// .callblock — end calls from chosen chats automatically.
//
// The bot is a linked device on your number, so every incoming call also
// reaches it. When the caller (or the group a group call starts in) is on the
// list, the bot declines it the moment it rings. Declining on one device ends
// it on all of them, so your phone stops ringing and the caller sees it rejected.
//
//   .callblock                     in someone's chat: block calls from them
//   .callblock @user / reply / <number>
//   .callblock group               in a group: block group calls started here
//   .callblock list                what's blocked (+ how many calls each)
//   .callblock off [n|@user|number]  unblock (bare in a chat = that chat)
//   .callblock all on|off          decline EVERY call (do-not-disturb)
//   .callblock msg <text> | off    auto-reply to a declined caller
//   .callblock notify on|off       DM you when a call is declined (default on)
//
// Owner only (it's your phone's calls). Works with LID-addressed chats: a
// person is matched by phone number and by LID.
import { reply, PREFIX, dmOwner, resolvePhoneJid } from '../lib/helpers.js';
import { GLOBAL, getConfig, setConfig } from '../db/queries.js';

const KEY = 'callblock';
const NOTIFY_EVERY_MS = 60 * 60 * 1000;   // tell you about the same caller at most hourly
const MSG_EVERY_MS = 10 * 60 * 1000;      // auto-reply the same caller at most every 10 min
const STALE_CALL_MS = 60 * 1000;          // an offer replayed after a reconnect is long over
const log = (...a) => console.log('[RF-CALL]', ...a);

const userOf = (jid) => String(jid || '').split('@')[0].split(':')[0];
const isLid = (jid) => /@lid$/.test(String(jid || ''));
const isPn = (jid) => /@s\.whatsapp\.net$/.test(String(jid || ''));

export function loadCallblock(deps = {}) {
  const raw = (deps.getConfig || getConfig)(GLOBAL, KEY, null);
  let cfg = {};
  try { cfg = raw ? JSON.parse(raw) : {}; } catch { cfg = {}; }
  return { all: false, notify: true, msg: '', list: [], declined: 0, ...cfg, list: Array.isArray(cfg.list) ? cfg.list : [] };
}
function save(cfg, deps = {}) { (deps.setConfig || setConfig)(GLOBAL, KEY, JSON.stringify(cfg)); }

/** Every id a jid is known by: pn:<number>, lid:<lid> (both when the mapping knows). */
export async function idsFor(sock, jid) {
  const ids = new Set();
  if (!jid) return ids;
  const map = sock?.signalRepository?.lidMapping;
  if (isPn(jid) || /^\d+$/.test(String(jid))) {
    const pn = userOf(jid);
    ids.add(`pn:${pn}`);
    try { const lid = await map?.getLIDForPN?.(`${pn}@s.whatsapp.net`); if (lid) ids.add(`lid:${userOf(lid)}`); } catch { /* mapping unavailable */ }
  } else if (isLid(jid)) {
    ids.add(`lid:${userOf(jid)}`);
    try { const pn = await resolvePhoneJid(sock, `${userOf(jid)}@lid`); if (isPn(pn)) ids.add(`pn:${userOf(pn)}`); } catch { /* mapping unavailable */ }
  }
  return ids;
}

/** Who a call is from, as ids (caller + group for group calls). */
export async function callIds(sock, call) {
  const ids = new Set();
  for (const jid of [call.from, call.callerPn, call.chatId]) {
    if (!jid || /@g\.us$/.test(jid) || /@call$/.test(jid)) continue;
    for (const id of await idsFor(sock, jid)) ids.add(id);
  }
  if (call.groupJid) ids.add(`group:${call.groupJid}`);
  return ids;
}

const labelOfIds = (ids) => {
  const pn = [...ids].find((i) => i.startsWith('pn:'));
  return pn ? `+${pn.slice(3)}` : [...ids][0]?.replace(/^lid:/, 'LID ') || 'unknown';
};

// ── the call hook (rfhooks: sock.ev.on('call')) ─────────────────────────────
const seen = new Map(); // call id → when handled (an offer can arrive twice)
const lastNotify = new Map(), lastMsg = new Map();

export async function handleCalls(sock, calls, deps = {}) {
  const cfg = loadCallblock(deps);
  if (!cfg.all && !cfg.list.length) return [];
  const now = (deps.now || Date.now)();
  const declined = [];
  for (const call of calls || []) {
    if (call?.status !== 'offer' || !call.id || seen.has(call.id)) continue;
    if (seen.size > 300) for (const [id, at] of seen) if (now - at > 10 * 60000) seen.delete(id);
    seen.set(call.id, now);
    const startedAt = call.date instanceof Date ? call.date.getTime() : Number(call.date) || now;
    if (call.offline && now - startedAt > STALE_CALL_MS) continue;

    const ids = await callIds(sock, call);
    const idx = cfg.list.findIndex((e) => (e.ids || []).some((id) => ids.has(id)));
    if (idx < 0 && !cfg.all) continue;
    const entry = idx >= 0 ? cfg.list[idx] : null;
    let timer = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => sock.rejectCall(call.id, call.from)),
        new Promise((_, no) => { timer = setTimeout(() => no(new Error('no answer from WhatsApp')), deps.timeoutMs || 10000); }),
      ]);
    } catch (e) {
      log(`couldn't decline call ${call.id}: ${e.message}`);
      continue;
    } finally {
      clearTimeout(timer);
    }
    const who = entry?.label || labelOfIds(ids);
    const kind = `${call.isVideo ? 'video ' : ''}${call.isGroup ? 'group ' : ''}call`;
    log(`declined a ${kind} from ${who}${entry ? '' : ' (all calls blocked)'}`);
    declined.push({ id: call.id, who, entry: idx >= 0 ? idx + 1 : null });

    // Count it (re-read so two calls at once don't lose a count).
    const fresh = loadCallblock(deps);
    fresh.declined = (fresh.declined || 0) + 1;
    const e2 = entry ? fresh.list.find((e) => (e.ids || []).some((id) => ids.has(id))) : null;
    if (e2) { e2.declined = (e2.declined || 0) + 1; e2.lastAt = now; }
    save(fresh, deps);

    const caller = call.isGroup ? null : (call.callerPn || call.from);
    const callerKey = [...ids].sort().join(',');
    if (cfg.msg && caller && now - (lastMsg.get(callerKey) || 0) >= MSG_EVERY_MS) {
      lastMsg.set(callerKey, now);
      const to = `${userOf(caller)}@${isLid(caller) ? 'lid' : 's.whatsapp.net'}`;
      try { await sock.sendMessage(to, { text: cfg.msg }); } catch (e) { log('auto-reply failed:', e.message); }
    }
    if (cfg.notify && now - (lastNotify.get(callerKey) || 0) >= NOTIFY_EVERY_MS) {
      lastNotify.set(callerKey, now);
      const p = PREFIX();
      await (deps.dmOwner || dmOwner)(sock,
        `📵 Declined a ${kind} from *${who}*${call.isGroup && entry?.kind !== 'group' && call.groupJid ? ' (in a group)' : ''}.\n` +
        `_${entry ? `${p}callblock off ${idx + 1}` : `${p}callblock all off`} to let calls through · ${p}callblock notify off to stop these notes_`);
    }
  }
  return declined;
}

// ── the command ──────────────────────────────────────────────────────────────
function targetJid(msg, mellow, args) {
  const ctx = mellow?.ctxInfo || msg.message?.extendedTextMessage?.contextInfo || {};
  if (ctx.mentionedJid?.length) return ctx.mentionedJid[0];
  if (ctx.participant) return ctx.participant;
  const num = (args || []).join('').replace(/\D/g, '');
  if (num.length >= 8 && num.length <= 15) return `${num}@s.whatsapp.net`;
  return null;
}

function listText(cfg, p) {
  const rows = cfg.list.map((e, i) =>
    `${i + 1}. ${e.kind === 'group' ? '👥' : '👤'} *${e.label}*${e.declined ? ` · ${e.declined} declined` : ''}`);
  return [
    `📵 *Call block*${cfg.all ? ' · *ALL calls are being declined*' : ''}`,
    rows.length ? rows.join('\n') : '_Nobody blocked yet._',
    `Auto-reply: ${cfg.msg ? `"${cfg.msg}"` : 'off'} · Notes to you: ${cfg.notify ? 'on' : 'off'}${cfg.declined ? ` · ${cfg.declined} declined so far` : ''}`,
    '',
    `• *${p}callblock* in someone's chat, or *${p}callblock @user* / reply / number: block their calls`,
    `• *${p}callblock group*: block group calls started in this group`,
    `• *${p}callblock off <n>*: unblock · *${p}callblock all on|off*: decline every call`,
    `• *${p}callblock msg <text>*: auto-reply to declined callers · *${p}callblock notify off*`,
  ].join('\n');
}

export async function handleCallblock(sock, msg, args = [], mellow = {}, deps = {}) {
  const p = PREFIX();
  if (!msg.key.fromMe) return reply(sock, msg, '📵 Call block only works from the bot owner\'s own WhatsApp.');
  const chat = msg.key.remoteJid || '';
  const isGroup = chat.endsWith('@g.us');
  const self = userOf(sock?.user?.id);
  const isSelfChat = !isGroup && (userOf(chat) === self || (sock?.user?.lid && userOf(chat) === userOf(sock.user.lid)));
  const sub = String(args[0] || '').toLowerCase();
  const rest = args.slice(1);
  const cfg = loadCallblock(deps);

  if (sub === 'list' || sub === 'status' || (!sub && !targetJid(msg, mellow, []) && (isGroup || isSelfChat))) {
    return reply(sock, msg, listText(cfg, p));
  }

  if (sub === 'all' || sub === 'everyone' || sub === 'dnd') {
    const v = String(rest[0] || '').toLowerCase();
    if (!['on', 'off'].includes(v)) return reply(sock, msg, `📵 Decline every call: currently *${cfg.all ? 'on' : 'off'}*. Use *${p}callblock all on* or *off*.`);
    cfg.all = v === 'on';
    save(cfg, deps);
    return reply(sock, msg, cfg.all
      ? `📵 *All calls will be declined* until you send *${p}callblock all off*. _Tip: ${p}task daily 23:00 callblock all on + ${p}task daily 7am callblock all off = nightly do-not-disturb._`
      : '📞 Calls are back on (the people on your call block list are still declined).');
  }

  if (sub === 'msg' || sub === 'message' || sub === 'reply') {
    const text = rest.join(' ').trim();
    if (!text) return reply(sock, msg, `📵 Auto-reply: ${cfg.msg ? `"${cfg.msg}"` : 'off'}. Set it with *${p}callblock msg I can't take calls, text me*.`);
    cfg.msg = /^(off|none|clear)$/i.test(text) ? '' : text.slice(0, 300);
    save(cfg, deps);
    return reply(sock, msg, cfg.msg ? `📵 Declined callers will get: "${cfg.msg}" (at most once every 10 min each).` : '📵 Auto-reply off.');
  }

  if (sub === 'notify' || sub === 'notes') {
    const v = String(rest[0] || '').toLowerCase();
    if (!['on', 'off'].includes(v)) return reply(sock, msg, `📵 Notes when a call is declined: *${cfg.notify ? 'on' : 'off'}*. Use *${p}callblock notify on|off*.`);
    cfg.notify = v === 'on';
    save(cfg, deps);
    return reply(sock, msg, `📵 Notes to you when a call is declined: *${v}*.`);
  }

  if (['off', 'remove', 'del', 'delete', 'unblock', 'allow', 'rm'].includes(sub)) {
    let idx = -1;
    if (/^\d{1,3}$/.test(rest[0] || '')) idx = Number(rest[0]) - 1;
    else {
      const t = targetJid(msg, mellow, rest);
      let ids = new Set();
      if (t) ids = await idsFor(sock, t);
      else if (isGroup) ids = new Set([`group:${chat}`]);
      else if (!isSelfChat) ids = await idsFor(sock, chat);
      idx = cfg.list.findIndex((e) => (e.ids || []).some((id) => ids.has(id)));
    }
    if (idx < 0 || idx >= cfg.list.length) return reply(sock, msg, `📵 That isn't on your call block list. See *${p}callblock list*.`);
    const [gone] = cfg.list.splice(idx, 1);
    save(cfg, deps);
    return reply(sock, msg, `📞 *${gone.label}* can call you again.`);
  }

  if (sub === 'group' || sub === 'gc') {
    if (!isGroup) return reply(sock, msg, `📵 Send *${p}callblock group* inside the group whose calls you want declined.`);
    if (cfg.list.some((e) => (e.ids || []).includes(`group:${chat}`))) return reply(sock, msg, '📵 Group calls here are already declined.');
    let name = 'this group';
    try { name = (await sock.groupMetadata?.(chat))?.subject || name; } catch { /* keep generic */ }
    cfg.list.push({ kind: 'group', ids: [`group:${chat}`], label: name, addedAt: (deps.now || Date.now)(), declined: 0 });
    save(cfg, deps);
    return reply(sock, msg, `📵 Group calls in *${name}* will be declined automatically. _${p}callblock off ${cfg.list.length} to undo._`);
  }

  // A person: @mention / reply / number, or the person whose chat this is.
  let jid = targetJid(msg, mellow, sub && sub !== 'add' && sub !== 'on' ? args : rest);
  if (!jid && !isGroup && !isSelfChat) jid = chat;
  if (!jid) return reply(sock, msg, listText(cfg, p));
  if (userOf(jid) === self) return reply(sock, msg, '📵 That\'s your own number.');
  const ids = await idsFor(sock, jid);
  if (!ids.size) return reply(sock, msg, '📵 I couldn\'t tell whose calls to block. Reply to their message, mention them, or give their number.');
  if (cfg.list.some((e) => (e.ids || []).some((id) => ids.has(id)))) return reply(sock, msg, '📵 Their calls are already declined.');
  const label = labelOfIds(ids);
  cfg.list.push({ kind: 'person', ids: [...ids], label, addedAt: (deps.now || Date.now)(), declined: 0 });
  save(cfg, deps);
  return reply(sock, msg, `📵 Calls from *${label}* will be ended automatically, voice and video. _${p}callblock off ${cfg.list.length} to undo._`);
}

export const commands = [{ name: 'callblock', aliases: ['blockcall', 'blockcalls', 'anticall', 'nocall'], execute: handleCallblock }];
