// .cut / .audio / .join — edit a replied voice note, song, audio file or video's sound.
//
//   .cut 0:30 1:15        keep that part        .cut 0:30 20s   20 seconds from 0:30
//   .cut 0:30             from there to the end .cut first 20s · .cut last 20s
//   .cut out 0:30 0:45    remove that part
//   .audio slowed reverb · nightcore · lofi · underwater · demon … (STYLES in lib/audio-edit.js)
//   .audio speed 1.5 · pitch -3 · bass 3 · louder · volume 150% · fade · 8d
//   Everything mixes: .cut 0:30 1:15 fade bass
//   .join                 reply to the first, then to the second
import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { reply, PREFIX, unwrapMessage } from '../lib/helpers.js';
import { parseEdit, hasRange, hasEffect, editAudio, joinAudio } from '../lib/audio-edit.js';
import { isNoStream } from '../lib/audio-sticker.js';
import { rows } from '../lib/menu-style.js';

const MAX_INPUT_BYTES = 40 * 1024 * 1024;
const FIRST_TTL_MS = 30 * 60 * 1000;
const MAX_WAITING = 8;
const waiting = new Map(); // sender → { buffer, ext, voice, at } (first half of a .join)

const EXT = { 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/webm': 'webm', 'video/webm': 'webm' };

function unwrapAll(m) {
  for (let i = 0; m && i < 8; i++) { const next = unwrapMessage(m); if (next === m) break; m = next; }
  return m;
}
/** The replied audio → { node, type, ext, voice }, or null. */
export function sourceOf(msg, mellow) {
  const content = unwrapAll(msg?.message);
  const ctx = Object.values(content || {}).find((v) => v?.contextInfo?.quotedMessage)?.contextInfo;
  let q = unwrapAll(mellow?.quotedMessage || ctx?.quotedMessage);
  q = unwrapAll(q?.documentWithCaptionMessage?.message) || q;
  const mime = (n) => String(n?.mimetype || '').split(';')[0].trim().toLowerCase();
  if (q?.audioMessage) return { node: q.audioMessage, type: 'audio', ext: EXT[mime(q.audioMessage)] || 'ogg', voice: q.audioMessage.ptt === true };
  const video = q?.videoMessage || q?.ptvMessage;
  if (video) return { node: video, type: 'video', ext: EXT[mime(video)] || 'mp4', voice: false };
  const doc = q?.documentMessage;
  if (doc && /^(audio|video)\//.test(mime(doc))) return { node: doc, type: 'document', ext: EXT[mime(doc)] || (mime(doc).startsWith('video/') ? 'mp4' : 'mp3'), voice: false };
  return null;
}
async function download(node, type) {
  const tooBig = () => new Error('that file is too big (max 40 MB)');
  if (Number(node?.fileLength?.toString?.() ?? node?.fileLength ?? 0) > MAX_INPUT_BYTES) throw tooBig();
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  let size = 0;
  for await (const c of stream) {
    size += c.length;
    if (size > MAX_INPUT_BYTES) { stream.destroy?.(); throw tooBig(); }
    chunks.push(c);
  }
  if (!size) throw new Error("WhatsApp didn't return the file; it may be too old. Resend it and try again");
  return Buffer.concat(chunks);
}
const why = (e) => (isNoStream(e) ? "there's no sound in it" : e?.message || 'unknown error');

const LINE = '╰━━━━━━━━━━━━━━━━━━╯';
export const cutHelp = (p) => [
  '╭━━〔 *CUT AUDIO* 〕━━╮',
  '┃ Reply to a voice note,',
  '┃ song or video with:',
  LINE,
  '',
  '*KEEP A PART*',
  ...rows([
    [`${p}cut 0:30 1:15`, 'only that part'],
    [`${p}cut 0:30`, 'from there to the end'],
    [`${p}cut first 20s`, 'just the start'],
    [`${p}cut last 20s`, 'just the end'],
  ]),
  '',
  '*REMOVE A PART*',
  ...rows([[`${p}cut out 0:30 0:45`, 'cuts it away']]),
  '',
  '*CUT AND ADD A STYLE*',
  ...rows([[`${p}cut 0:30 1:15 slowed`]]),
  '',
  '*MORE*',
  ...rows([[`${p}audio`, 'all the styles'], [`${p}join`, 'join two audios into one']]),
].join('\n');

export const audioHelp = (p) => [
  '╭━━〔 *AUDIO STUDIO* 〕━━╮',
  '┃ Reply to a voice note, song or',
  `┃ video with *${p}audio* + a style`,
  LINE,
  `Example: \`${p}audio nightcore\``,
  '',
  '*MOOD*',
  ...rows([
    ['slowed', 'slower and deeper'],
    ['super slowed', 'slower, with echo'],
    ['daycore', 'slow and dark'],
    ['sped up', 'a little faster'],
    ['nightcore', 'fast and high'],
    ['lofi', 'soft and old-school'],
    ['vaporwave', 'slow and dreamy'],
    ['phonk', 'heavy, gritty bass'],
  ]),
  '',
  '*PLACE*',
  ...rows([
    ['reverb', 'light echo'],
    ['stadium', 'big concert'],
    ['cave', 'long, deep echo'],
    ['underwater', 'muffled and wavy'],
    ['next room', 'like through a wall'],
    ['8d', 'moves around your head'],
  ]),
  '',
  '*VOICE*',
  ...rows([
    ['chipmunk', 'tiny and high'],
    ['deep', 'lower voice'],
    ['demon', 'very low, with echo'],
    ['robot', 'flat machine voice'],
    ['alien', 'wobbly and strange'],
    ['whisper', 'breathy'],
  ]),
  '',
  '*DEVICE*',
  ...rows([
    ['phone', 'like a phone call'],
    ['radio', 'old radio'],
    ['megaphone', 'loudspeaker'],
    ['8bit', 'retro game'],
  ]),
  '',
  '*SPECIAL*',
  ...rows([
    ['karaoke', 'less vocals'],
    ['reverse', 'plays backwards'],
    ['flanger', 'swooshing sound'],
    ['tremolo', 'fast pulsing'],
  ]),
  '',
  '*FINE-TUNE*',
  ...rows([
    ['speed 1.5', 'faster (0.5 = slower)'],
    ['pitch -3', 'deeper (+3 = higher)'],
    ['bass 3', 'more bass, 1 to 3'],
    ['volume 150%', 'louder (50% = lower)'],
    ['fade', 'soft start and end'],
    ['fade out 5', '5s fade at the end'],
  ]),
  '',
  '*MIX ANY OF THEM*',
  ...rows([[`${p}audio slowed reverb bass`], [`${p}audio demon stadium`]]),
  '',
  '*MORE*',
  ...rows([[`${p}cut`, 'keep or remove a part'], [`${p}join`, 'join two audios into one']]),
].join('\n');

async function handleEdit(kind, sock, msg, args, mellow, injected) {
  const deps = { download, editAudio, ...injected };
  const p = PREFIX(), help = kind === 'cut' ? cutHelp(p) : audioHelp(p);
  if (!args.length) return reply(sock, msg, help);
  const edit = parseEdit(args);
  if (edit.error) return reply(sock, msg, `${kind === 'cut' ? '✂️' : '🎛️'} ${edit.error[0].toUpperCase()}${edit.error.slice(1)}.\n\nSend *${p}${kind}* to see everything you can do.`);
  if (!hasRange(edit) && !hasEffect(edit)) return reply(sock, msg, help);
  const src = sourceOf(msg, mellow);
  if (!src) return reply(sock, msg, `🎧 Reply to a voice note, song or video with *${p}${kind} ${args.join(' ')}*.`);
  try {
    const out = await deps.editAudio(await deps.download(src.node, src.type), src.ext, edit, { voice: src.voice, hint: Number(src.node.seconds) || null });
    await sock.sendMessage(mellow.chatID || msg.key.remoteJid, { audio: out.buffer, mimetype: out.mimetype, ptt: out.ptt }, { quoted: msg });
  } catch (e) {
    console.error(`[RF-EDIT] ${kind} failed:`, e?.message || e);
    await reply(sock, msg, `✂️ Couldn't edit that: ${why(e)}.`);
  }
}
export const handleCut = (sock, msg, args = [], mellow = {}, injected = {}) => handleEdit('cut', sock, msg, args, mellow, injected);
export const handleAudio = (sock, msg, args = [], mellow = {}, injected = {}) => handleEdit('audio', sock, msg, args, mellow, injected);

export async function handleJoin(sock, msg, args = [], mellow = {}, injected = {}) {
  const deps = { download, joinAudio, now: Date.now, ...injected };
  const p = PREFIX(), key = mellow.senderID || msg.key.participant || msg.key.remoteJid;
  for (const [k, v] of waiting) if (deps.now() - v.at > FIRST_TTL_MS) waiting.delete(k);
  if (/^(clear|cancel|reset|stop)$/i.test(args[0] || '')) {
    return reply(sock, msg, waiting.delete(key) ? '➕ Forgotten. Start again with the first audio.' : '➕ Nothing was waiting to be joined.');
  }
  const src = sourceOf(msg, mellow);
  const first = waiting.get(key);
  if (!src) {
    return reply(sock, msg, first
      ? `➕ I have your first audio. Reply to the *second* one with *${p}join*, or *${p}join cancel*.`
      : `➕ *Join two audios*: reply to the first with *${p}join*, then reply to the second with *${p}join*.`);
  }
  try {
    const item = { buffer: await deps.download(src.node, src.type), ext: src.ext, voice: src.voice, at: deps.now() };
    if (!first) {
      waiting.set(key, item);
      if (waiting.size > MAX_WAITING) waiting.delete(waiting.keys().next().value);
      return await reply(sock, msg, `➕ Got the first one. Now reply to the *second* with *${p}join* (within 30 minutes).`);
    }
    const out = await deps.joinAudio(first, item, { voice: first.voice && item.voice });
    await sock.sendMessage(mellow.chatID || msg.key.remoteJid, { audio: out.buffer, mimetype: out.mimetype, ptt: out.ptt }, { quoted: msg });
    waiting.delete(key);
  } catch (e) {
    console.error('[RF-EDIT] join failed:', e?.message || e);
    await reply(sock, msg, `➕ Couldn't join that: ${why(e)}.${first ? ` Your first audio is still saved.` : ''}`);
  }
}

export const commands = [
  { name: 'cut', aliases: ['trim'], execute: handleCut },
  { name: 'audio', aliases: ['aedit'], execute: handleAudio },
  { name: 'join', aliases: ['merge'], execute: handleJoin },
];
