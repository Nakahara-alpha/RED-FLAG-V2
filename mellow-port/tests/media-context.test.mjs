import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, helperStubs } from './support.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const noop = () => {};

test('every kind of media gets a short tag NEXUS can read; plain text gets none', async () => {
  const H = await loadModule('rf/lib/helpers.js', { stubs: { ...helperStubs, '@whiskeysockets/baileys': { downloadMediaMessage() {} } } });
  const L = (message) => H.mediaLabel(message);
  assert.equal(L({ stickerMessage: {} }), '‹sticker›');
  assert.equal(L({ stickerMessage: { isAnimated: true } }), '‹animated sticker›');
  assert.equal(L({ stickerMessage: { audioMessage: { seconds: 3 } } }), '‹sound sticker›');
  assert.equal(L({ audioStickerMessage: { message: {} } }), '‹sound sticker›');
  assert.equal(L({ imageMessage: { caption: 'look' } }), '‹photo›');
  assert.equal(L({ viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } }), '‹view-once photo›');
  assert.equal(L({ ephemeralMessage: { message: { videoMessage: { seconds: 75 } } } }), '‹video 1:15›');
  assert.equal(L({ videoMessage: { gifPlayback: true, seconds: 3 } }), '‹GIF›');
  assert.equal(L({ ptvMessage: { seconds: 9 } }), '‹video note 0:09›');
  assert.equal(L({ audioMessage: { ptt: true, seconds: 7 } }), '‹voice note 0:07›');
  assert.equal(L({ audioMessage: { seconds: 235 } }), '‹audio 3:55›');
  assert.equal(L({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'CSC 201 past questions.pdf', caption: 'here' } } } }), '‹document: CSC 201 past questions.pdf›');
  assert.equal(L({ locationMessage: { name: 'UNILAG Main Gate' } }), '‹location: UNILAG Main Gate›');
  assert.equal(L({ contactMessage: { displayName: 'Tobi' } }), '‹contact: Tobi›');
  assert.equal(L({ contactsArrayMessage: { contacts: [{}, {}, {}] } }), '‹3 contacts›');
  assert.equal(L({ pollCreationMessageV3: { name: 'Lunch?' } }), '‹poll: Lunch?›');
  assert.equal(L({ conversation: 'hi' }), null);
  assert.equal(L({ extendedTextMessage: { text: 'secret', viewOnce: true } }), null); // a view-once TEXT stays text
  assert.equal(L({ reactionMessage: { text: '😂' } }), null);
  assert.equal(L(null), null);
});

test('NEXUS\'s chat view: repeats from one sender collapse (×N), different people and text stay apart', async () => {
  const mod = await loadModule('rf/commands/nexus.js', {
    stubs: {
      '../services/nexus.js': { askNexus: noop, nexusReady: () => true },
      '../services/ai-client.js': Object.fromEntries(['AI_PROVIDERS', 'CLAUDE_MODELS', 'DEFAULT_CLAUDE_MODEL', 'aiStatus', 'claudeModelLabel', 'currentClaudeModel', 'currentProvider', 'lookupClaudeModel', 'providerLabel', 'providerNoKeyMessage', 'setAiProvider', 'setClaudeModel'].map((n) => [n, noop])),
      '../db/queries.js': { GLOBAL: 'g', clearNexusHistory: noop, listNexusMemory: () => [], deleteNexusMemory: noop, clearNexusMemory: noop, recentMsgs: () => [], delConfig: noop },
      '../lib/helpers.js': { reply: noop, PREFIX: () => '.', getText: noop, jidNum: (j) => String(j).split('@')[0], groupMeta: noop, ownerNumbers: () => [], senderPhoneJid: noop, isOwnerMsg: () => true, resolvePhoneJid: noop, unwrapMessage: (m) => m, downloadFromMsg: noop, downloadQuoted: noop, ownerJid: () => 'me', fmtDT: noop },
    },
  });
  const lines = mod.collapseMedia([
    { who: 'Tobi (2348000000002)', content: 'yo check this' },
    { who: 'Tobi (2348000000002)', content: '‹sticker›' },
    { who: 'Tobi (2348000000002)', content: '‹sticker›' },
    { who: 'Tobi (2348000000002)', content: '‹sticker›' },
    { who: 'Ada (2348000000003)', content: '‹sticker›' },
    { who: 'Owner (Red)', content: '‹sticker›' },
    { who: 'Owner (Red)', content: '‹sticker›' },
    { who: 'Ada (2348000000003)', content: '‹photo› me at the beach' },
    { who: 'Ada (2348000000003)', content: '‹photo› me at the beach' },     // captioned media never merges
    { who: 'Ada (2348000000003)', content: 'lol' },
    { who: 'Ada (2348000000003)', content: 'lol' },                          // nor does text
  ]);
  assert.deepEqual(plain(lines), [
    'Tobi (2348000000002): yo check this',
    'Tobi (2348000000002): ‹sticker› ×3',
    'Ada (2348000000003): ‹sticker›',
    'Owner (Red): ‹sticker› ×2',
    'Ada (2348000000003): ‹photo› me at the beach',
    'Ada (2348000000003): ‹photo› me at the beach',
    'Ada (2348000000003): lol',
    'Ada (2348000000003): lol',
  ]);
});
