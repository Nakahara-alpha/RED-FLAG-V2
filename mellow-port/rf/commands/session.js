// .session — session health, backups and a self-contained session ID.
//
//   .session          status (account, where the session came from, snapshots)
//   .session backup   snapshot the whole session folder now
//   .session id       make an RF~ session ID and send it to YOUR OWN chat only
//
// Owner-device only (fromMe): a session ID is a full login for the account.
import fs from 'fs';
import path from 'path';
import { reply, PREFIX, ownerJid, fmtDT } from '../lib/helpers.js';
import { sessionStatus, snapshot, exportFiles, encodeSessionId, rootDir } from '../lib/session-guard.js';

const KIND = { rf: 'RF~ (self-contained)', gist: 'gist id', creds: 'base64 creds', none: 'not set', unknown: 'unrecognised' };

function statusText(s, p) {
  const st = s.state || {};
  const when = (t) => (t ? fmtDT(t) : '—');
  return [
    `🔐 *Session*`,
    `Account: ${s.account ? `+${s.account}` : '—'} · ${s.ok ? '✅ healthy' : `⚠️ ${s.reason}`}`,
    `Came from: ${st.source || 'saved local session'}${st.importedAt ? ` (${when(st.importedAt)})` : ''}`,
    `Last connected: ${when(st.lastOpenAt)}`,
    `Snapshots: ${s.snapshots} (newest ${when(st.lastSnapshotAt)}) — restored automatically if the session breaks`,
    `SESSION_ID in config: ${KIND[s.sessionIdKind] || s.sessionIdKind} · Pairing fallback: ${s.pairing ? 'on' : 'off'}`,
    s.loggedOut ? `Retired (logged-out) sessions: ${s.loggedOut}` : null,
    '',
    `• *${p}session backup* — snapshot now`,
    `• *${p}session id* — get your own RF~ session ID (sent to your own chat)`,
  ].filter((l) => l !== null).join('\n');
}

export async function handleSession(sock, msg, args = [], _mellow = {}, deps = {}) {
  const p = PREFIX();
  const sub = String(args[0] || '').toLowerCase();
  const guard = { sessionStatus, snapshot, exportFiles, encodeSessionId, rootDir, writeFile: fs.writeFileSync, ...deps };

  if (!msg.key.fromMe) return reply(sock, msg, '🔐 Session controls only work from the bot owner\'s own WhatsApp.');

  if (sub === 'backup' || sub === 'snapshot') {
    const r = guard.snapshot();
    return reply(sock, msg, r.ok
      ? `🔐 Session snapshot saved (${r.files} files${r.skipped ? `, ${r.skipped} half-written skipped` : ''}). The newest 3 are kept.`
      : `🔐 Couldn't snapshot: ${r.reason}.`);
  }

  if (['id', 'export', 'string', 'get'].includes(sub)) {
    let id, creds;
    try { const out = guard.exportFiles(); creds = out.creds; id = guard.encodeSessionId(out.files); }
    catch (e) { return reply(sock, msg, `🔐 Couldn't build a session ID: ${e.message}.`); }
    const self = ownerJid(sock);
    try {
      const file = path.join(guard.rootDir(), 'session-backups', 'SESSION_ID.txt');
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      guard.writeFile(file, `${id}\n`, { mode: 0o600 });
    } catch { /* the DM is the main delivery */ }
    await sock.sendMessage(self, {
      text: `🔐 *Your RED FLAG session ID* (+${String(creds?.me?.id || '').split(':')[0]})\n\n` +
        `• It is a full login for this WhatsApp — never share it or post it in a group.\n` +
        `• Put it in config.env as SESSION_ID=… on a NEW server only if this one is gone. Two servers on one session break it.\n` +
        `• It works without any gist or generator site. Also saved on the server at session-backups/SESSION_ID.txt.\n\n` +
        `Next message is the ID — copy all of it:`,
    });
    await sock.sendMessage(self, { text: id });
    if (msg.key.remoteJid !== self) return reply(sock, msg, '🔐 Sent to your own chat (Message yourself). Not posted here.');
    return;
  }

  return reply(sock, msg, statusText(guard.sessionStatus(), p));
}

export const commands = [{ name: 'session', aliases: ['sessionid', 'sid'], execute: handleSession }];
