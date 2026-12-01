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
