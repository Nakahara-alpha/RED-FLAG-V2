import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { loadModule, helperStubs, fakeClock } from './support.mjs';

const quote = (audio = {}) => ({
  key: { id: 'fixture', remoteJid: 'fixture@s.whatsapp.net' },
  message: { ephemeralMessage: { message: { extendedTextMessage: {
    text: '.transcribe', contextInfo: { quotedMessage: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, ...audio } } },
  } } } },
});

async function harness(options = {}) {
  const replies = [], requests = [], downloads = [], clock = fakeClock();
  const plugin = await loadModule('plugins/rf-transcribe.js', {
    stubs: { ...helperStubs, '@whiskeysockets/baileys': {
      downloadMediaMessage() {},
      async downloadContentFromMessage(...args) {
        downloads.push(args);
        if (options.download) return options.download();
        return Readable.from(options.chunks ?? [Buffer.from('fixture-audio')]);
      },
    } },
    globals: { ...clock.globals, process: { env: { GROQ_API_KEY: options.key ?? 'fixture-key' } },
      async fetch(url, request) {
        requests.push({ url, ...request });
        return { ok: !options.status, status: options.status || 200, json: async () => ({ text: options.text ?? '  Hello from the voice note.  ' }) };
      },
    },
  });
  const sock = { sendMessage: async (_jid, content) => { replies.push(content.text); } };
  return { ...clock, replies, requests, downloads, plugin: plugin.default,
    run: (msg = quote(), mellow = {}) => plugin.default.execute(sock, msg, [], mellow) };
}

test('registered .transcribe/.vn sends quoted voice-note audio to real Whisper helper', async () => {
  const h = await harness();
  assert.equal(h.plugin.name, 'transcribe');
  assert.ok(h.plugin.aliases.includes('vn'));
  assert.equal(h.plugin.ownerOnly, false);
  assert.equal(h.downloads.length, 0); // Registration never processes audio automatically.
  const timers = h.count(); // only the one that re-registers the command after startup
  assert.equal(timers, 1);
  await h.run();
  assert.equal(h.downloads[0][1], 'audio');
  const r = h.requests[0];
  assert.equal(r.url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(r.headers.Authorization, 'Bearer fixture-key');
  assert.equal(r.body.get('model'), 'whisper-large-v3-turbo');
  assert.equal(r.body.get('file').name, 'audio.ogg');
  assert.equal(r.body.get('file').type, 'audio/ogg');
  assert.equal(await r.body.get('file').text(), 'fixture-audio');
  assert.match(h.replies[0], /Transcript.*\n\nHello from the voice note\./s);
  assert.equal(h.count(), timers);
});

test('Mellow quotedMessage and audio file MIME are supported', async () => {
  const h = await harness();
  await h.run({ key: quote().key, message: { conversation: '.vn' } }, {
    quotedMessage: { ephemeralMessage: { message: { audioMessage: { mimetype: 'audio/mp4' } } } },
  });
  assert.equal(h.requests[0].body.get('file').name, 'audio.m4a');
});

test('missing quote, wrong quote, and missing key avoid downloading', async () => {
  for (const message of [{ conversation: '.transcribe' }, { extendedTextMessage: { contextInfo: { quotedMessage: { imageMessage: {} } } } }]) {
    const h = await harness();
    await h.run({ key: quote().key, message });
    assert.match(h.replies[0], /Reply to a/);
    assert.equal(h.downloads.length, 0);
  }
  const h = await harness({ key: ' ' });
  await h.run();
  assert.match(h.replies[0], /GROQ_API_KEY/);
  assert.equal(h.downloads.length, 0);
});

test('declared and streamed file size limits prevent provider requests', async () => {
  const declared = await harness();
  await declared.run(quote({ fileLength: { toString: () => String(21 * 1024 * 1024) } }));
  assert.equal(declared.downloads.length, 0);
  assert.match(declared.replies[0], /too large/);
  const streaming = await harness({ chunks: [Buffer.alloc(20 * 1024 * 1024), Buffer.from('x')] });
  await streaming.run();
  assert.equal(streaming.requests.length, 0);
  assert.match(streaming.replies[0], /too large/);
});

test('empty audio and speechless audio have clear responses', async () => {
  const empty = await harness({ chunks: [] });
  await empty.run();
  assert.match(empty.replies[0], /empty audio/);
  assert.equal(empty.requests.length, 0);
  const silent = await harness({ text: '' });
  await silent.run();
  assert.match(silent.replies[0], /No speech/);
});

test('provider failures are reported without response bodies or keys', async () => {
  for (const [status, expected] of [[401, /rejected the API key/], [403, /rejected the API key/], [429, /limit was reached/], [500, /service is busy/]]) {
    const h = await harness({ status });
    await h.run();
    assert.match(h.replies[0], expected);
    assert.equal(h.replies[0].includes('fixture-key'), false);
  }
});

test('long transcripts split into ordered replies without truncation', async () => {
  const original = 'a'.repeat(7500);
  const h = await harness({ text: original });
  await h.run();
  assert.equal(h.replies.length, 3);
  assert.equal(h.replies.map(t => t.split('\n\n')[1]).join(''), original);
});

test('a stalled download times out and disposes a stream returned late', async () => {
  let resolve, destroyed = false;
  const h = await harness({ download: () => new Promise(r => resolve = r) });
  const run = h.run();
  await h.advance(60001);
  await run;
  assert.match(h.replies[0], /timed out/);
  resolve({ destroy() { destroyed = true; } });
  await h.advance(0);
  assert.equal(destroyed, true);
  assert.equal(h.requests.length, 0);
});

test('a stalled body times out and destroys its readable stream', async () => {
  const stream = new Readable({ read() {} });
  const h = await harness({ download: () => stream });
  const run = h.run();
  await h.advance(60001);
  await run;
  assert.equal(stream.destroyed, true);
  assert.match(h.replies[0], /timed out/);
});
