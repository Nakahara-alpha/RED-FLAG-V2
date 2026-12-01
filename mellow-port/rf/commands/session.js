// .session — session health, backups and a self-contained session ID.
//
//   .session          status (account, where the session came from, snapshots,
//                     whether your messages decrypt fine)
//   .session backup   snapshot the whole session folder now
//   .session id       make an RF~ session ID and send it to YOUR OWN chat only
//   .session repair   reset broken encryption sessions + re-check keys now
//   .session relink   move to a fresh link with a code (no new session ID)
//
// Owner-device only (fromMe): a session ID is a full login for the account.
import fs from 'fs';
import path from 'path';
import { reply, PREFIX, ownerJid, fmtDT } from '../lib/helpers.js';
import { sessionStatus, snapshot, exportFiles, encodeSessionId, rootDir } from '../lib/session-guard.js';

const KIND = { rf: 'RF~ (self-contained)', gist: 'gist id', creds: 'base64 creds', none: 'not set', unknown: 'unrecognised' };

const STEP = ['', 'keys repaired', 'restarted', 're-link code sent'];
function healthLines(h, when) {
  if (!h) return [];
  const out = [];
  const d = h.decrypt;
  if (d) {
    if (d.broken) out.push(`Reading your messages: ⚠️ ${d.fails} failed since ${when(d.since)} (${d.reason})${d.step ? ` · ${STEP[d.step]} ${when(d.stepAt)}` : ''}`);
    else if (d.step) out.push(`Reading your messages: 🔧 ${STEP[d.step]} ${when(d.stepAt)}, watching`);
    else out.push(`Reading your messages: ✅ fine${d.fixedAt ? ` (last fix: ${d.fixedBy}, ${when(d.fixedAt)})` : ''}`);
  }
  const st = h.store;
  if (st?.unsaved) out.push(`⚠️ ${st.unsaved} session key(s) not on disk yet (${st.lastError || 'write failed'}): free some space`);
  const r = h.restart;
  if (r) {
    const every = r.everyHours > 0 ? `every ${r.everyHours} h` : 'off';
    const up = `${Math.floor(r.uptimeMs / 3600000)}h${String(Math.floor((r.uptimeMs % 3600000) / 60000)).padStart(2, '0')}m`;
    out.push(`Auto-restart: ${every}${r.deafMinutes > 0 ? `, or after ${r.deafMinutes} min of silence` : ''} · up ${up}${r.last ? ` · last ${when(r.last.at)} (${r.last.reason})` : ''}`);
  }
  return out;
}
async function loadHealth() {
  try {
    const [d, a, r] = await Promise.all([import('../services/decrypt-watch.js'), import('../lib/auth-state.js'), import('../services/auto-restart.js')]);
    return { decrypt: d.decryptStatus(), store: a.liveAuthStore()?.stats?.() || null, restart: r.autoRestartStatus() };
  } catch { return null; }
}

function statusText(s, p, health) {
  const st = s.state || {};
  const when = (t) => (t ? fmtDT(t) : '—');
  return [
    `🔐 *Session*`,
    `Account: ${s.account ? `+${s.account}` : '—'} · ${s.ok ? '✅ healthy' : `⚠️ ${s.reason}`}`,
    `Came from: ${st.source || 'saved local session'}${st.importedAt ? ` (${when(st.importedAt)})` : ''}`,
    `Last connected: ${when(st.lastOpenAt)}${st.relinkedAt ? ` · re-linked ${when(st.relinkedAt)}` : ''}`,
    ...healthLines(health, when),
    `Snapshots: ${s.snapshots} (newest ${when(st.lastSnapshotAt)}) — restored automatically if the session breaks`,
    `SESSION_ID in config: ${KIND[s.sessionIdKind] || s.sessionIdKind} · Pairing fallback: ${s.pairing ? 'on' : 'off'}`,
    s.loggedOut ? `Retired (logged-out) sessions: ${s.loggedOut}` : null,
    '',
    `• *${p}session backup* — snapshot now`,
    `• *${p}session id* — get your own RF~ session ID (sent to your own chat)`,
    `• *${p}session repair* — reset broken encryption sessions and re-check keys`,
    `• *${p}session relink* — move me to a fresh link with a code (no new session ID)`,
    `• Can't reach me at all? Create a file named *RELINK* in the bot folder (panel → File Manager) and restart: I'll DM you a link code.`,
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

  if (sub === 'repair' || sub === 'fix') {
    try {
      const repair = deps.repair || (await import('../services/decrypt-watch.js')).repair;
      const r = await repair(undefined, 'manual');
      const done = Array.isArray(r?.done) ? r.done : [];
      return reply(sock, msg, `🔧 *Session check done:* ${done.join(', ') || 'nothing needed fixing'}.\n_If some of your messages still go unanswered, use *${p}session relink*._`);
    } catch (e) { return reply(sock, msg, `🔧 Couldn't run the repair: ${e.message}`); }
  }

  if (sub === 'relink' || sub === 'link') {
    try {
      const { startRelink, relinkRunning } = deps.relink || (await import('../lib/relink.js'));
      if (relinkRunning()) return reply(sock, msg, '🔗 A re-link is already waiting for its code. Check your own chat (Message yourself).');
      const self = ownerJid(sock);
      void Promise.resolve(startRelink({ sock, manual: true, dm: (text) => sock.sendMessage(self, { text }) })).catch((e) => {
        void sock.sendMessage(self, { text: `❌ Re-link failed: ${e.message}` }).catch(() => {});
      });
      return reply(sock, msg, `🔗 Sending a link code to your own chat (Message yourself). Enter it under *Linked devices → Link a device → Link with phone number instead*; I swap over by myself. Ignore it to stay on this link.`);
    } catch (e) { return reply(sock, msg, `🔗 Couldn't start the re-link: ${e.message}`); }
  }

  return reply(sock, msg, statusText(guard.sessionStatus(), p, await (deps.health || loadHealth)()));
}

export const commands = [{ name: 'session', aliases: ['sessionid', 'sid'], execute: handleSession }];
