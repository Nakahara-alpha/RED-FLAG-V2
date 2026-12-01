import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { loadModule, fakeClock } from './support.mjs';

async function harness(options = {}) {
  const clock = fakeClock(), exits = [], logs = [];
  let probes = 0, buffering = false;
  const mod = await loadModule('rf/services/socket-health.js', { globals: {
    ...clock.globals, process: { env: { RF_DIAG: '1' }, exit: code => exits.push(code) },
    console: Object.fromEntries(['log', 'warn', 'error'].map(k => [k, line => logs.push(line)])),
  } });
  const sock = {
    ws: options.ws || { isOpen: true }, user: { id: '123:4@s.whatsapp.net' }, ev: new EventEmitter(),
    onWhatsApp() { probes++; return options.probe?.() ?? Promise.resolve([]); },
    end() { sock.ws.isOpen = false; sock.ev.emit('connection.update', { connection: 'close' }); },
  };
  sock.ev.isBuffering = () => buffering;
  const dispose = mod.startSocketHealth(sock);
  return { ...clock, ...mod, sock, dispose, exits, logs, probes: () => probes, buffer: v => buffering = v };
}

test('Baileys 7 isOpen and legacy readyState are recognized', async () => {
  const h = await harness();
  assert.equal(h.socketIsOpen({ ws: { isOpen: true } }), true);
  assert.equal(h.socketIsOpen({ ws: { readyState: 1 } }), true);
  assert.equal(h.socketIsOpen({ ws: { isOpen: false, readyState: 1 } }), false);
  assert.equal(h.socketIsOpen({}), false);
  h.dispose();
});

test('quiet healthy socket is probed but never restarted or counted as inbound', async () => {
  const h = await harness();
  const inbound = h.sock.__rfLastInbound;
  await h.advance(15 * 60000);
  assert.ok(h.probes() > 0);
  assert.equal(h.sock.__rfLastInbound, inbound);
  assert.deepEqual(h.exits, []);
  h.dispose();
  assert.equal(h.count(), 0);
});

test('two timed-out probes recover once; a single failure never restarts', async () => {
  const h = await harness({ probe: () => new Promise(() => {}) });
  await h.advance(155000);
  assert.equal(h.probes(), 1);
  assert.deepEqual(h.exits, []);
  await h.advance(50000);
  assert.deepEqual(h.exits, [1]);
  assert.equal(h.probes(), 2);
  await h.advance(600000);
  assert.deepEqual(h.exits, [1]);
});

test('inbound during a failing probe prevents recovery and resets failures', async () => {
  const h = await harness({ probe: () => new Promise(() => {}) });
  await h.advance(145000);
  h.sock.ev.emit('messages.upsert', { messages: [{}] });
  await h.advance(70000);
  assert.deepEqual(h.exits, []);
  assert.equal(h.probes(), 1);
  h.dispose();
});

test('close and replacement sockets cancel old probes/restart callbacks', async () => {
  const h = await harness({ probe: () => Promise.reject(new Error('fixture')) });
  await h.advance(180000);
  assert.ok(h.logs.some(l => l.includes('restarting through PM2')));
  const replacement = { ws: { isOpen: true }, user: {}, ev: new EventEmitter() };
  const stop = h.startSocketHealth(replacement);
  await h.advance(1000);
  assert.deepEqual(h.exits, []);
  stop();
  assert.equal(h.count(), 0);
});

test('closed sockets never trigger health recovery and log logout status', async () => {
  const h = await harness();
  h.sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  await h.advance(600000);
  assert.equal(h.probes(), 0);
  assert.ok(h.logs.some(l => l.includes('logged this device out')));
  assert.deepEqual(h.exits, []);
});

test('persistent event buffering triggers recovery even when queries succeed', async () => {
  const h = await harness();
  h.buffer(true);
  await h.advance(181000);
  assert.deepEqual(h.exits, [1]);
});

test('brief buffering resets without restarting a healthy socket', async () => {
  const h = await harness();
  h.buffer(true);
  await h.advance(90000);
  h.buffer(false);
  await h.advance(90000);
  h.buffer(true);
  await h.advance(90000);
  assert.deepEqual(h.exits, []);
  h.dispose();
});
