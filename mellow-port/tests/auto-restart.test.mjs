import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const R = await import(new URL('../rf/services/auto-restart.js', import.meta.url));
const G = await import(new URL('../rf/lib/session-guard.js', import.meta.url));

const MIN = 60000, H = 60 * MIN;
const BOOT = Date.UTC(2026, 11, 1, 3, 0);            // 04:00 WAT
const noon = (t) => 12;                                // daytime
const night = () => 2;
const quiet = () => { const l = console.log; console.log = () => {}; return () => { console.log = l; }; };
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rf-restart-'));

test('restarts every 12 h at a quiet moment; waits while people are using it, but not forever', () => {
  const at = (h, idleMin, env = {}) => R.restartReason({ now: BOOT + h * H, bootAt: BOOT, lastInboundAt: BOOT + h * H - idleMin * MIN, env, watHour: night });
  assert.equal(at(11.9, 60), null);
  assert.equal(at(12, 6), 'scheduled (every 12 h)');
  assert.equal(at(12.5, 1), null);                     // someone is talking to it right now
  assert.equal(at(14, 1), 'scheduled (every 12 h, overdue)');
  assert.equal(at(6, 30, { RF_AUTO_RESTART_HOURS: '6' }), 'scheduled (every 6 h)');
  assert.equal(at(48, 60, { RF_AUTO_RESTART_HOURS: '0', RF_DEAF_MINUTES: '0' }), null);
});

test('daytime silence (nothing incoming for 90 min) restarts it; nights, fresh boots and repeats are left alone', () => {
  const at = (now, lastIn, opts = {}) => R.restartReason({ now, bootAt: BOOT, lastInboundAt: lastIn, env: opts.env || {}, watHour: opts.watHour || noon, lastDeafAt: opts.lastDeafAt || 0 });
  const t = BOOT + 5 * H;
  assert.equal(at(t, t - 89 * MIN), null);
  assert.equal(at(t, t - 95 * MIN), 'no incoming messages for 95 min');
  assert.equal(at(t, t - 95 * MIN, { watHour: night }), null);            // 23:00–08:00: quiet is normal
  assert.equal(at(BOOT + 20 * MIN, BOOT - 2 * H), null);                  // just booted
  assert.equal(at(t, t - 95 * MIN, { lastDeafAt: t - 2 * H }), null);     // at most once every 3 h
  assert.equal(at(t, t - 95 * MIN, { env: { RF_DEAF_MINUTES: '0' } }), null);
});

test('an automatic restart saves state, exits for PM2, and the next boot skips the "connected" DM once', async () => {
  const restore = quiet();
  const root = tmpRoot();
  const exits = [];
  R._resetForTests();
  assert.equal(await R.restartNow('scheduled (every 12 h)', { root, exit: (c) => exits.push(c), delayMs: 0, now: 1000 }), true);
  assert.equal(await R.restartNow('again', { root, exit: (c) => exits.push(c), delayMs: 0 }), false); // one at a time
  await new Promise((r) => setTimeout(r, 10));
  restore();
  assert.deepEqual(exits, [1]);
  const st = G.sessionState(root);
  assert.deepEqual(st.lastAutoRestart, { at: 1000, reason: 'scheduled (every 12 h)' });
  assert.equal(st.autoRestarts, 1);
  assert.equal(R.consumeQuietBoot(root, 1000 + 30000), true);
  assert.equal(R.consumeQuietBoot(root, 1000 + 60000), false);            // only once
  G.updateState({ quietBoot: 1000 }, root);
  assert.equal(R.consumeQuietBoot(root, 1000 + 11 * MIN), false);         // a stale mark doesn't silence a normal start
});

test('a RELINK file in the bot folder makes it DM a link code once', async () => {
  const restore = quiet();
  const root = tmpRoot();
  const started = [];
  const sock = { id: 'old' };
  assert.equal(await R.checkRelinkRequest(sock, { root, start: async (o) => started.push(o), dm: async () => {}, delayMs: 0 }), false);
  fs.writeFileSync(path.join(root, 'RELINK'), '');
  assert.equal(await R.checkRelinkRequest(sock, { root, start: async (o) => started.push(o), dm: async () => {}, delayMs: 0 }), true);
  await new Promise((r) => setTimeout(r, 10));
  restore();
  assert.ok(!fs.existsSync(path.join(root, 'RELINK')));                   // not again on the next boot
  assert.equal(started.length, 1);
  assert.equal(started[0].sock, sock);
  assert.equal(started[0].manual, true);
});

test('time the server spent paused is not silence or uptime, but real silence after waking still counts', () => {
  const restore = quiet();
  try {
    R._resetForTests();
    const t0 = Date.now(), env = {};
    const why = (now) => R.restartReason({ now, ...R.restartClock(), env, watHour: noon });
    R.notePause(t0);
    assert.equal(R.notePause(t0 + MIN), 0);                       // a normal minute
    const woke = t0 + MIN + 207 * MIN;
    assert.equal(R.notePause(woke), 207 * MIN);
    assert.equal(why(woke), null);                                // used to restart right here
    for (let i = 1; i <= 95; i++) R.notePause(woke + i * MIN);
    assert.equal(why(woke + 95 * MIN), 'no incoming messages for 95 min');
    R.noteInbound(woke + 95 * MIN);
    R.notePause(woke + 14 * H);                                   // asleep overnight: not 12 h of uptime
    assert.equal(why(woke + 14 * H), null);
  } finally { R._resetForTests(); restore(); }
});
