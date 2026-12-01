import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

const Y = await import(new URL('../rf/lib/yt-find.js', import.meta.url));

/** A server that answers like YouTube now does: ~20 KB of response headers. */
async function bigHeaderServer() {
  const server = http.createServer((_req, res) => {
    res.setHeader('connection-allowlist-report-only', 'x'.repeat(20000));
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/results`, close: () => new Promise((r) => server.close(r)) };
}
const get = (url, opts) => new Promise((resolve, reject) => {
  const req = opts ? http.get(url, opts, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }) : http.get(url, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
});
const request = (opts) => new Promise((resolve, reject) => {
  const req = http.request(opts, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject);
  req.end();
});

test('YouTube-sized response headers: fail on Node\'s default, work once the limit is raised', async () => {
  const s = await bigHeaderServer();
  try {
    await assert.rejects(get(s.url), /Header overflow|HPE_HEADER_OVERFLOW/);  // what yt-search hit
    Y.raiseHeaderLimit();
    Y.raiseHeaderLimit();                                                    // idempotent
    assert.equal(await get(s.url), 200);                                     // get(url)
    assert.equal(await get(s.url, { headers: { a: '1' } }), 200);            // get(url, options)
    const u = new URL(s.url);
    assert.equal(await request({ hostname: u.hostname, port: u.port, path: u.pathname }), 200); // request(options) — how yt-search/dasu calls it
    await assert.rejects(get(s.url, { maxHeaderSize: 1024 }), /Header overflow|HPE_HEADER_OVERFLOW/); // a caller's own limit is kept
  } finally { await s.close(); }
});

test('errors become one readable line (no JSON dump of the request in the chat)', () => {
  const dasu = new Error('Parse Error: Header overflow\n{\n  "protocol": "https:",\n  "host": "www.youtube.com"\n}');
  assert.equal(Y.shortError(dasu), "YouTube's reply was too large to read");
  assert.equal(Y.shortError(new Error('getaddrinfo ENOTFOUND www.youtube.com')), "couldn't reach YouTube right now");
  assert.equal(Y.shortError(new Error('Video unavailable {"id":"x"}')), 'Video unavailable');
  assert.equal(Y.shortError(null), 'unknown error');
});

test('search: yt-search first; if it fails, yt-dlp\'s own search; both failing explains both', async () => {
  const hit = { videos: [{ title: 'A', url: 'u', seconds: 60 }] };
  assert.equal(await Y.searchYouTube('q', { yts: async () => hit, ytDlpSearch: async () => { throw new Error('unused'); } }), hit);
  const quiet = console.error; console.error = () => {};
  try {
    const backup = { videos: [{ title: 'B', url: 'v', seconds: 61 }] };
    assert.equal(await Y.searchYouTube('q', { yts: async () => { throw new Error('Parse Error: Header overflow\n{}'); }, ytDlpSearch: async () => backup }), backup);
    assert.equal(await Y.searchYouTube('q', { yts: async () => ({ videos: [] }), ytDlpSearch: async () => backup }), backup);
    await assert.rejects(
      Y.searchYouTube('q', { yts: async () => { throw new Error('Parse Error: Header overflow\n{}'); }, ytDlpSearch: async () => { throw new Error("yt-dlp isn't installed"); } }),
      /^Error: YouTube search failed: YouTube's reply was too large to read; backup: yt-dlp isn't installed$/,
    );
  } finally { console.error = quiet; }
  let asked;
  await Y.searchYouTube({ videoId: 'abcdefghijk' }, { yts: async (x) => { asked = x; return { title: 'T' }; } });
  assert.deepEqual(asked, { videoId: 'abcdefghijk' });               // a single video's details go straight to yt-search
});

function fakeSpawn({ stdout = '', stderr = '', code = 0 } = {}) {
  const calls = [];
  const spawnFn = (bin, args) => {
    calls.push([bin, args]);
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    setImmediate(() => { if (stdout) p.stdout.emit('data', stdout); if (stderr) p.stderr.emit('data', stderr); p.emit('close', code); });
    return p;
  };
  return { spawnFn, calls };
}

test('yt-dlp search results come back in yt-search\'s shape (what the cards and pickers read)', async () => {
  const json = JSON.stringify({ _type: 'playlist', entries: [
    { id: '4UkBRBwonNc', title: 'Bungou Stray Dogs 「 AMV 」- Hypnotic', duration: 63, channel: 'Royalxx', view_count: 1224053 },
    { id: 'bad', title: 'not a video id' },
    { id: 'vy8btq__JDM', title: 'Compilation', duration: 3725, uploader: 'Someone' },
  ] });
  const f = fakeSpawn({ stdout: json });
  const r = await Y.ytDlpSearch('bungo stray dogs edit', 8, { bin: process.execPath, spawnFn: f.spawnFn });
  assert.deepEqual(f.calls[0][1], ['--flat-playlist', '--dump-single-json', '--no-warnings', '--quiet', 'ytsearch8:bungo stray dogs edit']);
  assert.equal(r.videos.length, 2);
  assert.deepEqual(r.videos[0], {
    type: 'video', videoId: '4UkBRBwonNc', url: 'https://www.youtube.com/watch?v=4UkBRBwonNc', title: 'Bungou Stray Dogs 「 AMV 」- Hypnotic', description: '',
    seconds: 63, timestamp: '1:03', duration: { seconds: 63, timestamp: '1:03' }, views: 1224053, ago: '',
    author: { name: 'Royalxx', url: '' }, image: 'https://i.ytimg.com/vi/4UkBRBwonNc/hqdefault.jpg', thumbnail: 'https://i.ytimg.com/vi/4UkBRBwonNc/hqdefault.jpg',
  });
  assert.equal(r.videos[1].timestamp, '1:02:05');
  assert.equal(r.videos[1].author.name, 'Someone');

  await assert.rejects(Y.ytDlpSearch('q', 8, { bin: process.execPath, spawnFn: fakeSpawn({ stderr: 'WARNING: x\nERROR: Unable to download API page', code: 1 }).spawnFn }), /yt-dlp search failed: ERROR: Unable to download API page/);
  await assert.rejects(Y.ytDlpSearch('q', 8, { bin: '/nope/yt-dlp_linux' }), /yt-dlp isn't installed/);
});
