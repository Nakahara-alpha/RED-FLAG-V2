import test from 'node:test';
import assert from 'node:assert/strict';
import { createWakeGate, isConnectionError } from '../rf/services/wake-gate.js';

const S = 1000;
const sock = (isOpen = true) => ({ user: { id: 'x' }, ws: { isOpen } });

test('jobs run normally while the server stays up', () => {
  const g = createWakeGate(), s = sock();
  for (let t = 0; t <= 200; t += 20) assert.equal(g.ready(s, 1e6 + t * S), true);
});

test('after a pause, jobs wait for the fresh connection, not the dead old one', () => {
  const g = createWakeGate(), old = sock();
  assert.equal(g.ready(old, 1e6), true);
  const woke = 1e6 + 143 * 60 * S;
  assert.equal(g.ready(old, woke), false);             // looks open, is dead: this lost the daily post
  assert.equal(g.ready(old, woke + 20 * S), false);
  old.ws.isOpen = false;
  assert.equal(g.ready(old, woke + 40 * S), false);
  g.connected();
  assert.equal(g.ready(sock(), woke + 45 * S), true);
});

test('a short pause the connection survives does not block jobs forever', () => {
  const g = createWakeGate(), s = sock();
  g.ready(s, 1e6);
  const woke = 1e6 + 90 * S;
  assert.equal(g.ready(s, woke), false);
  for (let t = 20; t < 100; t += 20) assert.equal(g.ready(s, woke + t * S), false);
  assert.equal(g.ready(s, woke + 100 * S), true);
});

test('never while disconnected; recognises only connection errors', () => {
  const g = createWakeGate();
  assert.equal(g.ready(null, 1e6), false);
  assert.equal(g.ready(sock(false), 1e6), false);
  assert.ok(isConnectionError(new Error('Connection Closed')));
  assert.ok(!isConnectionError(new Error('not-authorized')));
  assert.ok(!isConnectionError(new Error('Timed Out'))); // may have been delivered: don't post twice
});
