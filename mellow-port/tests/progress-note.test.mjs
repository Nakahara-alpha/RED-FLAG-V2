import test from 'node:test';
import assert from 'node:assert/strict';
import { startProgressNote, PROGRESS_TEXT } from '../rf/lib/progress-note.js';
import { randomOrder } from '../rf/lib/random-order.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function setup(state = {}, opts = {}) {
  const sent = [], edits = [];
  const note = startProgressNote(state, {
    waitMs: 20, holdMs: 20, ...opts,
    send: async (t) => { sent.push(t); return { key: { id: 'N' } }; },
    edit: async (key, c) => { if (opts.noEdit) throw new Error('x'); edits.push([key.id, c.text]); },
  });
  return { note, sent, edits };
}

test('quick jobs, and jobs that already posted something, get no note', async () => {
  const quick = setup(); quick.note.stop(); await wait(40);
  assert.deepEqual(quick.sent, []);
  assert.equal(await quick.note.finish({ text: 'a' }), false);
  const shown = setup({ updated: true }); await wait(40);
  assert.deepEqual(shown.sent, []);
});

test('a slow step gets one note, and an answer right after replaces it', async () => {
  const s = setup({ busy: 1, steps: 1 }); await wait(45);
  assert.deepEqual(s.sent, [PROGRESS_TEXT]);
  assert.equal(await s.note.finish({ text: 'done' }), true);
  assert.deepEqual(s.edits, [['N', 'done']]);
  const late = setup({ busy: 1, steps: 1 }, { mergeMs: -1 }); await wait(45);
  assert.equal(await late.note.finish({ text: 'done' }), false, 'a late answer is its own message, so it notifies');
  const broken = setup({ busy: 1, steps: 1 }, { noEdit: true }); await wait(45);
  assert.equal(await broken.note.finish({ text: 'done' }), false, 'the answer is never lost');
});

test('between steps it holds off, but not forever', async () => {
  const s = setup({ busy: 0, steps: 2 }, { maxHolds: 2, holdMs: 40 }); await wait(45);
  assert.deepEqual(s.sent, []);
  await wait(80);
  assert.deepEqual(s.sent, [PROGRESS_TEXT]);
});

test('random picks: nothing lost or repeated, best matches first, different each time', () => {
  const items = Array.from({ length: 120 }, (_, i) => i);
  const a = randomOrder(items, 80), b = randomOrder(items, 80);
  assert.deepEqual([...a].sort((x, y) => x - y), items);
  assert.ok(a.slice(0, 80).every((i) => i < 80));
  assert.notDeepEqual(a, b);
  assert.notDeepEqual(a.slice(0, 80), items.slice(0, 80));
  assert.deepEqual(randomOrder([]), []);
});
