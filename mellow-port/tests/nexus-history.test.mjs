import test from 'node:test';
import assert from 'node:assert/strict';
import * as H from '../rf/lib/nexus-history.js';

const SNAP = `[Recent messages in this chat, oldest first — each line names its sender:\n${'Owner: old chatter\n'.repeat(200)}Owner: Nexus play versatile\n]\n\n`;

test('only the request is remembered, not the chat snapshot', () => {
  assert.equal(H.withoutChatSnapshot(`[Red (owner)] ${SNAP}mirage lyrics`), '[Red (owner)] mirage lyrics');
  assert.equal(H.withoutChatSnapshot(`[Note: a sticker]\n\n${SNAP}[reply to X:\n"""\nhey\n"""]\n\nwhat is this`), '[Note: a sticker]\n\n[reply to X:\n"""\nhey\n"""]\n\nwhat is this');
  assert.equal(H.withoutChatSnapshot('plain'), 'plain');
  assert.equal(H.withoutChatSnapshot('[Recent messages in this chat cut'), '[Recent messages in this chat cut');
});

test('requests saved before this fix, with no answer, are shown as finished', () => {
  const out = H.historyForModel([
    { role: 'user', content: `${SNAP}play versatile` },
    { role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' },
    { role: 'user', content: 'last one' },
  ]);
  assert.deepEqual(out.map((t) => t.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  assert.equal(out[0].content, 'play versatile');
  assert.match(out[1].content, /^\[Finished\. Nothing left/);
  assert.equal(out[3].content, 'yo');
});

test('the character limit keeps the newest turns', () => {
  const out = H.historyForModel([{ role: 'user', content: 'a'.repeat(50) }, { role: 'assistant', content: 'b'.repeat(50) }, { role: 'user', content: 'new' }], { charBudget: 60 });
  assert.deepEqual(out.slice(0, 2).map((t) => t.content.slice(0, 3)), ['bbb', 'new']);
});

test('the note names what was done and never reaches the chat', () => {
  const note = H.finishedNote(['sent 1 audio and posted "[x] Downloading…"']);
  assert.equal(note, '[Finished: sent 1 audio and posted " x Downloading…". Nothing left to do for that request.]');
  assert.equal(H.stripFinishedNote(note), '');
  assert.equal(H.stripFinishedNote(`${note}\nHere you go`), 'Here you go');
  assert.equal(H.stripFinishedNote('Finished it.'), 'Finished it.');
});

test('pasting what a command already posted is dropped; real comments stay', () => {
  const lyrics = `*Mirage* by Creepy Nuts\n\n${'line of the song goes here, yeah\n'.repeat(12)}the very last line of it all, tonight`;
  assert.equal(H.repeatsPosted(lyrics.replace(/\*/g, ''), [lyrics]), true);
  assert.equal(H.repeatsPosted(lyrics.slice(0, 200), [lyrics]), true);
  assert.equal(H.repeatsPosted(`${lyrics}\n\nThis one is about a married man slipping, and he knows it.`, [lyrics]), false);
  assert.equal(H.repeatsPosted('Mirage by Creepy Nuts, good pick.', [lyrics]), false);
  assert.equal(H.repeatsPosted(lyrics, []), false);
  assert.equal(H.repeatsPosted(lyrics, undefined), false);
});
