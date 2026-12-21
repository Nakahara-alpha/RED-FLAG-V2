import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './support.mjs';

const YT = await import(new URL('../rf/lib/yt-find.js', import.meta.url));

const VIDEO = { title: 'Burna Boy - Last Last', author: { name: 'Burna Boy' }, timestamp: '2:52', seconds: 172, views: 98765432, ago: '2 years ago', url: 'https://youtube.com/watch?v=abc', image: 'https://i.ytimg.com/x.jpg', description: 'd' };

async function harness(over = {}) {
  const mod = await loadModule('plugins/rf-play.js', {
    stubs: {
      fs: { default: {} },
      '../rf/lib/yt-find.js': { raiseHeaderLimit() {}, searchYouTube: async () => ({ videos: [] }), shortError: YT.shortError },
      '../rf/lib/wa-audio.js': { toWhatsAppAudio: async (buf, file) => ({ buffer: Buffer.from(`aac<${buf}:${file}>`), mimetype: 'audio/mp4', converted: true }) },
    },
    globals: { setTimeout: () => ({ unref() {} }), process: { env: {} }, console: { log() {}, warn() {}, error() {} } },
  });
  const sent = [], removed = [], tagged = [];
  const deps = {
    search: async () => ({ videos: [{ ...VIDEO, seconds: 900, url: 'https://long' }, VIDEO] }),
    fetchBuffer: async () => Buffer.from('cover'),
    ytAudio: async () => '/tmp/song.mp3',
    writeTags: async (tags) => { tagged.push(tags); },
    readFile: () => Buffer.from('mp3'),
    removeFile: (f) => removed.push(f),
    ...over,
  };
  const sock = { sendMessage: async (jid, content, opts) => { sent.push({ jid, content, opts }); } };
  const msg = { key: { remoteJid: 'c@g.us', id: 'm' } };
  return { mod, sent, removed, tagged, run: (args, mellow = { chatID: 'c@g.us' }) => mod.handlePlay(sock, msg, args, mellow, deps) };
}

test('details go out as a normal cover-art photo with caption (no externalAdReply), then the audio', async () => {
  const h = await harness();
  await h.run(['burna', 'boy', 'last', 'last']);
  assert.equal(h.sent.length, 2);
  const [card, audio] = h.sent;
  assert.equal(card.content.image.toString(), 'cover');
  assert.equal(card.content.contextInfo, undefined);
  assert.equal(card.content.caption, '🎧 *Downloading…*\n\n┏ *Last Last*\n┣ 🎤 Burna Boy\n┗ ⏱️ 2:52\n\n*© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*');
  assert.doesNotMatch(card.content.caption, /youtube|views|ago/); // no link, views or upload age
  // The MP3 from yt-dlp is re-encoded to AAC before sending, and labelled to match.
  assert.equal(audio.content.audio.toString(), 'aac<mp3:/tmp/song.mp3>');
  assert.equal(audio.content.mimetype, 'audio/mp4');
  assert.equal(h.tagged[0].artist, 'Burna Boy');
  assert.equal(h.tagged[0].title, 'Last Last');
  assert.equal(h.tagged[0].image.imageBuffer.toString(), 'cover');
  assert.deepEqual(h.removed, ['/tmp/song.mp3']);
});

test('no cover art → plain text details; tag failure never blocks the song', async () => {
  const h = await harness({ fetchBuffer: async () => { throw new Error('404'); }, writeTags: async () => { throw new Error('id3'); } });
  await h.run(['x']);
  assert.match(h.sent[0].content.text, /Last Last/);
  assert.equal(h.sent[1].content.audio.toString(), 'aac<mp3:/tmp/song.mp3>');
});

test('song cards credit the artist only when sure; otherwise the channel', async () => {
  const card = await loadModule('rf/lib/media-card.js', { globals: { process: { env: {} } } });
  const p = (title, author, music = true) => {
    const r = card.parseSong({ title, author: { name: author } }, { music });
    return `${r.title} | ${r.credit ? `${r.credit.icon} ${r.credit.name}` : '-'}`;
  };
  assert.equal(p('LiSA x EIR AOI - Ignite and Rising Hope (Live)', 'Animusic'), 'Ignite and Rising Hope (Live) | 🎤 LiSA x EIR AOI');
  assert.equal(p('Burna Boy - Last Last [Official Music Video]', 'BurnaBoyVEVO'), 'Last Last | 🎤 Burna Boy');
  assert.equal(p('Calm Down (Official Lyric Video) | Rema', 'Rema - Topic'), 'Calm Down | 🎤 Rema');
  assert.equal(p('あぶく', 'ヨルシカ / n-buna Official'), 'あぶく | 🎤 ヨルシカ / n-buna');
  assert.equal(p('Song (feat. Wizkid) (Remix)', 'Some Uploader'), 'Song (feat. Wizkid) (Remix) | 📺 Some Uploader');
  // .ytv (music: false): uploads that aren't clearly music keep their title and credit the channel.
  assert.equal(p('Senjumaru Shutara BanKai vs Royal Guards', 'spade ae', false), 'Senjumaru Shutara BanKai vs Royal Guards | 📺 spade ae');
  assert.equal(p('Naruto vs Sasuke - Final Battle', 'AnimeEdits', false), 'Naruto vs Sasuke - Final Battle | 📺 AnimeEdits');
  assert.equal(p('Burna Boy - Last Last (Official Video)', 'BurnaBoyVEVO', false), 'Last Last | 🎤 Burna Boy');
  assert.equal(card.songCaption({ title: 'Solo' }, 'video'), '🎬 *Downloading…*\n\n▸ *Solo*\n\n*© 𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2*');
});

test('empty query, no results, and download errors get clear replies and cleanup', async () => {
  const a = await harness();
  await a.run([]);
  assert.match(a.sent[0].content.text, /Give me a song name/);
  const b = await harness({ search: async () => ({ videos: [{ ...VIDEO, seconds: 1200 }] }) });
  await b.run(['long']);
  assert.match(b.sent[0].content.text, /No song under 10 minutes/);
  const c = await harness({ ytAudio: async () => { throw new Error('YT Error: No cookies.txt'); } });
  await c.run(['x']);
  assert.match(c.sent.at(-1).content.text, /No cookies\.txt/);
  assert.deepEqual(c.removed, []);
  const d = await harness({ readFile: () => Buffer.alloc(0) });
  await d.run(['x']);
  assert.match(d.sent.at(-1).content.text, /came back empty/);
  assert.deepEqual(d.removed, ['/tmp/song.mp3']);
});

test('replying to a message with .play uses its text as the search', async () => {
  let asked;
  const h = await harness({ search: async (q) => { asked = q; return { videos: [VIDEO] }; } });
  await h.run([], { chatID: 'c@g.us', quotedMessageText: 'Rema Calm Down' });
  assert.equal(asked, 'Rema Calm Down');
});

test('.play errors are one readable line too', async () => {
  const h = await harness({ search: async () => { throw new Error('YouTube search failed: couldn\'t reach YouTube right now; backup: yt-dlp isn\'t installed\n{"x":1}'); } });
  await h.run(['faded']);
  assert.equal(h.sent.at(-1).content.text, "🎵 Couldn't get that song: YouTube search failed: couldn't reach YouTube right now; backup: yt-dlp isn't installed");
});
