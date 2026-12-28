// Mellow ships commands with the same names as some of ours (.tiktok, .play,
// .take…), and whichever file loads last wins. Our plugins re-register
// themselves 5 s after loading, which left a gap after every restart where the
// stock version answered. This runs when the bot connects, before any message is
// handled, and gives every rf-*.js plugin its own name back.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function claimOwnCommands({ handler, dir = path.resolve('plugins'), load = (file) => import(pathToFileURL(file).href) } = {}) {
  if (!handler) ({ commandHandler: handler } = await import('../../lib/command.js'));
  const claimed = [];
  for (const file of fs.readdirSync(dir).filter((f) => /^rf-.*\.js$/.test(f)).sort()) {
    try {
      const { default: command } = await load(path.join(dir, file));
      const current = handler.commands.get(String(command?.name).toLowerCase());
      if (!current || String(current.file).startsWith('rf-')) continue; // not loaded, or already ours
      handler.registerCommand(command, file);
      claimed.push(command.name);
    } catch (e) { console.error(`[RF] could not claim ${file}:`, e?.message || e); }
  }
  if (claimed.length) console.log(`[RF] our versions active: ${claimed.join(', ')}`);
  return claimed;
}
