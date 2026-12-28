// The engine behind .cut / .audio / .join: reads what the user typed, turns it
// into one ffmpeg filter graph, and returns a file WhatsApp can play (a voice
// note stays a voice note, anything else becomes AAC like .play).
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { runFfmpeg } from './audio-sticker.js';

const MIN_SECONDS = 0.3;
const TIMEOUT_MS = 180000;

// ── reading times ────────────────────────────────────────────────────────────
/** "1:05" "1:02:03" "0:05.5" "90" "90s" "1m20s" "2m" → seconds, else null. */
export function parseTime(t) {
  const s = String(t || '');
  if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) return s.split(':').reduce((acc, n) => acc * 60 + Number(n), 0);
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(s);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}
export function fmtTime(sec) {
  const t = Math.round(sec * 10) / 10, h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60;
  const s = Math.round((t % 60) * 10) / 10, ss = `${s < 10 ? '0' : ''}${s}`;
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// ── ready-made styles ───────────────────────────────────────────────────────
// Each one sets the ordinary knobs and/or adds fixed ffmpeg filters (`fx`).
// Filters were levelled so a style is about as loud as the original.
export const STYLES = {
  // speed & mood
  slowed: { rate: 0.85 },
  superslowed: { rate: 0.75, reverb: true },
  daycore: { rate: 0.8 },
  spedup: { rate: 1.15 },
  nightcore: { rate: 1.25 },
  vaporwave: { rate: 0.8, reverb: true, fx: ['lowpass=f=5000', 'chorus=0.7:0.9:55:0.4:0.25:2', 'volume=1.5'] },
  lofi: { rate: 0.94, fx: ['highpass=f=100', 'lowpass=f=3200', 'vibrato=f=0.6:d=0.08', 'volume=1.3'] },
  phonk: { rate: 0.92, fx: ['bass=g=9:f=90:w=0.7', 'volume=1.8', 'asoftclip=type=tanh', 'volume=0.5'] },
  // places
  stadium: { fx: ['aecho=0.8:0.7:180|320|470:0.4|0.3|0.2', 'highpass=f=70', 'volume=1.6'] },
  cave: { fx: ['aecho=0.8:0.6:300|600|900:0.5|0.35|0.2', 'lowpass=f=5500', 'volume=1.4'] },
  underwater: { fx: ['lowpass=f=450', 'lowpass=f=700', 'vibrato=f=1.5:d=0.25', 'volume=1.2'] },
  nextroom: { fx: ['lowpass=f=300', 'bass=g=5:f=90', 'aecho=0.8:0.7:40|70:0.3|0.2', 'volume=1.5'] },
  // devices
  phone: { fx: ['pan=mono|c0=0.5*c0+0.5*c1', 'aformat=channel_layouts=stereo', 'highpass=f=400:p=2', 'highpass=f=300', 'lowpass=f=3200', 'volume=2.8'] },
  radio: { fx: ['pan=mono|c0=0.5*c0+0.5*c1', 'aformat=channel_layouts=stereo', 'highpass=f=350', 'lowpass=f=4000', 'volume=2.5', 'asoftclip=type=tanh', 'tremolo=f=5:d=0.12'] },
  megaphone: { fx: ['pan=mono|c0=0.5*c0+0.5*c1', 'aformat=channel_layouts=stereo', 'highpass=f=600', 'lowpass=f=3500', 'volume=8', 'asoftclip=type=hard', 'aecho=0.8:0.7:35:0.3', 'volume=0.6'] },
  '8bit': { fx: ['lowpass=f=6000', 'acrusher=bits=5:samples=8:mode=lin:mix=1'] },
  // voices
  chipmunk: { pitch: 7 },
  deep: { pitch: -4 },
  demon: { pitch: -8, bass: 1, fx: ['aecho=0.8:0.7:25|50:0.5|0.3'] },
  robot: { fx: ["afftfilt=real='hypot(re,im)':imag='0':win_size=1024:overlap=0.75", 'volume=3.6'] },
  alien: { pitch: 4, fx: ['vibrato=f=9:d=0.6', 'flanger=delay=4:depth=6:regen=40:speed=1.2', 'volume=1.3'] },
  whisper: { fx: ["afftfilt=real='hypot(re,im)*cos((random(0)*2-1)*2*3.14)':imag='hypot(re,im)*sin((random(1)*2-1)*2*3.14)':win_size=256:overlap=0.8", 'highpass=f=300', 'volume=2.5'] },
  // movement
  flanger: { fx: ['flanger=delay=3:depth=5:regen=30:speed=0.4', 'volume=1.6'] },
  tremolo: { fx: ['tremolo=f=6:d=0.8', 'volume=1.3'] },
  // special
  karaoke: { karaoke: true },
  reverse: { reverse: true },
};
const SAME_AS = {
  slow: 'slowed', doubletime: 'spedup', anticore: 'daycore', vapor: 'vaporwave', chill: 'lofi', concert: 'stadium', hall: 'stadium', live: 'stadium',
  water: 'underwater', muffled: 'nextroom', party: 'nextroom', telephone: 'phone', call: 'phone', walkietalkie: 'radio', speaker: 'megaphone', retro: '8bit', bitcrush: '8bit',
  squeaky: 'chipmunk', helium: 'chipmunk', baby: 'chipmunk', deepvoice: 'deep', monster: 'demon', devil: 'demon', robotic: 'robot', ghost: 'whisper', instrumental: 'karaoke', reversed: 'reverse', backwards: 'reverse',
};
const PHRASES = [
  [/\bsuper\s*-?slow(ed)?\b/g, 'superslowed'], [/\b(sped|speed)[\s-]*up\b/g, 'spedup'], [/\blo[\s-]fi\b/g, 'lofi'], [/\b8[\s-]bit\b/g, '8bit'],
  [/\bunder water\b/g, 'underwater'], [/\b(?:next|other|another)\s*-?(?:room|door)\b/g, 'nextroom'], [/\bwalkie[\s-]talkie\b/g, 'radio'], [/\bold radio\b/g, 'radio'],
  [/\b(?:no|remove|without|minus)\s+(?:the\s+)?(?:vocals?|voices?|lyrics|singer)\b/g, 'karaoke'], [/\bvocal remover?\b/g, 'karaoke'],
];

// ── reading the request ──────────────────────────────────────────────────────
function words(args) {
  let line = (Array.isArray(args) ? args.join(' ') : String(args || '')).toLowerCase();
  for (const [re, to] of PHRASES) line = line.replace(re, to);
  return line
    .replace(/[,|]/g, ' ')
    .replace(/(\d)\s*(?:hours?|hrs?)\b/g, '$1h').replace(/(\d)\s*(?:minutes?|mins?)\b/g, '$1m').replace(/(\d)\s*(?:seconds?|secs?)\b/g, '$1s')
    .replace(/\b(\d+m)\s+([0-5]?\d(?:\.\d+)?s)\b/g, '$1$2')          // "1m 20s" is one time
    .replace(/(\d[\d:.]*[hms]?)\s*[-–—]\s*(?=\d)/g, '$1 to ')         // "0:30-1:15"
    .split(/\s+/).filter(Boolean);
}
const FILLER = new Set(['from', 'at', 'and', 'the', 'then', 'with', 'keep', 'cut', 'trim', 'only', 'just', 'it', 'this', 'by', 'part', 'of', 'boost', 'effect', 'audio', 'in', 'out', 'boosted', 'version', 'effects', 'mode', 'voice', 'style', 'make', 'a', 'me', '+', '&', '·']);

/**
 * @returns {{ error?: string, start?: number, end?: number|null, length?: number, first?: number, last?: number, remove?: boolean,
 *   tempo: number, rate: number, pitch: number, bass: number, gain: number, fadeIn: number, fadeOut: number, reverb: boolean, spin: boolean }}
 */
export function parseEdit(args = []) {
  const w = words(args);
  const e = { tempo: 1, rate: 1, pitch: 0, bass: 0, gain: 1, fadeIn: 0, fadeOut: 0, reverb: false, spin: false, karaoke: false, reverse: false, fx: [] };
  const times = [];
  let toEnd = false, sawTo = false;
  const num = (t) => (/^[+-]?\d+(\.\d+)?x?$/.test(t || '') ? parseFloat(t) : null);
  const within = (v, lo, hi, what) => { if (!(v >= lo && v <= hi)) e.error ||= `${what} must be between ${lo} and ${hi}`; return v; };
  for (let i = 0; i < w.length; i++) {
    const t = w[i], next = w[i + 1];
    const take = (parse) => { const v = parse(next); if (v !== null) i++; return v; };
    if (t === 'remove' || t === 'delete' || t === 'without' || (t === 'out' && !times.length)) e.remove = true;
    else if (t === 'to' || t === 'until' || t === 'till') sawTo = true;
    else if (t === 'start' || t === 'beginning') times.push({ v: 0, unit: false });
    else if (t === 'end') toEnd = true;
    else if (t === 'first' || t === 'last' || t === 'for') {
      const v = take(parseTime);
      if (v === null) e.error ||= `say how long, like *${t} 20s*`;
      else e[t === 'for' ? 'length' : t] = v;
    } else if (/^fade(in|out)?$/.test(t)) {
      let dir = t.slice(4);
      if (!dir && (next === 'in' || next === 'out')) { dir = next; i++; }
      const n = w[i + 1], v = /^\d+(\.\d+)?s?$/.test(n || '') && parseFloat(n) <= 10 ? (i++, parseFloat(n)) : 2;
      if (dir !== 'out') e.fadeIn = v;
      if (dir !== 'in') e.fadeOut = v;
    } else if (t === 'speed' || t === 'tempo') {
      if (next === 'down') { i++; e.tempo = 0.8; continue; }
      const v = take(num);
      if (v === null) e.error ||= 'say how fast, like *speed 1.5*'; else e.tempo = within(v, 0.25, 4, 'Speed');
    } else if (/^\d+(\.\d+)?x$/.test(t)) e.tempo = within(parseFloat(t), 0.25, 4, 'Speed');
    else if (t === 'faster') e.tempo = 1.25;
    else if (t === 'slower') e.tempo = 0.8;
    else if (t === 'slow' && next === 'down') { i++; e.tempo = 0.8; }
    else if (Object.hasOwn(STYLES, SAME_AS[t] || t)) {
      const { fx = [], ...knobs } = STYLES[SAME_AS[t] || t];
      Object.assign(e, knobs);
      for (const f of fx) if (!e.fx.includes(f)) e.fx.push(f);
    }
    else if (t === 'pitch') {
      if (next === 'up' || next === 'down') { i++; const v = /^\d+$/.test(w[i + 1] || '') ? Number(w[++i]) : 3; e.pitch = within(next === 'up' ? v : -v, -12, 12, 'Pitch'); }
      else { const v = take(num); if (v === null) e.error ||= 'say how much, like *pitch +3* or *pitch -3*'; else e.pitch = within(v, -12, 12, 'Pitch'); }
    } else if (t === 'bass' || t === 'bassboost' || t === 'bassboosted') e.bass = /^[1-3]$/.test(next || '') ? (i++, Number(next)) : 2;
    else if (t === 'louder' || t === 'loud') e.gain = 2;
    else if (t === 'quieter' || t === 'quiet') e.gain = 0.5;
    else if (t === 'volume' || t === 'vol') {
      const m = /^(\d+(?:\.\d+)?)(%|x)?$/.exec(next || '');
      if (!m) e.error ||= 'say how loud, like *volume 150%*';
      else { i++; e.gain = within(m[2] === '%' || Number(m[1]) > 10 ? Number(m[1]) / 100 : Number(m[1]), 0.05, 10, 'Volume'); }
    } else if (t === 'reverb' || t === 'echo') e.reverb = true;
    else if (t === '8d') e.spin = true;
    else if (parseTime(t) !== null) times.push({ v: parseTime(t), unit: /[hms]$/.test(t) });
    else if (!FILLER.has(t)) e.error ||= `I don't know what "${t.slice(0, 20)}" means`;
  }
  if (e.error) return e;
  if (times.length > 2) return { ...e, error: 'one part at a time: give a start and an end' };
  if (times.length) {
    const [a, b] = times;
    if (sawTo && !b && !toEnd) { e.start = 0; e.end = a.v; }          // "to 1:15"
    else {
      e.start = a.v;
      e.end = null;
      if (b) {
        // "0:30 20s" is a length; "0:30 1:15", "10s 20s" and anything with "to" is an end.
        if (!sawTo && b.unit && !a.unit) e.length = b.v; else e.end = b.v;
      }
      if (e.length !== undefined) e.end = e.start + e.length;
    }
  } else if (toEnd && !sawTo) return { ...e, error: 'say where to start, like *1:15 to end*' };
  else if (e.length !== undefined) e.first = e.length;
  if (e.end !== undefined && e.end !== null && e.end <= e.start) return { ...e, error: `the end (${fmtTime(e.end)}) has to come after the start (${fmtTime(e.start)})` };
  if (e.start !== undefined && (e.first !== undefined || e.last !== undefined)) return { ...e, error: 'use either times or first/last, not both' };
  if (e.first !== undefined && e.last !== undefined) return { ...e, error: 'use first or last, not both' };
  if (e.remove && !hasRange(e)) return { ...e, error: 'say which part to remove, like *out 0:30 0:45*' };
  return e;
}
export const hasRange = (e) => e.start !== undefined || e.first !== undefined || e.last !== undefined;
export const hasEffect = (e) => e.tempo !== 1 || e.rate !== 1 || e.pitch !== 0 || e.bass > 0 || e.gain !== 1 || e.fadeIn > 0 || e.fadeOut > 0 || e.reverb || e.spin || e.karaoke || e.reverse || e.fx.length > 0;

// ── building the ffmpeg filter ───────────────────────────────────────────────
/** Resolve the request against the real length (seconds, or null if unknown) → [from, to]. */
export function resolveRange(e, total) {
  let from = 0, to = total ?? null;
  if (e.start !== undefined) { from = e.start; to = e.end ?? total ?? null; }
  else if (e.first !== undefined) to = e.first;
  else if (e.last !== undefined) {
    if (total == null) throw new Error("I couldn't tell how long that audio is, so use times instead, like *0:30 1:15*");
    from = Math.max(0, total - e.last);
  }
  if (total != null) {
    if (from >= total) throw new Error(`it's only ${fmtTime(total)} long, so there's nothing at ${fmtTime(from)}`);
    if (to !== null) to = Math.min(to, total);
  }
  if (to !== null && to - from < MIN_SECONDS) throw new Error('that part is too short');
  if (e.remove && total != null && total - (to - from) < MIN_SECONDS) throw new Error('that would remove the whole thing');
  return [from, to];
}
const n = (v) => String(Math.round(v * 1000) / 1000);
function tempoChain(f) {           // older ffmpeg only takes 0.5-2 per step
  const out = [];
  while (f > 2) { out.push('atempo=2'); f /= 2; }
  while (f < 0.5) { out.push('atempo=0.5'); f /= 0.5; }
  if (Math.abs(f - 1) > 0.0001) out.push(`atempo=${Math.round(f * 1e5) / 1e5}`);
  return out;
}

/** The -filter_complex text for one edit; its result is labelled [out]. */
export function buildFilter(e, total) {
  const base = 'aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS';
  const trim = (a, b) => `atrim=start=${n(a)}${b === null ? '' : `:end=${n(b)}`},asetpts=PTS-STARTPTS`;
  let head, length = total ?? null;
  if (!hasRange(e)) head = `[0:a:0]${base}`;
  else {
    const [a, b] = resolveRange(e, total);
    const tail = b !== null && (total == null || b < total - 0.01);
    if (!e.remove) { head = `[0:a:0]${base},${trim(a, b)}`; length = b === null ? null : b - a; }
    else {
      if (total != null) length = total - (b - a);
      if (a <= 0 && !tail) throw new Error('that would remove the whole thing');
      if (a <= 0) head = `[0:a:0]${base},${trim(b, null)}`;
      else if (!tail) head = `[0:a:0]${base},${trim(0, a)}`;
      else head = `[0:a:0]${base},asplit[l][r];[l]${trim(0, a)}[l1];[r]${trim(b, null)}[r1];[l1][r1]concat=n=2:v=0:a=1`;
    }
  }
  const fx = [];
  if (e.reverse) {
    if (length === null || length > 15 * 60) throw new Error('playing backwards only works on 15 minutes or less, so cut it first');
    fx.push('areverse');
  }
  // Voices usually sit equally in both speakers: subtract one from the other and
  // they cancel. The bass sits there too, so it is taken from the original. Both
  // sides get the SAME result; opposite signs would go silent on a phone speaker.
  if (e.karaoke) fx.push('asplit[k1][k2];[k1]lowpass=f=130[kb];[k2]pan=stereo|c0=c0-c1|c1=c0-c1,highpass=f=130[ks];[kb][ks]amix=inputs=2:duration=longest,volume=2');
  if (e.rate !== 1) fx.push(`asetrate=${Math.round(44100 * e.rate)}`, 'aresample=44100');       // slowed / nightcore: speed and pitch together
  if (e.pitch) { const r = 2 ** (e.pitch / 12); fx.push(`asetrate=${Math.round(44100 * r)}`, 'aresample=44100', ...tempoChain(1 / r)); }
  fx.push(...tempoChain(e.tempo));
  if (length !== null) length /= e.rate * e.tempo;
  fx.push(...e.fx);
  if (e.bass) fx.push(`bass=g=${[0, 6, 11, 16][e.bass]}:f=90:w=0.7`);
  if (e.spin) fx.push('apulsator=hz=0.1');
  if (e.reverb) fx.push('aecho=0.8:0.8:55|90|140:0.35|0.25|0.15', 'volume=1.3');
  if (e.gain !== 1) fx.push(`volume=${n(e.gain)}`);
  if (e.bass || e.reverb || e.gain > 1 || e.karaoke || e.fx.length) fx.push('alimiter=limit=0.9:level=false');              // boost without crackle
  const cap = (d) => (length === null ? d : Math.min(d, length / 2));
  if (e.fadeIn) fx.push(`afade=t=in:d=${n(cap(e.fadeIn))}`);
  if (e.fadeOut) {
    const d = n(cap(e.fadeOut));
    if (length === null) fx.push('areverse', `afade=t=in:d=${d}`, 'areverse');
    else fx.push(`afade=t=out:st=${n(length - Number(d))}:d=${d}`);
  }
  return `${[head, ...fx].join(',')}[out]`;
}

const VOICE = { mimetype: 'audio/ogg; codecs=opus', ptt: true, ext: 'ogg', args: ['-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '1', '-f', 'ogg'] };
const SONG = { mimetype: 'audio/mp4', ptt: false, ext: 'm4a', args: ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2', '-movflags', '+faststart'] };
const finish = async (buffer, extra, filter, ext, voice) => {
  const f = voice ? VOICE : SONG;
  const out = await runFfmpeg(buffer, [...extra, '-filter_complex', filter, '-map', '[out]', '-vn', '-map_metadata', voice ? '-1' : '0', ...f.args], ext, f.ext, { timeoutMs: TIMEOUT_MS });
  if (!out?.length) throw new Error('it came out empty');
  return { buffer: out, mimetype: f.mimetype, ptt: f.ptt };
};
async function withTemp(buffer, ext, fn) {
  const file = path.join(os.tmpdir(), `rf-edit-${randomBytes(6).toString('hex')}.${ext}`);
  await fs.promises.writeFile(file, buffer);
  try { return await fn(file); } finally { await fs.promises.rm(file, { force: true }); }
}

/** Real length in seconds, or null when ffprobe can't tell. */
export function probeSeconds(buffer, ext) {
  return withTemp(buffer, ext, (file) => new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 20000 }, (err, out) => {
      const v = parseFloat(out);
      resolve(!err && v > 0 ? v : null);
    });
  }));
}

/** Is there any difference between left and right? Without one, taking the voice out leaves silence. */
async function isReallyStereo(buffer, ext) {
  const raw = await runFfmpeg(buffer, ['-map', '0:a:0', '-af', 'aformat=channel_layouts=stereo,pan=mono|c0=0.5*c0-0.5*c1', '-ar', '8000', '-f', 's16le'], ext, 'raw', { timeoutMs: TIMEOUT_MS });
  let sum = 0;
  const count = raw.length >> 1;
  for (let i = 0; i < count; i++) sum += raw.readInt16LE(i * 2) ** 2;
  return count > 0 && Math.sqrt(sum / count) > 60;
}

/** Apply a parsed edit. `hint` is WhatsApp's own length, used if ffprobe can't tell. */
export async function editAudio(buffer, ext, edit, { voice = false, hint = null } = {}) {
  const total = (await probeSeconds(buffer, ext)) ?? (hint > 0 ? hint + 1 : null);
  const filter = buildFilter(edit, total);
  if (edit.karaoke && !(await isReallyStereo(buffer, ext))) throw new Error("I can't take the voice out of this one: it's mono, so voice and music can't be told apart. Try the song itself, like one from .play");
  return finish(buffer, [], filter, ext, voice);
}

/** One recording after the other. */
export function joinAudio(a, b, { voice = false } = {}) {
  const same = 'aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS';
  return withTemp(b.buffer, b.ext, (file) => finish(a.buffer, ['-i', file], `[0:a:0]${same}[a];[1:a:0]${same}[b];[a][b]concat=n=2:v=0:a=1[out]`, a.ext, voice));
}
