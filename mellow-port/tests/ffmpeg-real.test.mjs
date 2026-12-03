// Runs the sound-sticker ffmpeg helpers against the REAL ffmpeg when it's
// installed (skipped otherwise): the bugs here only show up with real ffmpeg.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const A = await import(new URL('../rf/lib/audio-sticker.js', import.meta.url));
let hasFfmpeg = false;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); hasFfmpeg = true; } catch { /* not installed */ }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-ff-'));
const make = (name, args) => { const f = path.join(dir, name); execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args, f]); return fs.readFileSync(f); };

test('a WhatsApp voice note (.ogg in, .ogg out) converts — it used to collide with its own file name', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const voice = make('vn.ogg', ['-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '3', '-c:a', 'libopus', '-f', 'ogg']);
  const quiet = console.error; console.error = () => {};
  try {
    const opus = await A.toVoiceOpus(voice, 'ogg', 15);
    assert.ok(opus.length > 500);
    assert.equal(opus.toString('ascii', 0, 4), 'OggS');
    // a clip with no sound: ffmpeg's real reason comes through, not its generic last line
    const silent = make('silent.mp4', ['-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    await assert.rejects(A.toVoiceOpus(silent, 'mp4', 15), (e) => A.isNoStream(e) && /does not contain any stream/.test(e.message) && !/Invalid argument/.test(e.message));
    // a .webp image cropped to a .webp sticker (same extension in and out)
    const webp = make('img.webp', ['-f', 'lavfi', '-i', 'testsrc=size=320x200', '-frames:v', '1', '-c:v', 'libwebp']);
    const sticker = await A.imageToCroppedWebp(webp, 0.5, 'webp');
    assert.equal(sticker.toString('ascii', 8, 12), 'WEBP');
  } finally { console.error = quiet; }
});

test('ffmpegReason skips the generic "Error opening output files" summary', () => {
  assert.equal(A.ffmpegReason('[out#0/ogg @ 0x5] Output file does not contain any stream\nError opening output file x.ogg.\nError opening output files: Invalid argument\n', 234), 'Output file does not contain any stream');
  assert.equal(A.ffmpegReason('Output x.ogg same as Input #0 - exiting\nError opening output file x.ogg.\nError opening output files: Invalid argument', 234), 'Output x.ogg same as Input #0 - exiting');
  assert.equal(A.ffmpegReason('', 1), 'exit code 1');
});
