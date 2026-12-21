import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadModule } from './support.mjs';
import { toWhatsAppAudio, audioMimeFor } from '../rf/lib/wa-audio.js';

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

test('labels: each format gets its real MIME type', () => {
  assert.equal(audioMimeFor('/tmp/a.mp3'), 'audio/mpeg');
  assert.equal(audioMimeFor('/tmp/a.m4a'), 'audio/mp4');
  assert.equal(audioMimeFor('/tmp/a.opus'), 'audio/ogg');
});

test('if ffmpeg fails, the original goes out with its CORRECT label (never mp3-as-mp4)', async () => {
  const r = await quiet(() => toWhatsAppAudio(Buffer.from('mp3data'), '/tmp/x.mp3', { run: async () => { throw new Error('boom'); } }));
  assert.equal(r.buffer.toString(), 'mp3data');
  assert.equal(r.mimetype, 'audio/mpeg');
  assert.equal(r.converted, false);
});

test('real ffmpeg: an MP3 with cover art becomes playable AAC/m4a with title kept', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audio-'));
  try {
    const mp3 = path.join(dir, 'song.mp3'), cover = path.join(dir, 'c.png'), tagged = path.join(dir, 'tagged.mp3');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '64k', '-metadata', 'title=Last Last', mp3]);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64', '-frames:v', '1', cover]);
    // Same shape as yt-dlp + node-id3 output: audio plus an attached cover picture.
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', mp3, '-i', cover, '-map', '0:a', '-map', '1:v', '-c', 'copy', '-id3v2_version', '3', '-disposition:v', 'attached_pic', tagged]);
    const r = await toWhatsAppAudio(fs.readFileSync(tagged), tagged);
    assert.equal(r.converted, true);
    assert.equal(r.mimetype, 'audio/mp4');
    const out = path.join(dir, 'out.m4a');
    fs.writeFileSync(out, r.buffer);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]).toString());
    assert.deepEqual(probe.streams.map((s) => s.codec_name), ['aac'], 'one AAC audio stream, cover dropped');
    assert.equal(probe.streams[0].sample_rate, '44100');
    assert.match(probe.format.format_name, /mp4|m4a/);
    assert.ok(Number(probe.format.duration) > 2.5);
    assert.equal(probe.format.tags?.title, 'Last Last');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── .yta override ────────────────────────────────────────────────────────────
async function yta(over = {}) {
  const mod = await loadModule('plugins/rf-yta.js', {
    stubs: {
      fs: { default: {} },
      '../rf/lib/yt-find.js': { raiseHeaderLimit() {}, shortError: (e) => String(e?.message || e) },
      '../rf/lib/wa-audio.js': { toWhatsAppAudio: async (buf) => ({ buffer: Buffer.from(`aac<${buf}>`), mimetype: 'audio/mp4', converted: true }) },
    },
    globals: { setTimeout: () => ({ unref() {} }), process: { env: {} }, console: { log() {}, warn() {}, error() {} } },
  });
  const sent = [], removed = [];
  const deps = { ytAudio: async () => '/tmp/a.mp3', readFile: () => Buffer.from('mp3'), removeFile: (f) => removed.push(f), ...over };
  const sock = { sendMessage: async (jid, content) => { sent.push(content); } };
  return { sent, removed, run: (args, mellow = { chatID: 'c@s.whatsapp.net' }) => mod.handleYta(sock, { key: { remoteJid: 'c@s.whatsapp.net' } }, args, mellow, deps) };
}

test('.yta sends converted AAC labelled audio/mp4 and cleans up', async () => {
  const h = await yta();
  await h.run(['https://youtu.be/421w1j87fEM']);
  assert.equal(h.sent[0].audio.toString(), 'aac<mp3>');
  assert.equal(h.sent[0].mimetype, 'audio/mp4');
  assert.deepEqual(h.removed, ['/tmp/a.mp3']);
});

test('.yta works from a replied link and rejects non-YouTube links', async () => {
  const h = await yta();
  await h.run([], { chatID: 'c', quotedMessage: {}, quotedLink: 'https://www.youtube.com/watch?v=421w1j87fEM&t=3' });
  assert.equal(h.sent[0].mimetype, 'audio/mp4');
  const bad = await yta();
  await bad.run(['https://example.com/x']);
  assert.match(bad.sent[0].text, /valid YouTube/);
});

test('.yta reports a download failure in one short line', async () => {
  const h = await yta({ ytAudio: async () => { throw new Error('Sign in to confirm you’re not a bot'); } });
  await h.run(['https://youtu.be/421w1j87fEM']);
  assert.match(h.sent[0].text, /Couldn't get that audio: Sign in/);
});
