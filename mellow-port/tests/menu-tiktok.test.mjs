import test from 'node:test';
import assert from 'node:assert/strict';
import nodePath from 'node:path';
import { loadModule } from './support.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const noTimer = () => ({ unref() {} });

async function menuModule() {
  return loadModule('rf/commands/menu.js', {
    stubs: {
      fs: { default: { statSync() { throw new Error('none'); }, readFileSync() {} } },
      path: { default: nodePath },
      url: { fileURLToPath: () => '/fixture/rf/commands/menu.js' },
      '../lib/helpers.js': { PREFIX: () => '.', reply: async () => {}, fmtDuration: () => '1m' },
    },
    globals: { setTimeout: noTimer, process: { env: {}, uptime: () => 60, cwd: () => '/fixture' } },
  });
}

const MELLOW = [
  { name: 'fb', description: 'Download Facebook videos', usage: '.fb <url> or reply to a Facebook link with .fb', category: 'Downloaders' },
  { name: 'ytv', description: 'curated now', category: 'Downloaders' },
  { name: 'yta', description: 'Download YouTube audio', usage: '.yta <url>', category: 'Downloaders' },
  { name: 'kick', description: 'Kick a member', category: 'group' },
  { name: 'vv', description: 'curated already', category: 'Media' },          // in SECTIONS
  { name: 'todos', description: 'alias of curated todo', category: 'redflag' }, // curated alias
  { name: 'play', description: 'hidden on purpose', category: 'Downloaders' },  // HIDDEN_FROM_MENU
  { name: '' }, null,
];

test('registry commands missing from the curated menu are picked up with their details', async () => {
  const m = await menuModule();
  const extras = plain(m.registryExtras(MELLOW));
  const names = extras.map(e => e.name);
  assert.ok(names.includes('fb') && names.includes('yta') && names.includes('kick'));
  assert.ok(!names.includes('ytv')); // curated in DOWNLOADS now
  assert.ok(!names.includes('vv'));     // curated entry wins
  assert.ok(!names.includes('todos'));  // already a curated alias
  const fb = extras.find(e => e.name === 'fb');
  assert.equal(fb.usage, 'fb <url> or reply to a Facebook link with .fb');
  assert.equal(fb.live, true);
  assert.equal(fb.section, 'DOWNLOADS');
  assert.equal(fb.desc, 'Facebook video downloader');
});

test('every extra command is explained inside the menu\'s own sections, not a name dump', async () => {
  const m = await menuModule();
  const extras = m.registryExtras([...MELLOW,
    { name: 'morse', category: 'Fun', description: 'convert text to morse code.' },
    { name: 'setvar', category: 'Vars' },
    { name: 'help', category: 'General', description: 'Get help' },
    { name: 'newthing', category: 'Weird', description: 'does a brand new thing!' },
  ]);
  const { text } = m.buildMenuParts(extras);
  // Mellow built-ins get written explanations in the matching curated section.
  const dl = text.slice(text.indexOf('⬇️ *DOWNLOADS*'), text.indexOf('🔔'));
  assert.match(dl, /`\.fb` — Facebook video downloader/);
  assert.match(dl, /`\.yta` — YouTube link → MP3 audio/);
  assert.match(text, /👥 \*GROUP ADMIN\*[\s\S]*`\.kick` — Remove someone \(reply \/ @mention\)/);
  // New sections sit before SYSTEM; unknown categories land in MORE with their own (tidied) words.
  assert.match(text, /🧰 \*TOOLS & FUN\*\n┗ `\.morse` — Text → Morse code/);
  assert.match(text, /👑 \*OWNER\*\n┗ `\.setvar` — Set a config value/);
  assert.match(text, /📦 \*MORE\*\n┗ `\.newthing` — Does a brand new thing\n/);
  assert.ok(text.indexOf('👑 *OWNER*') < text.indexOf('⚙️ *SYSTEM*'));
  assert.doesNotMatch(text, /`\.help`|`\.play`|MORE COMMANDS|\*Downloaders:\*/);
  // Every row has an explanation, and the last row of each section closes with ┗.
  for (const line of text.split('\n').filter(l => /^[┣┗] /.test(l))) assert.match(line, /^[┣┗] `\.[\w-]+` — \S/);
  assert.match(text, /`\.ytv` — Search & send a YouTube video/);
  assert.match(text.trim().split('\n').at(-1), /help <command>/);
  assert.doesNotMatch(m.buildMenuParts([]).text, /TOOLS & FUN|OWNER\*|MORE\*/);
});

async function tiktokModule(deps = {}) {
  const sent = [], logs = [];
  const mod = await loadModule('plugins/rf-tiktok.js', {
    stubs: {
      fs: { default: {} }, path: { default: nodePath },
      '../rf/lib/helpers.js': {
        getText: (m) => m?.conversation || '', quotedInfo: () => null,
        fetchJson: async () => { throw new Error('offline'); },
        fetchBuffer: async (u) => { if (deps.badImages) throw new Error('img down'); return Buffer.from(`buf:${u}`); },
      },
    },
    globals: {
      setTimeout: noTimer, URL,
      console: { log() {}, warn() {}, error: (...a) => logs.push(a.join(' ')) },
      fetch: async () => { throw new Error('offline'); },
    },
  });
  const sock = { sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); return { key: {} }; } };
  return { mod, sock, sent, logs };
}

test('TikTok links are found with or without a scheme; other hosts are ignored', async () => {
  const { mod } = await tiktokModule();
  assert.equal(mod.extractTikTokUrl('look vm.tiktok.com/ZMabc123/ lol'), 'https://vm.tiktok.com/ZMabc123/');
  assert.equal(mod.extractTikTokUrl('https://www.tiktok.com/@a/video/123?x=1).'), 'https://www.tiktok.com/@a/video/123?x=1');
  assert.equal(mod.extractTikTokUrl('https://youtube.com/watch?v=x'), null);
  assert.equal(mod.absoluteTikwm('/video/media/play/1.mp4'), 'https://www.tikwm.com/video/media/play/1.mp4');
  assert.equal(mod.absoluteTikwm('https://x/y.mp4'), 'https://x/y.mp4');
});

test('when gallery-dl fails, the yt-dlp downloader (same as .ytv/.tiktok2) delivers the video', async () => {
  const h = await tiktokModule();
  const ok = await h.mod.downloadTikTok(h.sock, 'chat', { key: {} }, 'https://vm.tiktok.com/x/', {
    tikwmLookup: async () => { throw new Error('Free Api Limit'); },
    ytDlpVideo: async () => Buffer.from('mp4-bytes'),
    galleryFiles: async () => { throw new Error('gallery-dl exited with code 1'); },
  });
  assert.equal(ok, true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].content.video.toString(), 'mp4-bytes');
  assert.equal(h.sent[0].content.caption, '🎵 TikTok');
});

test('TikWM slideshow images (relative paths) are sent before its audio-only play link', async () => {
  const h = await tiktokModule();
  const ok = await h.mod.downloadTikTok(h.sock, 'chat', { key: {} }, 'https://vm.tiktok.com/x/', {
    galleryFiles: async () => { throw new Error('down'); },
    ytDlpVideo: async () => { throw new Error('down'); },
    tikwmLookup: async () => ({ title: 'my post', images: ['/img/1.jpg', { url: 'https://cdn/2.jpg' }], play: '/music.mp3' }),
  });
  assert.equal(ok, true);
  assert.deepEqual(h.sent.map(s => s.content.image.toString()), ['buf:https://www.tikwm.com/img/1.jpg', 'buf:https://cdn/2.jpg']);
  assert.equal(h.sent[0].content.caption, '🎵 my post');
  assert.equal(h.sent[1].content.caption, undefined);
});

test('gallery-dl covers posts the others miss, and total failure is logged with every reason', async () => {
  const g = await tiktokModule();
  const ok = await g.mod.downloadTikTok(g.sock, 'chat', { key: {} }, 'https://vm.tiktok.com/x/', {
    tikwmLookup: async () => { throw new Error('must not be reached'); },
    ytDlpVideo: async () => { throw new Error('must not be reached'); },
    galleryFiles: async () => [{ kind: 'image', buffer: Buffer.from('a') }, { kind: 'image', buffer: Buffer.from('b') }],
  });
  assert.equal(ok, true);
  assert.equal(g.sent.length, 2);

  const f = await tiktokModule();
  const failed = await f.mod.downloadTikTok(f.sock, 'chat', { key: {} }, 'https://vm.tiktok.com/x/', {
    tikwmLookup: async () => { throw new Error('busy'); },
    ytDlpVideo: async () => { throw new Error('Unsupported URL'); },
    galleryFiles: async () => { throw new Error('gallery-dl was not installed'); },
    ruhendLookup: async () => null,
  });
  assert.equal(failed, false);
  assert.equal(f.sent.length, 0);
  assert.match(f.logs.join('\n'), /gallery-dl: gallery-dl was not installed \| yt-dlp: Unsupported URL \| tikwm: busy \| ruhend: no video/);
});

// ── TikTok search ────────────────────────────────────────────────────────────
test('TikWM search results become clean, downloadable entries', async () => {
  const { mod } = await tiktokModule();
  let asked;
  const res = await mod.tikwmSearch('burna boy dance', 5, { fetchJsonFn: async (u) => { asked = u; return { code: 0, data: { videos: [
    { video_id: '7300000000000000001', title: 'Last Last challenge 🔥 #burnaboy #fyp', play: '/video/media/play/1.mp4', duration: 23, origin_cover: '/c/1.jpg', author: { unique_id: 'dancer1', nickname: 'D' } },
    { video_id: '7300000000000000002', title: '#justtags #only', play: 'https://cdn/2.mp4', duration: 75, author: { unique_id: '' } },
  ] } }; } });
  assert.match(asked, /feed\/search\?keywords=burna%20boy%20dance&count=5/);
  assert.deepEqual(plain(res[0]), { url: 'https://www.tiktok.com/@dancer1/video/7300000000000000001', play: 'https://www.tikwm.com/video/media/play/1.mp4', title: 'Last Last challenge 🔥', author: '@dancer1', duration: 23, cover: 'https://www.tikwm.com/c/1.jpg', images: [] });
  assert.equal(res[1].title, '#justtags #only'); // hashtags-only captions are kept rather than left blank
  await assert.rejects(mod.tikwmSearch('x', 5, { fetchJsonFn: async () => ({ code: -1, msg: 'Free Api Limit' }) }), /Free Api Limit/);
});

test('Bing fallback pulls tiktok video links out of the results page', async () => {
  const { mod } = await tiktokModule();
  const html = '<a href="https://www.tiktok.com/@a.b/video/7311111111111111111?lang=en">x</a> <a href="https://www.tiktok.com/@a.b/video/7311111111111111111">dup</a> <a href="https://tiktok.com/@c_d/photo/7322222222222222222">y</a> <a href="https://www.tiktok.com/tag/x">tag</a>';
  const res = await mod.bingTikTokSearch('q', 8, { fetchFn: async (u) => { assert.match(u, /site%3Atiktok\.com%20q/); return { ok: true, text: async () => html }; } });
  assert.deepEqual(plain(res.map(r => r.url)), ['https://www.tiktok.com/@a.b/video/7311111111111111111', 'https://www.tiktok.com/@c_d/photo/7322222222222222222']);
  const both = await mod.searchTikTok('q', 8, { tikwmSearch: async () => { throw new Error('blocked'); }, bingTikTokSearch: async () => res });
  assert.equal(both.length, 2);
});

test('DuckDuckGo source: video links + clean titles from its plain HTML results; its bot check is a failure, not "none"', async () => {
  const { mod } = await tiktokModule();
  const row = (url, title) => `<div class="result"><h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&amp;rut=abc">${title}</a></h2></div>`;
  const html = [
    row('https://www.tiktok.com/tag/bungostraydogs', 'bungostraydogs | TikTok'),
    row('https://www.tiktok.com/@studio.one/video/7646838219656482078', 'Dazai Osamu <b>Bungo</b> <b>Stray</b> Dogs Edit | TikTok'),
    row('https://www.tiktok.com/@studio.one/video/7646838219656482078?lang=en', 'dup'),
    row('https://www.tiktok.com/@chuu_ya/video/7441286502606409006', 'Chuuya &amp; Dazai &#x27;soukoku&#x27; edit #bsd #fyp - TikTok'),
    row('https://www.tiktok.com/@quiet/video/7633111800631905568', '@quiet on TikTok'),
  ].join('\n');
  let asked;
  const res = await mod.ddgTikTokSearch('bungo stray dogs edit', 8, { fetchFn: async (u) => { asked = u; return { status: 200, text: async () => html }; } });
  assert.equal(asked, 'https://html.duckduckgo.com/html/?q=site%3Atiktok.com%20bungo%20stray%20dogs%20edit');
  assert.deepEqual(plain(res.map((r) => [r.url, r.title, r.author])), [
    ['https://www.tiktok.com/@studio.one/video/7646838219656482078', 'Dazai Osamu Bungo Stray Dogs Edit', '@studio.one'],
    ['https://www.tiktok.com/@chuu_ya/video/7441286502606409006', "Chuuya & Dazai 'soukoku' edit", '@chuu_ya'],
    ['https://www.tiktok.com/@quiet/video/7633111800631905568', 'TikTok video', '@quiet'],
  ]);
  await assert.rejects(mod.ddgTikTokSearch('q', 8, { fetchFn: async () => ({ status: 202, text: async () => '' }) }), /DuckDuckGo HTTP 202/);
});

test('Bing source decodes its wrapped result links (bing.com/ck/a?…&u=a1<base64>)', async () => {
  const { mod } = await tiktokModule();
  const wrap = (url) => `https://www.bing.com/ck/a?!&&p=x&u=a1${Buffer.from(url).toString('base64url')}&ntb=1`;
  const html = `<h2><a href="${wrap('https://en.wikipedia.org/wiki/Bungou_Stray_Dogs')}">Wiki</a></h2>` +
    `<h2 class="b_topTitle"><a target="_blank" href="${wrap('https://www.tiktok.com/@edits4u/video/7500000000000000001')}">Atsushi edit 🔥 | TikTok</a></h2>`;
  const res = await mod.bingTikTokSearch('q', 8, { fetchFn: async () => ({ ok: true, text: async () => html }) });
  assert.deepEqual(plain(res.map((r) => [r.url, r.title])), [['https://www.tiktok.com/@edits4u/video/7500000000000000001', 'Atsushi edit 🔥']]);
});

test('when TikTok search turns the server away, .tiktok sends the closest YouTube video and says so', async () => {
  const h = await tiktokModule();
  const fail = async () => { throw new Error('HTTP 403'); };
  const none = await h.mod.searchTikTok('bsd edit', 5, { tikwmSearch: fail, ddgTikTokSearch: fail, bingTikTokSearch: async () => [] });
  assert.equal(none.length, 0);
  assert.equal(none.blocked, true);
  const empty = await h.mod.searchTikTok('bsd edit', 5, { tikwmSearch: fail, ddgTikTokSearch: async () => [], bingTikTokSearch: async () => [] });
  assert.equal(empty.blocked, undefined);                         // DuckDuckGo answered: genuinely nothing

  const yt = [];
  const msg = { key: { remoteJid: 'chat' } };
  await h.mod.handleTiktok(h.sock, msg, ['bungo', 'stray', 'dogs', 'edit'], { chatID: 'chat' }, { searchTikTok: async () => none, ytv: async (_s, _m, args) => yt.push(args) });
  assert.match(h.sent.at(-1).content.text, /TikTok's search isn't answering this server right now, so here's the closest \*YouTube\* video for "bungo stray dogs edit" instead/);
  assert.deepEqual(plain(yt), [['bungo', 'stray', 'dogs', 'edit']]);
  await h.mod.handleTiktok(h.sock, msg, ['search', 'bsd'], { chatID: 'chat' }, { searchTikTok: async () => none, ytv: async () => { throw new Error('lists never fall back'); } });
  assert.match(h.sent.at(-1).content.text, /isn't answering this server right now\. Send a TikTok link instead, or try \*\.ytv bsd\*/);
});

test('.tiktok <words> sends a card then the top video; search lists, .tiktok <n> grabs one', async () => {
  const h = await tiktokModule();
  const results = [
    { url: 'https://www.tiktok.com/@a/video/1', play: 'https://cdn/1.mp4', title: 'First clip', author: '@a', duration: 23, cover: 'https://cdn/c1.jpg', images: [] },
    { url: 'https://www.tiktok.com/@b/video/2', play: null, title: 'Second clip', author: '@b', duration: 61, cover: null, images: [] },
  ];
  const chained = [];
  const deps = { searchTikTok: async () => results, downloadTikTok: async (_s, _c, _m, url, d) => { chained.push([url, d.caption]); return true; } };
  const msg = { key: { remoteJid: 'chat' } };
  await h.mod.handleTiktok(h.sock, msg, ['burna', 'boy'], { chatID: 'chat' }, deps);
  assert.equal(h.sent[0].content.caption, '🎵 *Downloading…*\n\n┏ *First clip*\n┣ 👤 @a\n┗ ⏱️ 0:23\n\n*© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*');
  assert.equal(h.sent[0].content.image.toString(), 'buf:https://cdn/c1.jpg');
  assert.equal(h.sent[1].content.video.toString(), 'buf:https://cdn/1.mp4'); // TikWM's direct file
  assert.equal(h.sent[1].content.caption, '*First clip* · @a');

  h.sent.length = 0;
  await h.mod.handleTiktok(h.sock, msg, ['search', 'burna', 'boy'], { chatID: 'chat' }, deps);
  assert.match(h.sent[0].content.text, /🔎 \*TikTok\* — "burna boy"\n\n1\. \*First clip\* · @a · 0:23\n2\. \*Second clip\* · @b · 1:01\n\nSend \*\.tiktok <number>\*/);

  h.sent.length = 0;
  await h.mod.handleTiktok(h.sock, msg, ['2'], { chatID: 'chat' }, deps);
  assert.equal(h.sent[0].content.text, '🎵 *Downloading…*\n\n┏ *Second clip*\n┣ 👤 @b\n┗ ⏱️ 1:01\n\n*© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*');
  assert.deepEqual(plain(chained), [['https://www.tiktok.com/@b/video/2', '*Second clip* · @b']]); // no direct file → full chain

  h.sent.length = 0;
  await h.mod.handleTiktok(h.sock, msg, ['9'], { chatID: 'other' }, deps);
  assert.match(h.sent[0].content.text, /No recent search here with a #9/);
  await h.mod.handleTiktok(h.sock, msg, ['zzz'], { chatID: 'chat' }, { searchTikTok: async () => [] });
  assert.match(h.sent.at(-1).content.text, /No TikToks found for "zzz"/);
  await h.mod.handleTiktok(h.sock, msg, [], { chatID: 'chat' }, deps);
  assert.match(h.sent.at(-1).content.text, /`\.tiktok <words>` — search and send the top video/);
});

test('links still download directly, never searched', async () => {
  const h = await tiktokModule();
  const got = [];
  await h.mod.handleTiktok(h.sock, { key: { remoteJid: 'c' } }, ['vm.tiktok.com/ZMabc/'], { chatID: 'c' }, {
    downloadTikTok: async (_s, _c, _m, url) => { got.push(url); return true; }, searchTikTok: async () => { throw new Error('must not search'); },
  });
  assert.deepEqual(plain(got), ['https://vm.tiktok.com/ZMabc/']);
});
