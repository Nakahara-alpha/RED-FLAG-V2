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

// ── reading the request ──────────────────────────────────────────────────────
function words(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || '')).toLowerCase()
    .replace(/[,|]/g, ' ')
    .replace(/(\d)\s*(?:hours?|hrs?)\b/g, '$1h').replace(/(\d)\s*(?:minutes?|mins?)\b/g, '$1m').replace(/(\d)\s*(?:seconds?|secs?)\b/g, '$1s')
    .replace(/\b(\d+m)\s+([0-5]?\d(?:\.\d+)?s)\b/g, '$1$2')          // "1m 20s" is one time
    .replace(/(\d[\d:.]*[hms]?)\s*[-–—]\s*(?=\d)/g, '$1 to ')         // "0:30-1:15"
    .split(/\s+/).filter(Boolean);
}
const FILLER = new Set(['from', 'at', 'and', 'the', 'then', 'with', 'keep', 'cut', 'trim', 'only', 'just', 'it', 'this', 'by', 'part', 'of', 'boost', 'effect', 'audio', 'in', 'out']);

/**
 * @returns {{ error?: string, start?: number, end?: number|null, length?: number, first?: number, last?: number, remove?: boolean,
 *   tempo: number, rate: number, pitch: number, bass: number, gain: number, fadeIn: number, fadeOut: number, reverb: boolean, spin: boolean }}
 */
export function parseEdit(args = []) {
  const w = words(args);
  const e = { tempo: 1, rate: 1, pitch: 0, bass: 0, gain: 1, fadeIn: 0, fadeOut: 0, reverb: false, spin: false };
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
      if (next === 'up' || next === 'down') { i++; e.tempo = next === 'up' ? 1.25 : 0.8; continue; }
      const v = take(num);
      if (v === null) e.error ||= 'say how fast, like *speed 1.5*'; else e.tempo = within(v, 0.25, 4, 'Speed');
    } else if (/^\d+(\.\d+)?x$/.test(t)) e.tempo = within(parseFloat(t), 0.25, 4, 'Speed');
    else if (t === 'faster') e.tempo = 1.25;
    else if (t === 'slower') e.tempo = 0.8;
    else if (t === 'slow' && next === 'down') { i++; e.tempo = 0.8; }
    else if (t === 'slowed' || t === 'slow') e.rate = 0.85;
    else if (t === 'nightcore') e.rate = 1.25;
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
export const hasEffect = (e) => e.tempo !== 1 || e.rate !== 1 || e.pitch !== 0 || e.bass > 0 || e.gain !== 1 || e.fadeIn > 0 || e.fadeOut > 0 || e.reverb || e.spin;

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
  if (e.rate !== 1) fx.push(`asetrate=${Math.round(44100 * e.rate)}`, 'aresample=44100');       // slowed / nightcore: speed and pitch together
  if (e.pitch) { const r = 2 ** (e.pitch / 12); fx.push(`asetrate=${Math.round(44100 * r)}`, 'aresample=44100', ...tempoChain(1 / r)); }
  fx.push(...tempoChain(e.tempo));
  if (length !== null) length /= e.rate * e.tempo;
  if (e.bass) fx.push(`bass=g=${[0, 6, 11, 16][e.bass]}:f=90:w=0.7`);
  if (e.spin) fx.push('apulsator=hz=0.1');
  if (e.reverb) fx.push('aecho=0.8:0.8:55|90|140:0.35|0.25|0.15');
  if (e.gain !== 1) fx.push(`volume=${n(e.gain)}`);
  if (e.bass || e.reverb || e.gain > 1) fx.push('alimiter=limit=0.95:level=false');              // boost without crackle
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

/** Apply a parsed edit. `hint` is WhatsApp's own length, used if ffprobe can't tell. */
export async function editAudio(buffer, ext, edit, { voice = false, hint = null } = {}) {
  const total = (await probeSeconds(buffer, ext)) ?? (hint > 0 ? hint + 1 : null);
  return finish(buffer, [], buildFilter(edit, total), ext, voice);
}

/** One recording after the other. */
export function joinAudio(a, b, { voice = false } = {}) {
  const same = 'aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS';
  return withTemp(b.buffer, b.ext, (file) => finish(a.buffer, ['-i', file], `[0:a:0]${same}[a];[1:a:0]${same}[b];[a][b]concat=n=2:v=0:a=1[out]`, a.ext, voice));
}
