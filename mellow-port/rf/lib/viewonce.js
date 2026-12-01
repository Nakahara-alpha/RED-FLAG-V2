// View-once helpers shared by .vv, .vo, antivo auto-capture and NEXUS.
//
// WhatsApp added view-once TEXT (Nov 2026). On the wire it is an
// extendedTextMessage carrying `viewOnce: true` (WAProto field 30), usually
// inside a viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension
// wrapper. Media view-once keeps the old shape (imageMessage.viewOnce etc.).
// Everything here is pure (no socket, no DB) so it is easy to test.

const WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'];
const OUTER = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage', 'associatedChildMessage'];
export const MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];

/** Strip disappearing/edit/view-once wrappers (bounded), reporting whether a view-once wrapper was seen. */
export function peel(message) {
  let content = message, wrapped = false;
  for (let i = 0; content && i < 8; i++) {
    // A wrapper key alone proves view-once, even when WhatsApp stripped its body.
    const w = WRAPPERS.find(k => content[k]);
    if (w) { wrapped = true; content = content[w].message || {}; continue; }
    const o = OUTER.find(k => content[k]?.message);
    if (o) { content = content[o].message; continue; }
    break;
  }
  return { content: content || null, wrapped };
}

/**
 * Describe a (possibly wrapped) message's view-once state.
 * Returns { viewOnce, kind: 'text'|'image'|'video'|'audio'|'document'|'sticker'|null,
 *           text, node, mediaKey, wrapped, empty }.
 * `empty` = a view-once wrapper whose content WhatsApp withheld (common in
 * quoted copies), so callers can fall back to the message cache.
 */
export function viewOnceInfo(message) {
  const { content, wrapped } = peel(message);
  const base = { viewOnce: false, kind: null, text: '', node: null, mediaKey: null, wrapped, empty: false };
  if (!content) return base;
  const mediaKey = MEDIA_KEYS.find(k => content[k]);
  if (mediaKey) {
    const node = content[mediaKey];
    return {
      ...base, node, mediaKey,
      kind: mediaKey.replace('Message', ''),
      text: node.caption || '',
      viewOnce: wrapped || node.viewOnce === true,
    };
  }
  const ext = content.extendedTextMessage;
  if (ext || typeof content.conversation === 'string') {
    const text = ext?.text ?? content.conversation ?? '';
    return { ...base, node: ext || null, kind: 'text', text, viewOnce: wrapped || ext?.viewOnce === true };
  }
  // A wrapper with nothing readable inside.
  return { ...base, viewOnce: wrapped, empty: wrapped };
}

/**
 * Raw message content for a view-once text. Shape is overridable without a code
 * change (VIEWONCE_TEXT_WRAPPER=v2|v1|ext|none) in case WhatsApp's clients turn
 * out to expect a different wrapper — the inner viewOnce flag is always set.
 */
export function buildViewOnceText(text, { contextInfo, wrapper = process.env.VIEWONCE_TEXT_WRAPPER } = {}) {
  const extendedTextMessage = { text: String(text), viewOnce: true };
  if (contextInfo) extendedTextMessage.contextInfo = contextInfo;
  const inner = { extendedTextMessage };
  const mode = String(wrapper || 'v2').toLowerCase();
  if (mode === 'none') return inner;
  if (mode === 'v1') return { viewOnceMessage: { message: inner } };
  if (mode === 'ext') return { viewOnceMessageV2Extension: { message: inner } };
  return { viewOnceMessageV2: { message: inner } };
}

/** sendMessage payload that re-sends downloaded view-once media as a normal message. */
export function mediaPayload(kind, buffer, node = {}, caption = node.caption || '') {
  if (kind === 'image') return { image: buffer, caption };
  if (kind === 'video') return { video: buffer, caption };
  if (kind === 'audio') return { audio: buffer, mimetype: node.mimetype || 'audio/ogg; codecs=opus', ptt: !!node.ptt };
  if (kind === 'sticker') return { sticker: buffer };
  if (kind === 'document') return { document: buffer, fileName: node.fileName || 'file', mimetype: node.mimetype || 'application/octet-stream', caption };
  return null;
}

/** The context (quote) info of the command message itself, wherever WhatsApp put it. */
export function commandContext(msg) {
  const { content } = peel(msg?.message);
  return Object.values(content || {}).find(n => n && typeof n === 'object' && n.contextInfo)?.contextInfo || null;
}

/** Text block used when a view-once text is revealed or captured. */
export function formatRevealedText(text, { from, where, when } = {}) {
  const meta = [from && `From: ${from}`, where && `Chat: ${where}`, when && `Sent: ${when}`].filter(Boolean);
  return `👁️ *View-once text*${meta.length ? `\n${meta.join('\n')}` : ''}\n\n${text}`;
}
