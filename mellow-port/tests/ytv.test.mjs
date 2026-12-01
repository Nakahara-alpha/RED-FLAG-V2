import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './support.mjs';

const YT = await import(new URL('../rf/lib/yt-find.js', import.meta.url));

const plain = (v) => JSON.parse(JSON.stringify(v));
const HIT = { title: 'あぶく', author: { name: 'Artist' }, timestamp: '4:01', seconds: 241, views: 1200000, ago: '1 year ago', url: 'https://youtube.com/watch?v=AAAAAAAAAAA', image: 'https://i.ytimg.com/a.jpg' };

async function harness(over = {}) {
  const mod = await loadModule('plugins/rf-ytv.js', {
    stubs: { fs: { default: {} }, '../rf/lib/yt-find.js': { raiseHeaderLimit() {}, searchYouTube: async () => ({ videos: [] }), shortError: YT.shortError } },
    globals: { setTimeout: () => ({ unref() {} }), process: { env: {} }, console: { log() {}, warn() {}, error() {} } },
  });
  const sent = [], removed = [], searched = [], downloaded = [];
  const deps = {
    search: async (q) => { searched.push(q); return typeof q === 'object' ? { ...HIT, url: 'ignored' } : { videos: [{ ...HIT, seconds: 3600, url: 'https://long' }, HIT] }; },
    fetchBuffer: async () => Buffer.from('cover'),
    ytVideo: async (url) => { downloaded.push(url); return '/tmp/v.mp4'; },
    toVideo: async (b) => Buffer.from(`h264:${b}`),
    readFile: () => Buffer.from('raw'),
    removeFile: (f) => removed.push(f),
    ...over,
  };
  const sock = { sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); } };
  return { mod, sent, removed, searched, downloaded,
    run: (args, mellow = { chatID: 'c' }) => mod.handleYtv(sock, { key: { remoteJid: 'c' } }, args, mellow, deps) };
}

test('a song NAME is searched, then a details card and the video are sent', async () => {
  const h = await harness();
  await h.run(['あぶく']);
  assert.equal(h.searched[0], 'あぶく');
  assert.deepEqual(h.downloaded, ['https://youtube.com/watch?v=AAAAAAAAAAA']); // >20 min result skipped
  assert.equal(h.sent[0].content.image.toString(), 'cover');
  assert.equal(h.sent[0].content.caption, '🎬 *Downloading…*\n\n┏ *あぶく*\n┣ 📺 Artist\n┗ ⏱️ 4:01\n\n*© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*');
  assert.equal(h.sent[1].content.video.toString(), 'h264:raw');
  assert.equal(h.sent[1].content.caption, '*あぶく* · Artist');
  assert.deepEqual(plain(h.removed), ['/tmp/v.mp4']);
});

test('a YouTube link (any format) downloads that exact video, with details when available', async () => {
  for (const link of ['https://youtu.be/BBBBBBBBBBB?si=x', 'https://www.youtube.com/shorts/BBBBBBBBBBB', 'https://m.youtube.com/watch?feature=share&v=BBBBBBBBBBB']) {
    const h = await harness();
    await h.run([link]);
    assert.deepEqual(h.downloaded, ['https://www.youtube.com/watch?v=BBBBBBBBBBB']);
    assert.deepEqual(plain(h.searched), [{ videoId: 'BBBBBBBBBBB' }]);
    assert.match(h.sent[0].content.caption, /Downloading…/);
  }
  const noInfo = await harness({ search: async () => { throw new Error('lookup down'); } });
  await noInfo.run(['https://youtu.be/BBBBBBBBBBB']);
  assert.equal(noInfo.sent.length, 1); // no card, just the video
  assert.ok(noInfo.sent[0].content.video);
});

test('big videos go as a document; re-encode failure sends the original', async () => {
  const big = await harness({ readFile: () => Buffer.alloc(70 * 1024 * 1024), toVideo: async () => { throw new Error('ffmpeg'); } });
  await big.run(['x']);
  const doc = big.sent.at(-1).content;
  assert.equal(doc.mimetype, 'video/mp4');
  assert.equal(doc.fileName, 'あぶく.mp4');
  assert.equal(doc.document.length, 70 * 1024 * 1024);
});

test('clear replies: nothing given, nothing found, empty or failed download', async () => {
  const a = await harness();
  await a.run([]);
  assert.match(a.sent[0].content.text, /link or a song\/video name/);
  const b = await harness({ search: async () => ({ videos: [] }) });
  await b.run(['zzz']);
  assert.match(b.sent[0].content.text, /No video under 20 minutes/);
  const c = await harness({ ytVideo: async () => { throw new Error('YT Error: No cookies.txt'); } });
  await c.run(['x']);
  assert.match(c.sent.at(-1).content.text, /No cookies\.txt/);
  const d = await harness({ readFile: () => Buffer.alloc(0) });
  await d.run(['x']);
  assert.match(d.sent.at(-1).content.text, /came back empty/);
  assert.deepEqual(plain(d.removed), ['/tmp/v.mp4']);
});

test('replying to a message with .ytv uses its link or text', async () => {
  const h = await harness();
  await h.run([], { chatID: 'c', quotedMessageText: 'Ado - Usseewa' });
  assert.equal(h.searched[0], 'Ado - Usseewa');
});

test('a failed search shows one readable line, never the raw request dump', async () => {
  const h = await harness({ search: async () => { throw new Error('Parse Error: Header overflow\n{\n  "protocol": "https:",\n  "host": "www.youtube.com"\n}'); } });
  await h.run(['bungo', 'stray', 'dogs', 'edit']);
  assert.equal(h.sent.at(-1).content.text, "🎬 Couldn't get that video: YouTube's reply was too large to read");
});
