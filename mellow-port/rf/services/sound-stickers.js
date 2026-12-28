// Remembers sound stickers so ".asticker mute / audio / grab" work on them.
//
// When someone replies to a sound sticker, WhatsApp's quoted copy is a plain
// sticker: the sound is left out. It is only in the original message. So every
// sound sticker seen (or sent) is saved here by message ID — just the download
// details, a few hundred bytes, not the media — and looked up on a reply.
//
// Looked up by message ID only, never by picture: the same picture also exists
// as a silent sticker (muted copies, or before a sound was added to it).
import { getDb } from '../db/queries.js';
import { unwrapMessage } from '../lib/helpers.js';
import { ensureAudioStickerProto, soundStickerOf } from '../lib/audio-sticker.js';

const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // WhatsApp deletes old media around then
let readyFor = null;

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
  sock.ev.on('messages.upsert', (ev) => {
    for (const m of ev?.messages || []) {
      try {
        const node = soundStickerOf(unwrapMessage(m?.message));
        if (node && rememberSoundSticker(proto, m.key?.id, node)) console.log('[RF-AST] sound sticker remembered');
      } catch (e) { console.error('[RF-AST] could not remember a sound sticker:', e?.message || e); }
    }
  });
}
