import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule, helperStubs } from './support.mjs';

function message(id, text = '.ping', options = {}) {
  return { key: { id, fromMe: true, remoteJid: '123@s.whatsapp.net', ...options.key },
    messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text }, ...options };
}

async function harness(options = {}) {
  const executed = [], saved = [], sent = [];
  const sock = { user: { id: '123@s.whatsapp.net' }, sendMessage: async (...args) => sent.push(args) };
  const mod = await loadModule('lib/handlers.js', { stubs: {
    ...helperStubs,
    '@whiskeysockets/baileys': { downloadMediaMessage() {} },
    './command.js': { commandHandler: { getCommand: name => name === 'ping' ? { command: { name, execute: async (...args) => {
      executed.push(args[1].key.id);
      return options.execute?.(...args);
    } } } : null } },
    '../lib/sudo.js': { isSudo: () => false },
    '../rf/lib/sudo-guard.js': { sudoBlocked: () => false },
    '../config.js': { default: { prefix: ['.'] } },
    './index.js': { reactToMessage: options.react || (async () => {}), clearReact: options.clear || (async () => {}), groupCache: new Map() },
    './perm.js': { isEnabled: () => !!options.public },
    './store.js': { default: { saveMessage: async msg => { saved.push(msg); return options.save?.(msg); } } },
    '../plugins/antidelete.js': { handleMessageRevocation() {} },
    '../plugins/welcome.js': { handleWelcomeEvent() {} },
    '../plugins/goodbye.js': { handleGoodbyeEvent() {} },
    '../plugins/antilink.js': { handleLinkDetection() {} },
    '../plugins/autostatus.js': { handleStatusUpdates() {} },
    'is-emoji': { default: () => true },
    '../package.json': { default: { version: 'fixture' } },
  } });
  return { executed, saved, sent, run: (messages, type = 'notify') => mod.handleMessage(sock, { messages, type }) };
}

test('every message in a batch is dispatched, including nested disappearing commands', async () => {
  const h = await harness();
  const wrapped = message('wrapped', '', { message: { ephemeralMessage: { message: { viewOnceMessageV2: { message: { extendedTextMessage: { text: '.ping' } } } } } } });
  await h.run([null, {}, message('plain', 'hello'), wrapped, message('last')]);
  assert.deepEqual(h.executed, ['wrapped', 'last']);
  assert.equal(h.saved.find(m => m.key.id === 'wrapped'), wrapped);
});

test('failed and stalled reactions or media saves never block commands', async () => {
  for (const operation of [() => Promise.reject(new Error('fixture')), () => new Promise(() => {})]) {
    const h = await harness({ react: operation, clear: operation, save: operation });
    await h.run([message('first'), message('second')]);
    assert.deepEqual(h.executed, ['first', 'second']);
  }
});

test('one throwing plugin does not hide the next item', async () => {
  const h = await harness({ execute: (_sock, msg) => { if (msg.key.id === 'bad') throw new Error('fixture'); } });
  await h.run([message('bad'), message('good')]);
  assert.deepEqual(h.executed, ['bad', 'good']);
});

test('concurrent append and notify replay executes once', async () => {
  const h = await harness();
  const msg = message('duplicate');
  await Promise.all([h.run([msg], 'append'), h.run([msg])]);
  assert.deepEqual(h.executed, ['duplicate']);
});

test('recent wrapped self-chat append runs, old/history and non-owner commands stay gated', async () => {
  const h = await harness();
  await h.run([
    message('recent', '', { message: { ephemeralMessage: { message: { conversation: '.ping' } } } }),
    message('old', '.ping', { messageTimestamp: 1 }),
    message('future', '.ping', { messageTimestamp: Math.floor(Date.now() / 1000) + 3600 }),
  ], 'append');
  await h.run([message('stranger', '.ping', { key: { id: 'stranger', fromMe: false, remoteJid: '987@s.whatsapp.net' } })]);
  assert.deepEqual(h.executed, ['recent']);
});

test('ignored preflight does not claim a message before it can execute', async () => {
  const h = await harness();
  const msg = message('retry', '.ping', { key: { id: 'retry', fromMe: false, remoteJid: '987@s.whatsapp.net' } });
  await h.run([msg]);
  msg.key.fromMe = true;
  await h.run([msg]);
  assert.deepEqual(h.executed, ['retry']);
});

test('while WhatsApp still tags everything "offline", live messages from anyone (sent in the last few minutes) still run', async () => {
  const h = await harness({ public: true });
  const group = { remoteJid: '1203630000@g.us', participant: '181042015117471@lid', fromMe: false };
  await h.run([
    message('live-member', '.ping', { key: { id: 'live-member', ...group } }),
    message('old-member', '.ping', { key: { id: 'old-member', ...group }, messageTimestamp: Math.floor(Date.now() / 1000) - 3600 }),
  ], 'append');
  await h.run([message('live-owner', '.ping', { key: { id: 'live-owner', fromMe: true, remoteJid: '1203630000@g.us' } })], 'append');
  assert.deepEqual(h.executed, ['live-member', 'live-owner']);          // the backlog from an hour ago stays history
});


test('the command mark is cleared when done, unless the command left its own reaction', async () => {
  const log = [];
  const h = await harness({
    react: async (_s, m, e) => { log.push(`${e}:${m.key.id}`); }, clear: async (_s, m) => { log.push(`clear:${m.key.id}`); },
    execute: async (_s, m, _a, mellow) => { await mellow.commandReaction; if (m.key.id === 'waits') { log.push('own:waits'); mellow.keepReaction = true; } },
  });
  await h.run([message('normal'), message('waits')]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log.filter((l) => l.endsWith('normal')).length, 2);
  assert.ok(log.includes('clear:normal') && !log.includes('clear:waits'));
  assert.equal(log.filter((l) => l.endsWith(':waits')).at(-1), 'own:waits');
});
