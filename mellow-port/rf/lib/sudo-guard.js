// RED FLAG — the sudo wall.
// Mellow treats a sudo'd member as "owner" at the command gate
// (lib/handlers.js: `isOwner = fromMe || isSudoUser`), which let helpers run
// group-destructive moves (kick/promote/mute/rename/…) and bot-security
// commands (setsudo, vars, plugins, restart, block/unblock, …). Sudo is a
// trusted-helper role, NOT a co-owner: this set lists every command only the
// REAL owner (fromMe) may run.
//
// Two enforcement points consult it, so the wall holds whether the command is
// typed directly or asked of the AI:
//   1. the patched Mellow handler gate (lib/handlers.js)
//   2. NEXUS's run_command tool (rf/services/nexus.js)
export const SUDO_BLOCKED = new Set([
  // group-destructive / moderation
  'kick', 'remove', 'kickuser', 'removeuser', 'k',
  'promote', 'demote', 'mute', 'unmute', 'add', 'leave', 'invite',
  'gcname', 'gcdesc', 'addpp', 'rmpp', 'revoke', 'delete', 'warn', 'warnreset',
  // bot security / config / self
  'setsudo', 'addsudo', 'sudoadd', 'addsudouser', 'asudo',
  'delsudo', 'removesudo', 'unsudo', 'dsudo',
  'setvar', 'delvar', 'getvar', 'allvars',
  'plugin', 'delplugin', 'edit',
  'restart', 'update', 'block', 'unblock', 'enable', 'disable', 'autostatus',
  // session credentials
  'session', 'sessionid', 'sid',
  // scheduled tasks run commands on their own — owner only
  'task', 'tasks', 'cron',
  // disk cleanup
  'clean', 'cleanup', 'storage',
  // server health / crash history
  'health', 'crashes',
  // the owner's own phone calls
  'callblock', 'blockcall', 'blockcalls', 'anticall', 'nocall',
  // AI setup / status. Sudo helpers can still talk to NEXUS normally, but the
  // .ai shortcut and provider/model controls belong to the real owner.
  'ai', 'ask', 'gpt', 'aimodel', 'model', 'setmodel', 'aiprovider', 'provider',
]);

/** True when ANY of the given command names (typed name, canonical name) is owner-only for sudo'd members. */
export function sudoBlocked(...names) {
  for (const n of names) if (n && SUDO_BLOCKED.has(String(n).toLowerCase())) return true;
  return false;
}
