// Sound ("audio") stickers — WhatsApp, Nov 2026.
//
// Baileys' WAProto has no fields for these yet. Mellow upstream (plugins/
// asticker.js, 26-28 Nov 2026) worked out the wire shape and teaches Baileys to
// encode it; this is a self-contained port so it runs on our deployed Mellow
// (which predates those upstream helpers):
//   Message.audioStickerMessage      = field 134 (FutureProofMessage)
//   StickerMessage.audioMessage      = field 26  (AudioMessage)
// The inner sticker is marked animated and carries an uploaded opus voice note.
import { spawn, execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';

export const STICKER_SECONDS = 15;
export const MAX_STICKER_BYTES = 900 * 1024;

/** Teach Baileys' protobuf encoder AND decoder the two missing fields.
 *  Idempotent; the encode half matches upstream Mellow's identical patch
 *  (same prototype marker), the decode half has its own marker. */
export function ensureAudioStickerProto(proto) {
  ensureAudioStickerDecode(proto);
  const { Message } = proto;
  if ('audioStickerMessage' in Message.prototype) return false;
  const encodeMessage = Message.encode;
  Message.encode = function encode(m, w) {
    w = encodeMessage.call(this, m, w);
    if (m.audioStickerMessage != null) {
      Message.FutureProofMessage.encode(m.audioStickerMessage, w.uint32(1074).fork()).ldelim(); // 134 << 3 | 2
    }
    return w;
  };
  const encodeSticker = Message.StickerMessage.encode;
  Message.StickerMessage.encode = function encode(m, w) {
    w = encodeSticker.call(this, m, w);
    if (m.audioMessage != null) Message.AudioMessage.encode(m.audioMessage, w.uint32(210).fork()).ldelim(); // 26 << 3 | 2
    return w;
  };
  Message.prototype.audioStickerMessage = null;
  Message.StickerMessage.prototype.audioMessage = null;
  return true;
}

// ── decoding incoming sound stickers ─────────────────────────────────────────
// protobufjs silently skips fields it doesn't know, so a received sound sticker
// (or one quoted in a reply) used to arrive with its sound thrown away. Wrap the
// decoders: after the normal decode, scan the same bytes for the missing field
// and decode it ourselves. Nested decodes (quoted messages) go through the same
// wrapped function because Baileys' generated code looks it up at call time.
function readVarint(buf, pos) {
  let result = 0, shift = 0, b;
  do {
    if (pos >= buf.length) return [result, pos];
    b = buf[pos++];
    result += (b & 0x7f) * 2 ** shift;
    shift += 7;
  } while (b & 0x80);
  return [result, pos];
}
/** First length-delimited occurrence of `field` at the top level of a protobuf message. */
export function findField(buf, field) {
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const f = Math.floor(tag / 8), wire = tag & 7;
    if (wire === 0) [, pos] = readVarint(buf, pos);
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      if (f === field) return buf.subarray(pos, pos + len);
      pos += len;
    } else return null; // groups (deprecated) — give up quietly
  }
  return null;
}
const hasBytes = (buf, a, b) => {
  for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === a && buf[i + 1] === b) return true;
  return false;
};
function wrapDecode(Type, field, tagBytes, attach) {
  const original = Type.decode;
  if (original.__rfAudioSticker) return;
  const wrapped = function decode(r, l, e) {
    const isReader = r && typeof r === 'object' && 'buf' in r && 'pos' in r;
    const buf = isReader ? r.buf : r;
    const start = isReader ? r.pos : 0;
    const out = original.call(this, r, l, e);
    try {
      const end = isReader ? r.pos : buf.length;
      const slice = buf.subarray(start, end);
      if (hasBytes(slice, tagBytes[0], tagBytes[1])) {
        const inner = findField(slice, field);
        if (inner) attach(out, inner);
      }
    } catch { /* never break normal decoding */ }
    return out;
  };
  wrapped.__rfAudioSticker = true;
  Type.decode = wrapped;
}
export function ensureAudioStickerDecode(proto) {
  const { Message } = proto;
  wrapDecode(Message, 134, [0xb2, 0x08], (m, bytes) => { m.audioStickerMessage = Message.FutureProofMessage.decode(bytes); });
  wrapDecode(Message.StickerMessage, 26, [0xd2, 0x01], (m, bytes) => { m.audioMessage = Message.AudioMessage.decode(bytes); });
}

/** The sticker node of a sound sticker in a (quoted) message, or null. */
export function soundStickerOf(message) {
  const st = message?.audioStickerMessage?.message?.stickerMessage || message?.stickerMessage;
  return st?.audioMessage ? st : null;
}

/** The raw message content for a sound sticker. */
export function buildAudioSticker(proto, stickerMessage, audioMessage) {
  const inner = proto.Message.create({ stickerMessage: { ...stickerMessage, isAnimated: true, audioMessage } });
  return {
    messageContextInfo: { messageSecret: randomBytes(32) },
    audioStickerMessage: { message: inner },
  };
}

// ── ffmpeg ───────────────────────────────────────────────────────────────────
// ffmpeg ≥ 6 ends every failure with the same "Error opening output files:
// Invalid argument"; the real reason is an earlier line. Pick that one.
const GENERIC_FFMPEG = /^(Error opening output files?\b|Error opening output file\b|Conversion failed!|Exiting normally)/i;
export function ffmpegReason(stderr, code) {
  const lines = String(stderr || '').split('\n').map(l => l.trim()).filter(Boolean);
  const line = (lines.find(l => !GENERIC_FFMPEG.test(l)) || lines[lines.length - 1] || `exit code ${code}`).replace(/^\[[^\]]+\]\s*/, '');
  return line;
}
/** "no sound/picture in it" errors, from any ffmpeg version. */
export const isNoStream = (e) => /does not contain any stream|matches no streams/i.test(String(e?.message || e));

export async function runFfmpeg(input, args, inExt, outExt, { spawnFn = spawn, timeoutMs = 120000 } = {}) {
  const base = path.join(os.tmpdir(), `rf-ast-${Date.now()}-${randomBytes(4).toString('hex')}`);
  // Never the same name in and out: a voice note (.ogg → .ogg) used to make
  // ffmpeg refuse to overwrite its own input ("Invalid argument").
  const src = `${base}-in.${inExt}`, out = `${base}-out.${outExt}`;
  await fs.promises.writeFile(src, input);
  try {
    await new Promise((resolve, reject) => {
      const ff = spawnFn('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, ...args, out]);
      let err = '';
      const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} reject(new Error('ffmpeg timed out')); }, timeoutMs);
      ff.stderr?.on('data', d => { err += d; });
      ff.on('error', e => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new Error('ffmpeg is not installed on the server') : e); });
      ff.on('close', code => {
        clearTimeout(timer);
        if (code === 0) return resolve();
        console.error(`[RF-AST] ffmpeg exited ${code}: ${String(err).trim().split('\n').slice(-6).join(' | ')}`);
        reject(new Error(`ffmpeg failed: ${ffmpegReason(err, code)}`));
      });
    });
    return await fs.promises.readFile(out);
  } finally {
    await fs.promises.rm(src, { force: true });
    await fs.promises.rm(out, { force: true });
  }
}

/** True/false when ffprobe can tell, null when ffprobe is unavailable. */
export function hasAudioStream(buffer, ext = 'mp4') {
  const file = path.join(os.tmpdir(), `rf-probe-${randomBytes(4).toString('hex')}.${ext}`);
  return fs.promises.writeFile(file, buffer).then(() => new Promise(resolve => {
    execFile('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_streams', '-of', 'json', file], (error, stdout) => {
      fs.promises.rm(file, { force: true }).catch(() => {});
      if (error) return resolve(null);
      try { resolve((JSON.parse(stdout).streams || []).length > 0); } catch { resolve(null); }
    });
  }));
}

export const toVoiceOpus = (buffer, ext = 'mp4', seconds = STICKER_SECONDS, run = runFfmpeg) =>
  run(buffer, ['-vn', '-map_metadata', '-1', '-c:a', 'libopus', '-application', 'voip', '-ac', '1', '-ar', '48000', '-b:a', '32k',
    ...(seconds ? ['-t', String(seconds)] : []), '-f', 'ogg'], ext, 'ogg');

/**
 * The 512x512 framing filter.
 *   crop = null → whole frame, transparent padding (a landscape clip becomes a strip)
 *   crop = { x, y, zoom } → square crop. x: 0 left … 1 right, y: 0 top … 1 bottom,
 *          zoom 1 = the largest square that fits, 2 = half that side (a quarter), …
 *   crop = number → same position on both axes (older form)
 */
export function normCrop(crop) {
  if (crop == null) return null;
  const c = typeof crop === "number" ? { x: crop, y: crop, zoom: 1 } : crop;
  const clamp = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  return { x: clamp(c.x, 0, 1, 0.5), y: clamp(c.y, 0, 1, 0.5), zoom: clamp(c.zoom, 1, 8, 1) };
}
export function frameFilter(crop = null, fps = null) {
  const lead = fps ? `fps=${fps},` : "";
  const c = normCrop(crop);
  if (!c) return `${lead}scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
  const side = `min(iw\\,ih)/${c.zoom.toFixed(3)}`;
  return `${lead}crop=w=${side}:h=${side}:x=(iw-ow)*${c.x.toFixed(3)}:y=(ih-oh)*${c.y.toFixed(3)},scale=512:512,format=rgba`;
}

/** Animated 512x512 WebP from a video, shrinking quality until it fits. */
export async function videoToAnimatedWebp(buffer, { seconds = STICKER_SECONDS, start = 0, crop = null } = {}, run = runFfmpeg) {
  let webp;
  for (const { fps, q } of [{ fps: 15, q: 50 }, { fps: 12, q: 40 }, { fps: 10, q: 30 }, { fps: 8, q: 20 }]) {
    webp = await run(buffer, [...(start ? ["-ss", String(start)] : []), "-t", String(seconds), "-vf", frameFilter(crop, fps),
      "-c:v", "libwebp", "-loop", "0", "-an", "-q:v", String(q), "-compression_level", "6"], "mp4", "webp");
    if (webp.length <= MAX_STICKER_BYTES) return webp;
  }
  return webp;
}

/** Static 512x512 WebP from an image with a square crop. */
export function imageToCroppedWebp(buffer, crop = 0.5, ext = "jpg", run = runFfmpeg) {
  return run(buffer, ["-vf", frameFilter(crop), "-frames:v", "1", "-c:v", "libwebp", "-q:v", "80"], ext, "webp");
}

// ── sticker pack metadata (EXIF in an extended WebP) ─────────────────────────
export function stickerExif(pack, author) {
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': randomBytes(16).toString('hex'), 'sticker-pack-name': pack, 'sticker-pack-publisher': author, emojis: [],
  }), 'utf8');
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
  header.writeUInt32LE(json.length, 14);
  return Buffer.concat([header, json]);
}

/** Header that turns a simple still WebP into an extended one, which is what can hold a name. */
function extendedHeader(webp) {
  const kind = webp.toString('ascii', 12, 16);
  let width, height, alpha = false;
  if (kind === 'VP8 ' && webp.readUIntBE(23, 3) === 0x9d012a) {
    width = webp.readUInt16LE(26) & 0x3fff; height = webp.readUInt16LE(28) & 0x3fff;
  } else if (kind === 'VP8L' && webp[20] === 0x2f) {
    const bits = webp.readUInt32LE(21);
    width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1; alpha = !!((bits >>> 28) & 1);
  } else return null;
  if (!width || !height) return null;
  const head = Buffer.alloc(18);
  head.write('VP8X', 0, 'ascii');
  head.writeUInt32LE(10, 4);
  head[8] = alpha ? 0x10 : 0;
  head.writeUIntLE(width - 1, 12, 3);
  head.writeUIntLE(height - 1, 15, 3);
  return head;
}

/** Put pack/author EXIF into a WebP, replacing any it has. Anything else is returned unchanged. */
export function addWebpExif(webp, exif) {
  if (webp.length < 30 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') return webp;
  const chunks = [];
  if (webp.toString('ascii', 12, 16) !== 'VP8X') {
    const head = extendedHeader(webp);
    if (!head) return webp;
    chunks.push(head);
  }
  for (let off = 12; off + 8 <= webp.length;) {
    const id = webp.toString('ascii', off, off + 4);
    const size = webp.readUInt32LE(off + 4);
    const end = off + 8 + size + (size & 1);
    if (end > webp.length) return webp; // malformed: leave it alone
    if (id !== 'EXIF') chunks.push(Buffer.from(webp.subarray(off, end)));
    off = end;
  }
  chunks[0][8] |= 0x08; // VP8X flags: EXIF present
  const head = Buffer.alloc(8);
  head.write('EXIF', 0, 'ascii');
  head.writeUInt32LE(exif.length, 4);
  chunks.push(head, exif, ...(exif.length & 1 ? [Buffer.alloc(1)] : []));
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length + 4, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, body]);
}
