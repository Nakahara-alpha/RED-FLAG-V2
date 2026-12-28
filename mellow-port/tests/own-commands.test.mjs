import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimOwnCommands } from '../rf/lib/own-commands.js';

test('our plugins take their names back from stock ones, and nothing else is touched', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-own-'));
  const files = { 'rf-tiktok.js': 'tiktok', 'tiktok.js': 'tiktok', 'rf-play.js': 'play', 'rf-off.js': 'off', 'rf-broken.js': null, 'ping.js': 'ping' };
  for (const f of Object.keys(files)) fs.writeFileSync(path.join(dir, f), '');
  const commands = new Map([['tiktok', { file: 'tiktok.js' }], ['play', { file: 'rf-play.js' }], ['ping', { file: 'ping.js' }]]);
  const handler = { commands, registerCommand(command, file) { commands.set(command.name, { command, file }); } };
  const load = async (file) => {
    const name = files[path.basename(file)];
    if (!name) throw new Error('broken');
    return { default: { name } };
  };
  try {
    assert.deepEqual(await claimOwnCommands({ handler, dir, load }), ['tiktok']);
    assert.deepEqual([...commands].map(([n, c]) => [n, c.file]), [['tiktok', 'rf-tiktok.js'], ['play', 'rf-play.js'], ['ping', 'ping.js']]);
    assert.deepEqual(await claimOwnCommands({ handler, dir, load }), [], 'a reconnect changes nothing');
  } finally { fs.rmSync(dir, { recursive: true }); }
});
