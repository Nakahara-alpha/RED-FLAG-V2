import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const O = await import(new URL('../rf/services/offline-sync.js', import.meta.url));

/** A Baileys-like socket: ws emits CB:… frames; Baileys' own preview handler asks for ONE batch. */
function fakeSocket() {
  const ws = new EventEmitter();
  ws.isOpen = true;
  const sent = [];
  const sock = { ws, sendNode: async (n) => { sent.push(n); } };
  ws.on('CB:ib,,offline_preview', () => sent.push('baileys-single-batch-request'));
  return { sock, ws, sent };
}
function fakeTimers() {
  let t = 0, seq = 0;
  const jobs = new Map();
  return {
    now: () => t,
    timers: { setTimeout: (fn, ms) => { const id = ++seq; jobs.set(id, { fn, at: t + ms }); return id; }, clearTimeout: (id) => jobs.delete(id) },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = [...jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        jobs.delete(next[0]); t = next[1].at; await next[1].fn();
      }
      t = end;
    },
  };
}
const preview = (count) => ({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: String(count), message: String(count) } }] });
const offlineMsg = (i) => ({ tag: 'message', attrs: { id: `m${i}`, offline: '0' } });
const liveMsg = { tag: 'message', attrs: { id: 'live' } };
const done = (count) => ({ tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: String(count) } }] });
const batchRequests = (sent) => sent.filter((n) => n?.content?.[0]?.tag === 'offline_batch').length;

test('Baileys\' one-off "send me 100" is dropped; a pushed backlog just completes', async () => {
  const f = fakeSocket(), clock = fakeTimers(), logs = [];
  O.attachOfflineSync(f.sock, { log: (m) => logs.push(m), now: clock.now, timers: clock.timers });
  f.ws.emit('CB:ib,,offline_preview', preview(250));
  for (let i = 0; i < 250; i++) f.ws.emit('CB:message', offlineMsg(i));
  f.ws.emit('CB:ib,,offline', done(250));
  await clock.advance(60000);
  assert.deepEqual(f.sent, []);                                   // neither Baileys' single request nor ours
  assert.match(logs[0], /holding 250 missed item\(s\) for this device \(250 messages\); catching up/);
  assert.match(logs.at(-1), /caught up: 250 item\(s\) in 0s — live messages from now on/);
});

test('if WhatsApp waits for requests, it keeps asking for the next batch until caught up', async () => {
  const f = fakeSocket(), clock = fakeTimers(), logs = [];
  const st = O.attachOfflineSync(f.sock, { log: (m) => logs.push(m), now: clock.now, timers: clock.timers });
  f.ws.emit('CB:ib,,offline_preview', preview(230));
  await clock.advance(5000);                                     // nothing flowing → ask
  assert.equal(batchRequests(f.sent), 1);
  for (let i = 0; i < 100; i++) f.ws.emit('CB:message', offlineMsg(i));
  f.ws.emit('CB:message', liveMsg);                              // live stanzas don't count as backlog
  await clock.advance(3000);                                     // batch over, not caught up → ask again
  assert.equal(batchRequests(f.sent), 2);
  for (let i = 100; i < 200; i++) f.ws.emit('CB:receipt', { tag: 'receipt', attrs: { id: `r${i}`, offline: '1' } });
  await clock.advance(3000);
  assert.equal(batchRequests(f.sent), 3);
  for (let i = 200; i < 230; i++) f.ws.emit('CB:notification', { tag: 'notification', attrs: { id: `n${i}`, offline: '1' } });
  f.ws.emit('CB:ib,,offline', done(230));
  await clock.advance(120000);
  assert.equal(batchRequests(f.sent), 3);                        // stops once WhatsApp says done
  assert.equal(st.received, 230);
  assert.deepEqual(f.sent[0], { tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] });
  assert.match(logs.at(-1), /caught up: 230 item\(s\) in 11s \(asked for 3 more batches\)/);
});

test('a request that brings nothing is retried; a closed socket or a finished sync stops it; one attach per socket', async () => {
  const f = fakeSocket(), clock = fakeTimers();
  assert.ok(O.attachOfflineSync(f.sock, { log() {}, now: clock.now, timers: clock.timers }));
  assert.equal(O.attachOfflineSync(f.sock, { log() {} }), null);
  f.ws.emit('CB:ib,,offline_preview', preview(10));
  await clock.advance(5000);
  await clock.advance(15000);
  assert.equal(batchRequests(f.sent), 2);
  f.ws.isOpen = false;
  await clock.advance(60000);
  assert.equal(batchRequests(f.sent), 2);
  // a reconnect with nothing missed: just the "caught up" marker, no requests, no noise
  const g = fakeSocket(), logs = [];
  O.attachOfflineSync(g.sock, { log: (m) => logs.push(m), now: clock.now, timers: clock.timers });
  g.ws.emit('CB:ib,,offline', done(0));
  assert.deepEqual(g.sent, []);
  assert.deepEqual(logs, []);
});
