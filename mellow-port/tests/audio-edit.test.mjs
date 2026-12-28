import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModule } from './support.mjs';
import * as E from '../rf/lib/audio-edit.js';

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const real = { skip: !hasFfmpeg && 'ffmpeg not installed' };
const parse = (s) => E.parseEdit(s.split(' '));
const range = (s, total = 200) => E.resolveRange(parse(s), total);

test('every way of saying which part', () => {
  for (const s of ['0:30 1:15', '0:30-1:15', '0:30 - 1:15', '0:30 to 1:15', 'from 0:30 to 1:15', '30s to 1m15s', '30 75', '30 seconds to 1 minute 15 seconds', '0:30 45s', '0:30 for 45s'])
    assert.deepEqual(range(s), [30, 75], s);
  assert.deepEqual(range('0:30'), [30, 200]);
  assert.deepEqual(range('0:30 to end'), [30, 200]);
  assert.deepEqual(range('to 1:15'), [0, 75]);
  assert.deepEqual(range('start to 1:15'), [0, 75]);
  assert.deepEqual(range('10s 20s'), [10, 20]);
  assert.deepEqual(range('first 20s'), [0, 20]);
  assert.deepEqual(range('last 20s'), [180, 200]);
  assert.deepEqual(range('0:05.5 0:07'), [5.5, 7]);
  assert.deepEqual(range('1:02:03 1:02:10', 4000), [3723, 3730]);
  assert.deepEqual(range('3:00 9:00'), [180, 200], 'an end past the finish just stops there');
  assert.equal(parse('out 0:30 0:45').remove, true);
  assert.equal(parse('remove 0:30 to 0:45').remove, true);
  assert.equal(parse('0:30 1:15 fade out').remove, undefined);
});

test('effects are read, alone or mixed with a cut', () => {
  const e = parse('0:30 1:15 slowed reverb bass 3 fade out 5');
  assert.deepEqual([e.start, e.end, e.rate, e.reverb, e.bass, e.fadeIn, e.fadeOut], [30, 75, 0.85, true, 3, 0, 5]);
  assert.equal(parse('speed 1.5x').tempo, 1.5);
  assert.equal(parse('2x').tempo, 2);
  assert.equal(parse('slow down').tempo, 0.8);
  assert.equal(parse('pitch -3').pitch, -3);
  assert.equal(parse('pitch up').pitch, 3);
  assert.equal(parse('volume 150%').gain, 1.5);
  assert.deepEqual([parse('bass 0:30 1:00').bass, parse('bass 0:30 1:00').start], [2, 30]);
});

test('mistakes get a clear message, not a bad file', () => {
  assert.match(parse('1:15 0:30').error, /has to come after/);
  assert.match(parse('banana').error, /don't know what "banana"/);
  assert.match(parse('speed 99').error, /between 0.25 and 4/);
  assert.match(parse('out').error, /which part to remove/);
  assert.match(parse('0:10 0:20 0:30').error, /one part at a time/);
  assert.match(parse('last').error, /how long/);
  assert.throws(() => range('5:00', 200), /only 3:20 long, so there's nothing at 5:00/);
  assert.throws(() => E.buildFilter(parse('out 0:00 3:20'), 200), /whole thing/);
  // Whatever is typed, only numbers reach ffmpeg.
  assert.match(parse("0:30 ;rm").error, /don't know/);
});

// ── real audio: 440 Hz, then 880, then 1760, two seconds each ──
const dir = hasFfmpeg ? fs.mkdtempSync(path.join(os.tmpdir(), 'rf-edit-test-')) : null;
test.after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
const ff = (...a) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...a]);
const TONES = ['-f', 'lavfi', '-i', 'sine=440:d=2:r=48000', '-f', 'lavfi', '-i', 'sine=880:d=2:r=48000', '-f', 'lavfi', '-i', 'sine=1760:d=2:r=48000', '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1[a]', '-map', '[a]'];
const make = (name, ...codec) => { const f = path.join(dir, name); if (!fs.existsSync(f)) ff(...TONES, ...codec, f); return fs.readFileSync(f); };
const mp3 = () => make('t.mp3', '-c:a', 'libmp3lame');
const ogg = () => make('t.ogg', '-c:a', 'libopus');
function look(out) {
  const f = path.join(dir, `o${Math.random()}`); fs.writeFileSync(f, out.buffer);
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
  const pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', f, '-ac', '1', '-ar', '44100', '-f', 's16le', '-'], { maxBuffer: 1e9 });
  const s = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1);
  const win = (t) => s.subarray(Math.floor(t * 44100), Math.floor((t + 0.3) * 44100));
  return {
    codec: info.streams.map((x) => x.codec_name).join(), seconds: s.length / 44100,
    hz: (t) => { const w = win(t); let c = 0; for (let i = 1; i < w.length; i++) if (w[i - 1] < 0 && w[i] >= 0) c++; return c / 0.3; },
    peak: (t) => win(t).reduce((m, v) => Math.max(m, Math.abs(v)), 0),
  };
}
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: got ${a}, wanted ${b}`);
const edit = async (s, buf = mp3(), ext = 'mp3', opt) => look(await E.editAudio(buf, ext, parse(s), opt));

test('real: a cut keeps exactly the asked part, and a song stays a song', real, async () => {
  const o = await edit('0:02 0:04');
  assert.equal(o.codec, 'aac');
  near(o.seconds, 2, 0.08, 'length'); near(o.hz(0.2), 880, 15, 'start'); near(o.hz(1.6), 880, 15, 'finish');
});

test('real: first, last and to-the-end', real, async () => {
  const [a, b, c] = await Promise.all([edit('first 1s'), edit('last 1s'), edit('0:03')]);
  near(a.seconds, 1, 0.08, 'first'); near(a.hz(0.3), 440, 15, 'first');
  near(b.seconds, 1, 0.1, 'last'); near(b.hz(0.3), 1760, 20, 'last');
  near(c.seconds, 3, 0.1, 'rest'); near(c.hz(0.3), 880, 15, 'rest');
});

test('real: removing the middle joins what is left', real, async () => {
  const o = await edit('out 0:02 0:04');
  near(o.seconds, 4, 0.1, 'length'); near(o.hz(1.5), 440, 15, 'before'); near(o.hz(2.4), 1760, 20, 'after');
  const [head, tail] = await Promise.all([edit('out 0:00 0:02'), edit('out 0:04 0:06')]);
  near(head.hz(0.3), 880, 15, 'start removed'); near(tail.seconds, 4, 0.1, 'end removed');
});

test('real: a voice note stays a voice note', real, async () => {
  const r = await E.editAudio(ogg(), 'ogg', parse('0:02 0:04'), { voice: true });
  assert.deepEqual([r.ptt, r.mimetype], [true, 'audio/ogg; codecs=opus']);
  const o = look(r);
  assert.equal(o.codec, 'opus'); near(o.hz(0.5), 880, 15, 'tone');
});

test('real: speed keeps the pitch, pitch keeps the length, slowed changes both', real, async () => {
  const [fast, up, slow, veryFast] = await Promise.all([edit('speed 1.5'), edit('pitch +12'), edit('slowed'), edit('4x')]);
  near(fast.seconds, 4, 0.15, 'speed length'); near(fast.hz(0.3), 440, 20, 'speed pitch');
  near(up.seconds, 6, 0.15, 'pitch length'); near(up.hz(0.5), 880, 20, 'pitch');
  near(slow.seconds, 6 / 0.85, 0.15, 'slowed length'); near(slow.hz(0.5), 374, 15, 'slowed pitch');
  near(veryFast.seconds, 1.5, 0.15, '4x length');
});

test('real: fades are quiet at the edges; loud boosts never clip; everything mixes', real, async () => {
  const [f, l, all] = await Promise.all([edit('0:01 0:05 fade 1'), edit('volume 10x bass 3'), edit('0:01 0:05 slowed reverb bass 3 8d louder fade')]);
  assert.ok(f.peak(3.75) < f.peak(2) * 0.4, 'fades out');
  assert.ok(l.peak(1) > 20000 && l.peak(1) < 32767, `limited: ${l.peak(1)}`);
  near(all.seconds, 4 / 0.85, 0.3, 'mix length');
});

test('real: video gives its sound; a silent one says so', real, async () => {
  const v = path.join(dir, 'v.mp4'), m = path.join(dir, 'm.mp4');
  ff('-f', 'lavfi', '-i', 'color=red:s=64x64:d=6', ...TONES.slice(0, 12), '-filter_complex', '[1][2][3]concat=n=3:v=0:a=1[a]', '-map', '0:v', '-map', '[a]', '-c:a', 'aac', v);
  ff('-f', 'lavfi', '-i', 'color=red:s=64x64:d=2', m);
  const o = await edit('0:02 0:04', fs.readFileSync(v), 'mp4');
  assert.equal(o.codec, 'aac'); near(o.hz(0.5), 880, 15, 'tone');
  const err = console.error; console.error = () => {};
  try { await assert.rejects(E.editAudio(fs.readFileSync(m), 'mp4', parse('0:00 0:01')), /matches no streams|does not contain any stream/i); } finally { console.error = err; }
});

test('real: join plays one after the other, across formats, and leaves no temp files', real, async () => {
  const before = fs.readdirSync(os.tmpdir()).filter((f) => /^rf-(edit|ast)-.*\./.test(f)).length;
  const o = look(await E.joinAudio({ buffer: ogg(), ext: 'ogg' }, { buffer: mp3(), ext: 'mp3' }));
  near(o.seconds, 12, 0.2, 'length'); near(o.hz(5), 1760, 20, 'first'); near(o.hz(6.5), 440, 20, 'second');
  assert.ok(fs.readdirSync(os.tmpdir()).filter((f) => /^rf-(edit|ast)-.*\./.test(f)).length <= before);
});

test('every style and everyday name is understood, and mixes with a cut', () => {
  for (const n of Object.keys(E.STYLES)) { const e = parse(`0:01 0:03 ${n}`); assert.ok(!e.error && E.hasEffect(e) && e.start === 1, `${n}: ${e.error}`); }
  const same = (a, b) => assert.deepEqual(parse(a), parse(b), `${a} = ${b}`);
  same('super slowed', 'superslowed'); same('sped up', 'spedup'); same('speed up', 'spedup'); same('lo-fi', 'lofi'); same('8 bit', '8bit'); same('under water', 'underwater');
  same('next room', 'nextroom'); same('remove vocals', 'karaoke'); same('no vocals', 'karaoke'); same('instrumental', 'karaoke'); same('demon voice', 'demon'); same('slowed + reverb', 'slowed reverb');
  assert.equal(parse('out 0:01 0:02 no vocals').remove, true);
  assert.equal(parse('constructor').error !== undefined, true);
});

test('real: every style gives sound of the right length, audible and not crackling', real, async () => {
  const st = path.join(dir, 'st.mp3');
  if (!fs.existsSync(st)) ff('-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t)+0.2*sin(2*PI*80*t)+0.2*sin(2*PI*1500*t)|0.3*sin(2*PI*440*t)+0.2*sin(2*PI*80*t)+0.2*sin(2*PI*2100*t):s=44100:d=4', '-c:a', 'libmp3lame', st);
  const names = Object.keys(E.STYLES);
  for (let i = 0; i < names.length; i += 4) await Promise.all(names.slice(i, i + 4).map(async (n) => {
    const o = await edit(n, fs.readFileSync(st));
    near(o.seconds, 4 / E.STYLES[n].rate || 4, 1.2, `${n} length`);
    const peak = Math.max(...[0.5, 1, 1.5, 2, 2.5].map(o.peak));
    assert.ok(peak > 5000, `${n} audible: ${peak}`);
  }));
});

test('real: karaoke removes the middle, keeps the sides, and works on one speaker; mono is refused', real, async () => {
  const f = path.join(dir, 'k.mp3');
  // voice = 440 in both sides; guitar = 1500 only on the left
  ff('-f', 'lavfi', '-i', 'aevalsrc=0.4*sin(2*PI*440*t)+0.2*sin(2*PI*1500*t)|0.4*sin(2*PI*440*t):s=44100:d=3', '-c:a', 'libmp3lame', '-b:a', '192k', f);
  const o = await edit('karaoke', fs.readFileSync(f)); // look() mixes to mono, like a phone speaker
  near(o.hz(1), 1500, 40, 'only the guitar is left');
  await assert.rejects(edit('karaoke', mp3()), /mono/);
});

test('real: reverse plays backwards; chipmunk and deep move the pitch', real, async () => {
  const [r, up, down] = await Promise.all([edit('reverse'), edit('chipmunk'), edit('deep')]);
  near(r.hz(0.5), 1760, 25, 'last tone first'); near(r.hz(5.5), 440, 20, 'first tone last');
  near(up.hz(0.5), 440 * 2 ** (7 / 12), 20, 'chipmunk'); near(down.hz(0.5), 440 * 2 ** (-4 / 12), 15, 'deep');
});

test('menus: every style shown works, every style is shown, lines fit a phone', async () => {
  const h = await harness();
  await h.run('audio', '', VN()); await h.run('cut', '', VN());
  const [audio, cut] = h.replies;
  const shown = [...audio.matchAll(/^[┣┗] `([^`]+)`/gm)].map((m) => m[1]).filter((c) => !c.startsWith('.'));
  for (const s of shown) assert.ok(!parse(s).error && E.hasEffect(parse(s)), `"${s}" works`);
  const flat = shown.map((s) => JSON.stringify(parse(s)));
  for (const n of Object.keys(E.STYLES)) assert.ok(flat.includes(JSON.stringify(parse(n))), `${n} is in the menu`);
  for (const [, line] of `${audio}\n${cut}`.matchAll(/`\.(?:audio|cut) ([^`]+)`/g)) assert.ok(!parse(line).error, line);
  assert.doesNotMatch(audio + cut, / · /, 'one command per line, no dotted rows');
  assert.doesNotMatch(audio + cut, /\p{Extended_Pictographic}/u, 'no emoji: the owner asked for plain menus');
  for (const l of audio.split('\n')) assert.ok(l.length <= 38, `too long: ${l}`);
});

// ── the commands ──
async function harness(over = {}) {
  const replies = [], sent = [], edits = [], joins = [];
  const mod = await loadModule('rf/commands/audio-edit.js', {
    stubs: {
      '@whiskeysockets/baileys': { downloadContentFromMessage() {} },
      '../lib/helpers.js': { PREFIX: () => '.', unwrapMessage: (m) => m?.ephemeralMessage?.message || m, reply: async (_s, _m, c) => { replies.push(c); } },
      '../lib/audio-edit.js': { ...E },
      '../lib/audio-sticker.js': { isNoStream: (e) => /matches no streams/.test(e?.message) },
    },
    globals: { console: { ...console, error() {} } },
  });
  let clock = 1e6;
  const deps = {
    now: () => clock,
    download: async (node, type) => Buffer.from(`${type}:${node.tag}`),
    editAudio: async (buf, ext, e, o) => { if (over.fail) throw new Error(over.fail); edits.push({ buf: String(buf), ext, e, o }); return { buffer: Buffer.from('out'), mimetype: 'x/y', ptt: o.voice }; },
    joinAudio: async (a, b, o) => { if (over.fail) throw new Error(over.fail); joins.push([String(a.buffer), String(b.buffer), o.voice]); return { buffer: Buffer.from('out'), mimetype: 'x/y', ptt: o.voice }; },
  };
  const sock = { sendMessage: async (jid, c) => { sent.push({ jid, ...c }); } };
  const run = (name, line, quotedMessage, sender = 'me') => mod.commands.find((c) => c.name === name)
    .execute(sock, { key: { remoteJid: 'g@g.us' } }, line ? line.split(' ') : [], { chatID: 'g@g.us', senderID: sender, quotedMessage }, deps);
  return { run, replies, sent, edits, joins, over, tick: (ms) => { clock += ms; } };
}
const VN = (tag = 'vn') => ({ audioMessage: { tag, ptt: true, seconds: 60, mimetype: 'audio/ogg; codecs=opus' } });
const FILE = { documentWithCaptionMessage: { message: { documentMessage: { tag: 'f', mimetype: 'audio/mpeg' } } } };

test('.cut edits the replied voice note, song file or video', async () => {
  const h = await harness();
  await h.run('cut', '0:10 0:20', VN());
  await h.run('cut', '0:10 0:20', FILE);
  await h.run('cut', '0:10 0:20', { videoMessage: { tag: 'v', mimetype: 'video/mp4' } });
  assert.deepEqual(h.edits.map((x) => [x.buf, x.ext, x.o.voice]), [['audio:vn', 'ogg', true], ['document:f', 'mp3', false], ['video:v', 'mp4', false]]);
  assert.equal(h.sent.length, 3); assert.equal(h.sent[0].ptt, true); assert.equal(h.replies.length, 0);
});

test('.cut / .audio explain themselves instead of failing silently', async () => {
  const h = await harness();
  await h.run('cut', '', VN()); assert.match(h.replies.at(-1), /CUT AUDIO/);
  await h.run('audio', '', VN()); assert.match(h.replies.at(-1), /AUDIO STUDIO/);
  await h.run('cut', '0:10 0:20'); assert.match(h.replies.at(-1), /Reply to a voice note, song or video with \*\.cut 0:10 0:20\*/);
  await h.run('cut', '0:10 0:20', { documentMessage: { mimetype: 'application/pdf' } }); assert.match(h.replies.at(-1), /Reply to a voice note/);
  await h.run('cut', '0:20 0:10', VN()); assert.match(h.replies.at(-1), /has to come after/);
  h.over.fail = 'Stream map matches no streams';
  await h.run('audio', 'bass', VN()); assert.match(h.replies.at(-1), /there's no sound in it/);
  assert.equal(h.sent.length, 0);
});

test('.join: first, then second; per person; survives a failure; expires', async () => {
  const h = await harness();
  await h.run('join', '', VN('a')); assert.match(h.replies.at(-1), /Got the first one/);
  await h.run('join', '', VN('other'), 'someone else'); assert.match(h.replies.at(-1), /Got the first one/);
  h.over.fail = 'boom'; await h.run('join', '', VN('b')); assert.match(h.replies.at(-1), /still saved/);
  h.over.fail = null; await h.run('join', '', VN('b'));
  assert.deepEqual(h.joins, [['audio:a', 'audio:b', true]]);
  await h.run('join', ''); assert.match(h.replies.at(-1), /Join two audios/);
  await h.run('join', '', VN('c')); h.tick(31 * 60000);
  await h.run('join', '', VN('d')); assert.match(h.replies.at(-1), /Got the first one/);
  await h.run('join', 'cancel'); assert.match(h.replies.at(-1), /Forgotten/);
});
