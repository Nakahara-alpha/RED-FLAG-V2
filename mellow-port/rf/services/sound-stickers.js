// Remembers sound stickers so ".asticker mute / audio / grab" work on them.
//
// When someone replies to a sound sticker, WhatsApp's quoted copy is a plain
// sticker: the sound is left out. It is only in the original message. So every
// sound sticker seen (or sent) is saved here by message ID — just the download
// details, a few hundred bytes, not the media — and looked up on a reply.
//
// If one was never seen (sent while the bot was off, or before this existed),
// askPhone() asks the owner's phone for the original message again, the same way
// WhatsApp Web fills in a message it could not read.
//
// Looked up by message ID only, never by picture: the same picture also exists
// as a silent sticker (muted copies, or before a sound was added to it).
import { getDb } from '../db/queries.js';
import { unwrapMessage } from '../lib/helpers.js';
import { ensureAudioStickerProto, soundStickerOf } from '../lib/audio-sticker.js';

const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // WhatsApp deletes old media around then
const PHONE_WAIT_MS = 15000;
let readyFor = null, live = null;
const asked = new Map(); // message ID → finish(message arrived)

function table(db) {
  if (readyFor !== db) {
    db.prepare('CREATE TABLE IF NOT EXISTS sound_stickers (msg_id TEXT PRIMARY KEY, sticker BLOB NOT NULL, ts INTEGER NOT NULL)').run();
    db.prepare('DELETE FROM sound_stickers WHERE ts < ?').run(Date.now() - KEEP_MS);
    readyFor = db;
  }
  return db;
}

/** Save one sound sticker (`node` = its stickerMessage, sound included). */
export function rememberSoundSticker(proto, msgId, node, now = Date.now()) {
  if (!msgId || !node?.audioMessage) return false;
  ensureAudioStickerProto(proto);
  const { contextInfo, ...rest } = node; // who/what it replied to isn't needed
  const bytes = proto.Message.StickerMessage.encode(rest).finish();
  table(getDb()).prepare('INSERT OR REPLACE INTO sound_stickers (msg_id, sticker, ts) VALUES (?,?,?)').run(String(msgId), Buffer.from(bytes), now);
  return true;
}

/** The full sticker behind a replied message ID, or null. */
export function recallSoundSticker(proto, msgId) {
  if (!msgId) return null;
  try {
    const row = table(getDb()).prepare('SELECT sticker FROM sound_stickers WHERE msg_id=?').get(String(msgId));
    if (!row) return null;
    ensureAudioStickerProto(proto);
    const node = proto.Message.StickerMessage.decode(row.sticker);
    return node?.audioMessage ? node : null;
  } catch (e) {
    console.error('[RF-AST] could not look up a sound sticker:', e?.message || e);
    return null;
  }
}

/** Watch incoming messages (own phone included) for sound stickers. */
export function watchSoundStickers(sock, proto) {
  ensureAudioStickerProto(proto);
  live = sock;
  sock.ev.on('messages.upsert', (ev) => {
    for (const m of ev?.messages || []) {
      try {
        const node = soundStickerOf(unwrapMessage(m?.message));
        if (node && rememberSoundSticker(proto, m.key?.id, node)) console.log('[RF-AST] sound sticker remembered');
      } catch (e) { console.error('[RF-AST] could not remember a sound sticker:', e?.message || e); }
      if (m?.message) asked.get(m.key?.id)?.();
    }
  });
}

/**
 * Get the original of a replied sticker from the phone.
 * @returns {Promise<{ node: object|null, answered: boolean }>} answered=false: the phone didn't reply (offline?)
 */
export async function askPhone(proto, key, { sock = live, waitMs = PHONE_WAIT_MS } = {}) {
  if (!key?.id || !key.remoteJid || typeof sock?.requestPlaceholderResend !== 'function') return { node: null, answered: false };
  let timer;
  const arrived = new Promise((resolve) => {
    asked.set(key.id, () => resolve(true));
    timer = setTimeout(() => resolve(false), waitMs);
  });
  try {
    Promise.resolve(sock.requestPlaceholderResend(key)).catch((e) => console.warn('[RF-AST] could not ask the phone:', e?.message || e));
    const answered = await arrived;
    const node = recallSoundSticker(proto, key.id);
    console.log(`[RF-AST] asked the phone for a sticker: ${node ? 'got its sound' : answered ? 'it has no sound' : 'no answer'}`);
    return { node, answered: answered || !!node };
  } finally {
    clearTimeout(timer);
    asked.delete(key.id);
  }
}

/** The replied message's key. Mellow's own store has the exact one; else work it out from the reply. */
export async function quotedKey(sock, chatId, ctx) {
  const id = ctx?.stanzaId;
  if (!id) return null;
  try {
    const lib = await import('../../lib/store.js');
    const key = (lib.store || lib.default)?.getMessage?.(id)?.key;
    if (key?.remoteJid) return { remoteJid: key.remoteJid, id, fromMe: !!key.fromMe, ...(key.participant ? { participant: key.participant } : {}) };
  } catch { /* not stored */ }
  const user = (j) => String(j || '').split('@')[0].split(':')[0];
  const mine = [sock?.user?.id, sock?.user?.lid].map(user).filter(Boolean).includes(user(ctx.participant));
  const remoteJid = ctx.remoteJid || chatId;
  return { remoteJid, id, fromMe: mine, ...(remoteJid.endsWith('@g.us') && ctx.participant ? { participant: ctx.participant } : {}) };
}
