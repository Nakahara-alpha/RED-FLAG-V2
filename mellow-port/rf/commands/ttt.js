// .ttt — tic-tac-toe: multiplayer, open lobbies, and you vs NEXUS.
//
//   .ttt @someone [4|5]        challenge someone (they reply "accept")
//   .ttt (reply to someone)    same, without the @
//   .ttt pvp                   in a DM: challenge the person you're chatting with
//   .ttt open [4|5]            anyone can "join"
//   .ttt ai [easy|medium|hard|impossible] [4|5] [second]   play NEXUS
//   during a game: just send the number of a square — no prefix
//   .ttt board · quit · rematch · stats [@someone] · top
//
// Boards: 3×3 (3 in a row), 4×4 and 5×5 (4 in a row). Moves, accept, join and
// rematch are plain messages picked up by a hook in rf/services/rfhooks.js.
import { reply, PREFIX, senderPhoneJid, resolvePhoneJid, jidNum, ownerJid, getText } from '../lib/helpers.js';
import { getDb } from '../db/queries.js';
import * as E from '../lib/ttt-engine.js';

const INVITE_TTL_MS = 2 * 60 * 1000;
const OPEN_TTL_MS = 3 * 60 * 1000;
const REMATCH_TTL_MS = 3 * 60 * 1000;
const turnTimeoutMs = () => (Number(process.env.TTT_TURN_MINUTES) || 3) * 60 * 1000;

const games = new Map();      // chatId → game (invite | open | playing)
const lastGames = new Map();  // chatId → { setup, at } for rematch
const seen = new Set();       // message ids already handled by the hook
let liveSock = null;
let sweeper = null;

// Swappable for tests.
const deps = {
  now: () => Date.now(),
  rng: Math.random,
  delay: (ms) => new Promise((r) => setTimeout(r, ms)),
  stats: null, // set lazily (sqlite)
};
export function __setDeps(over) { Object.assign(deps, over); }
export function __reset() { games.clear(); lastGames.clear(); seen.clear(); }
export const __games = games;

// ── NEXUS's voice (deadpan butler) ───────────────────────────────────────────
const LINES = {
  start: ['Very well. I\'ll try to make this last.', 'Tic-tac-toe. A bold choice of battlefield.', 'Proceed. I\'ve cleared my schedule.', 'As you wish. Do try to keep up.'],
  move: ['Your move.', 'Noted.', 'Mm.', 'As expected.', 'Take your time. I have all day — literally.', 'Interesting.'],
  block: ['Nice try.', 'I saw that.', 'Not today.', 'Subtle. Not subtle enough.'],
  win: ['Good game. Mostly for me.', 'That\'s a win for the house.', 'I\'d gloat, but it\'s beneath me. Mostly.', 'Checkmate. Wrong game, same result.'],
  draw: ['A draw. Honour satisfied on both sides.', 'Stalemate. Respectable.', 'A draw. You were adequate.'],
  lose: ['Well played. Don\'t let it go to your head.', 'You win. I\'ll be informing no one.', 'Congratulations. Genuinely. Mostly.'],
};
const pick = (arr) => arr[Math.floor(deps.rng() * arr.length) % arr.length];

// ── people ───────────────────────────────────────────────────────────────────
// Every id a person may show up under (phone number and LID). The phone number
// comes first when known, so stats stay on one id across chats.
async function keysFor(sock, jid) {
  const keys = new Set();
  if (!jid) return keys;
  if (String(jid).endsWith('@lid')) {
    try {
      const pn = await resolvePhoneJid(sock, jid);
      if (String(pn).endsWith('@s.whatsapp.net')) keys.add(jidNum(pn));
    } catch { /* unresolved LID */ }
  }
  keys.add(jidNum(jid));
  return keys;
}
/** Who sent this message: { jid (for @mentions), keys, name }. */
async function whoSent(sock, m) {
  const raw = m.key.fromMe ? ownerJid(sock) : (m.key.participant || m.key.remoteJid);
  const alts = [senderPhoneJid(m, sock), m.key.participantAlt, m.key.remoteJidAlt].filter(Boolean);
  const pnFirst = alts.filter((j) => String(j).endsWith('@s.whatsapp.net'));
  const keys = new Set(pnFirst.map(jidNum));
  for (const k of await keysFor(sock, raw)) keys.add(k);
  for (const j of alts) keys.add(jidNum(j));
  if (m.key.fromMe && sock?.user?.lid) keys.add(jidNum(sock.user.lid)); // the owner's own LID
  const name = m.pushName || (m.key.fromMe ? (process.env.OWNER_NAME || 'Owner') : `+${jidNum(raw)}`);
  return { jid: raw, keys, name };
}
const same = (p, keys) => Boolean(p?.keys) && [...keys].some((k) => p.keys.has(k));
const isGroupChat = (chatId) => String(chatId).endsWith('@g.us');
const label = (p, group) => (p.bot ? '🤖 *NEXUS*' : group && p.jid ? `@${jidNum(p.jid)}` : `*${p.name}*`);
const mentionsOf = (g) => g.players.filter((p) => p.jid && !p.bot).map((p) => p.jid);

// ── stats (sqlite, per chat) ─────────────────────────────────────────────────
function stats() {
  if (deps.stats) return deps.stats;
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS ttt_stats (
    chat_id TEXT NOT NULL, user TEXT NOT NULL, name TEXT,
    wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, draws INTEGER NOT NULL DEFAULT 0,
    ai_wins INTEGER NOT NULL DEFAULT 0, ai_losses INTEGER NOT NULL DEFAULT 0, ai_draws INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, user))`);
  const col = { win: 'wins', loss: 'losses', draw: 'draws' };
  deps.stats = {
    record(chatId, user, name, result, vsAi) {
      const c = (vsAi ? 'ai_' : '') + col[result];
      db.prepare(`INSERT INTO ttt_stats (chat_id, user, name, ${c}) VALUES (?, ?, ?, 1)
        ON CONFLICT(chat_id, user) DO UPDATE SET ${c} = ${c} + 1, name = excluded.name`).run(chatId, user, name);
    },
    forUser(user) {
      return db.prepare(`SELECT MAX(name) name, SUM(wins) wins, SUM(losses) losses, SUM(draws) draws,
        SUM(ai_wins) ai_wins, SUM(ai_losses) ai_losses, SUM(ai_draws) ai_draws FROM ttt_stats WHERE user = ?`).get(user);
    },
    top(chatId, limit = 10) {
      return db.prepare(`SELECT user, name, wins, losses, draws, ai_wins, ai_losses, ai_draws,
        (wins + ai_wins) * 3 + draws + ai_draws AS points FROM ttt_stats WHERE chat_id = ?
        ORDER BY points DESC, (wins + ai_wins) DESC LIMIT ?`).all(chatId, limit);
    },
  };
  return deps.stats;
}
function record(g, winnerIdx) {
  try {
    const vsAi = g.players.some((p) => p.bot);
    g.players.forEach((p, idx) => {
      if (p.bot) return;
      const result = winnerIdx == null ? 'draw' : winnerIdx === idx ? 'win' : 'loss';
      stats().record(g.chatId, [...p.keys][0], p.name, result, vsAi);
    });
  } catch (e) { console.error('[RF-TTT] stats not saved:', e.message); }
}

// ── messages ─────────────────────────────────────────────────────────────────
function headerLines(g) {
  const group = isGroupChat(g.chatId);
  const [a, b] = g.players;
  const mode = g.n > 3 ? ` · ${g.k} in a row` : '';
  const level = g.level ? ` · NEXUS: ${g.level}` : '';
  return [`🎮 *TIC-TAC-TOE* · ${g.n}×${g.n}${mode}${level}`, `${E.SYMBOL[a.mark]} ${label(a, group)}  vs  ${E.SYMBOL[b.mark]} ${label(b, group)}`];
}
function boardMessage(g, { note, footer } = {}) {
  const lines = [...headerLines(g)];
  if (note) lines.push('', note);
  lines.push('', E.renderBoard(g.cells, g.n));
  if (footer) lines.push('', footer);
  return lines.join('\n');
}
function turnFooter(g) {
  const p = g.players[g.turn];
  const range = `1-${g.n * g.n}`;
  if (g.players.some((x) => x.bot)) return `👉 Your move (${E.SYMBOL[p.mark]}) — send a number ${range}`;
  return `👉 ${label(p, isGroupChat(g.chatId))} (${E.SYMBOL[p.mark]}) — send a number ${range}`;
}
async function send(sock, g, text, quoted) {
  const content = { text, mentions: mentionsOf(g) };
  try { return await sock.sendMessage(g.chatId, content, quoted ? { quoted } : undefined); }
  catch (e) { console.error('[RF-TTT] send failed:', e.message); }
}
async function say(sock, chatId, text, quoted, mentions = []) {
  try { return await sock.sendMessage(chatId, { text, mentions }, quoted ? { quoted } : undefined); }
  catch (e) { console.error('[RF-TTT] send failed:', e.message); }
}

// ── game lifecycle ───────────────────────────────────────────────────────────
function makeGame(chatId, n, players, level = null) {
  return { chatId, n, k: E.winLength(n), cells: E.newBoard(n), players, turn: 0, status: 'playing', level, lastMoveAt: deps.now(), nudged: false };
}
const nexusPlayer = (mark) => ({ bot: true, name: 'NEXUS', mark, keys: new Set(), jid: null });

async function startGame(sock, g, quoted, intro) {
  games.set(g.chatId, g);
  let note = intro;
  // NEXUS opens if it plays X.
  if (g.players[g.turn].bot) note = [intro, await nexusTurn(g)].filter(Boolean).join('\n');
  await send(sock, g, boardMessage(g, { note, footer: turnFooter(g) }), quoted);
}

async function nexusTurn(g) {
  const bot = g.players[g.turn];
  if (g.cells.some(Boolean)) await deps.delay(600); // a beat, so it feels like a reply
  const m = E.aiMove(g.cells, g.n, bot.mark, g.level, deps.rng);
  g.cells[m.i] = bot.mark;
  g.turn = 1 - g.turn;
  g.lastMoveAt = deps.now();
  const quip = m.why === 'block' ? pick(LINES.block) : deps.rng() < 0.5 ? pick(LINES.move) : null;
  return `🤖 NEXUS took *${m.i + 1}*${quip ? ` — _${quip}_` : ''}`;
}

async function finish(sock, g, { winnerIdx = null, line = null, reason = 'line', note, quoted } = {}) {
  games.delete(g.chatId);
  g.status = 'over';
  const group = isGroupChat(g.chatId);
  const vsAi = g.players.some((p) => p.bot);
  record(g, winnerIdx);
  lastGames.set(g.chatId, { at: deps.now(), setup: { n: g.n, level: g.level, players: g.players.map((p) => ({ ...p })) } });
  const w = winnerIdx == null ? null : g.players[winnerIdx];
  const l = winnerIdx == null ? null : g.players[1 - winnerIdx];
  let result;
  if (!w) result = '🤝 *Draw.*';
  else if (reason === 'resign') result = `🏳️ ${label(l, group)} resigned — 🏆 ${label(w, group)} wins.`;
  else if (reason === 'timeout') result = `⏰ ${label(l, group)} ran out of time — 🏆 ${label(w, group)} wins.`;
  else result = `🏆 ${label(w, group)} wins!${line ? ` (${line.map((i) => i + 1).join(' · ')})` : ''}`;
  const quip = vsAi ? `🤖 _${pick(!w ? LINES.draw : w.bot ? LINES.win : LINES.lose)}_` : null;
  const footer = [result, quip, `Type *rematch* within 3 min to play again.`].filter(Boolean).join('\n');
  await send(sock, g, boardMessage(g, { note, footer }), quoted);
}

/** Apply a human move. Returns true if the message was a move attempt we handled. */
async function humanMove(sock, g, who, cell, quoted) {
  const idx = g.players.findIndex((p) => !p.bot && same(p, who.keys));
  if (idx < 0) return false; // spectators' numbers are just chat
  const group = isGroupChat(g.chatId);
  if (idx !== g.turn) {
    await say(sock, g.chatId, `⏳ Not your turn — waiting for ${label(g.players[g.turn], group)}.`, quoted, mentionsOf(g));
    return true;
  }
  const size = g.n * g.n;
  if (!(cell >= 1 && cell <= size)) { await say(sock, g.chatId, `Pick a square from 1 to ${size}.`, quoted); return true; }
  if (g.cells[cell - 1]) { await say(sock, g.chatId, `Square ${cell} is taken — pick another.`, quoted); return true; }

  const me = g.players[idx];
  g.cells[cell - 1] = me.mark;
  g.turn = 1 - g.turn;
  g.lastMoveAt = deps.now();
  g.nudged = false;
  let o = E.winnerOf(g.cells, g.n, g.k);
  if (o) return finish(sock, g, { winnerIdx: idx, line: o.line, quoted }).then(() => true);
  if (E.isFull(g.cells)) return finish(sock, g, { quoted }).then(() => true);

  let note = null;
  if (g.players[g.turn].bot) {
    note = await nexusTurn(g);
    o = E.winnerOf(g.cells, g.n, g.k);
    if (o) return finish(sock, g, { winnerIdx: 1 - idx, line: o.line, note, quoted }).then(() => true);
    if (E.isFull(g.cells)) return finish(sock, g, { note, quoted }).then(() => true);
  }
  await send(sock, g, boardMessage(g, { note, footer: turnFooter(g) }), quoted);
  return true;
}

async function rematch(sock, chatId, who, quoted) {
  const last = lastGames.get(chatId);
  if (!last || deps.now() - last.at > REMATCH_TTL_MS) return false;
  if (!last.setup.players.some((p) => !p.bot && same(p, who.keys))) return false;
  if (games.has(chatId)) return false;
  lastGames.delete(chatId);
  // Swap marks so whoever went second now goes first (X always starts).
  const players = last.setup.players.map((p) => ({ ...p, mark: E.other(p.mark) })).sort((a, b) => (a.mark === 'X' ? -1 : 1));
  const g = makeGame(chatId, last.setup.n, players, last.setup.level);
  await startGame(sock, g, quoted, players.some((p) => p.bot) ? `🤖 _${pick(LINES.start)}_` : '🔁 Rematch — sides swapped.');
  return true;
}

function coinFlip(a, b) {
  return deps.rng() < 0.5 ? [{ ...a, mark: 'X' }, { ...b, mark: 'O' }] : [{ ...b, mark: 'X' }, { ...a, mark: 'O' }];
}

// ── timeouts ─────────────────────────────────────────────────────────────────
export async function sweep(sock = liveSock) {
  if (!sock) return;
  const now = deps.now();
  for (const g of [...games.values()]) {
    const group = isGroupChat(g.chatId);
    if (g.status === 'invite' && now > g.expiresAt) {
      games.delete(g.chatId);
      await say(sock, g.chatId, `⌛ ${label(g.from, group)}'s challenge expired — nobody accepted.`, null, g.from.jid ? [g.from.jid] : []);
    } else if (g.status === 'open' && now > g.expiresAt) {
      games.delete(g.chatId);
      await say(sock, g.chatId, '⌛ Nobody joined the open game. Start another with *.ttt open*.');
    } else if (g.status === 'playing') {
      const cur = g.players[g.turn];
      if (cur.bot) continue;
      const idle = now - g.lastMoveAt;
      if (idle > turnTimeoutMs()) {
        await finish(sock, g, { winnerIdx: 1 - g.turn, reason: 'timeout' });
      } else if (!g.nudged && idle > turnTimeoutMs() - 60 * 1000) {
        g.nudged = true;
        await say(sock, g.chatId, `⏰ ${label(cur, group)}, 1 minute left to move.`, null, cur.jid ? [cur.jid] : []);
      }
    }
  }
  for (const [chatId, last] of lastGames) if (now - last.at > REMATCH_TTL_MS) lastGames.delete(chatId);
}
function ensureSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => { void sweep().catch((e) => console.error('[RF-TTT] sweep failed:', e.message)); }, 20 * 1000);
  sweeper.unref?.();
}

// ── plain-message hook (moves, accept, join, rematch) ────────────────────────
const recent = (m) => {
  const raw = Number(m?.messageTimestamp?.low ?? m?.messageTimestamp ?? 0);
  const ms = raw > 1e12 ? raw : raw * 1000;
  return !raw || Math.abs(deps.now() - ms) < 2 * 60 * 1000;
};

/** Called for every incoming message. Returns true when it was game input. */
export async function handleTttMessage(sock, m, type = 'notify') {
  const chatId = m?.key?.remoteJid;
  if (!chatId || chatId === 'status@broadcast' || !m.message || !m.key.id) return false;
  if (!games.has(chatId) && !lastGames.has(chatId)) return false;
  const text = String(getText(m.message) || '').trim().toLowerCase();
  if (!text || text.length > 16) return false;
  if (type !== 'notify' && !recent(m)) return false;
  const dedupe = `${chatId}:${m.key.id}`;
  if (seen.has(dedupe)) return false;
  liveSock = sock;
  ensureSweeper();

  const g = games.get(chatId);
  const isMove = g?.status === 'playing' && /^\d{1,2}$/.test(text);
  const isAccept = g?.status === 'invite' && /^(accept|accepted|yes|y|ok|okay|sure|bet|let'?s go)$/.test(text);
  const isDecline = g?.status === 'invite' && /^(decline|no|nah|n|pass)$/.test(text);
  const isJoin = g?.status === 'open' && /^(join|me|i'?m in|in)$/.test(text);
  const isRematch = !g && /^(rematch|again|run it back)$/.test(text);
  if (!isMove && !isAccept && !isDecline && !isJoin && !isRematch) return false;
  seen.add(dedupe);
  if (seen.size > 500) seen.delete(seen.values().next().value);

  const who = await whoSent(sock, m);
  if (isMove) return humanMove(sock, g, who, Number(text), m);
  if (isAccept || isDecline) return answerInvite(sock, g, who, isAccept, m);
  if (isJoin) return joinOpen(sock, g, who, m);
  return rematch(sock, chatId, who, m);
}

async function answerInvite(sock, g, who, accepted, quoted) {
  if (!same({ keys: g.toKeys }, who.keys)) return false;
  const group = isGroupChat(g.chatId);
  if (!accepted) {
    games.delete(g.chatId);
    await say(sock, g.chatId, `🙅 ${label({ ...who }, group)} declined.`, quoted, [who.jid].filter(Boolean));
    return true;
  }
  const players = coinFlip(g.from, { ...who });
  await startGame(sock, makeGame(g.chatId, g.n, players), quoted, `🪙 Coin toss: ${label(players[0], group)} goes first.`);
  return true;
}
async function joinOpen(sock, g, who, quoted) {
  if (same(g.from, who.keys)) return false;
  const group = isGroupChat(g.chatId);
  const players = coinFlip(g.from, { ...who });
  await startGame(sock, makeGame(g.chatId, g.n, players), quoted, `🙋 ${label(who, group)} joined. 🪙 ${label(players[0], group)} goes first.`);
  return true;
}

// ── the command ──────────────────────────────────────────────────────────────
function parseSize(a) {
  if (a.some((t) => /^(5|5x5|huge)$/.test(t))) return 5;
  if (a.some((t) => /^(4|4x4|big)$/.test(t))) return 4;
  return 3;
}
const LEVEL_ALIASES = { easy: 'easy', ez: 'easy', baby: 'easy', medium: 'medium', mid: 'medium', normal: 'medium', hard: 'hard', impossible: 'impossible', insane: 'impossible', god: 'impossible', max: 'impossible' };

function helpText(p) {
  return [
    '🎮 *TIC-TAC-TOE*',
    '',
    '*Play*',
    `┣ \`${p}ttt @someone\` — challenge someone (they reply *accept*)`,
    `┣ \`${p}ttt open\` — anyone can *join*`,
    `┣ \`${p}ttt ai hard\` — you vs NEXUS (easy · medium · hard · impossible)`,
    `┗ \`${p}ttt pvp\` — in a DM: challenge the person you're chatting with`,
    '',
    '*Options*',
    `┣ add *4* or *5* for a 4×4 / 5×5 board (4 in a row)`,
    `┗ add *second* to let NEXUS start`,
    '',
    '*During a game*',
    `┣ just send the square's number — no ${p} needed`,
    `┣ \`${p}ttt board\` · \`${p}ttt quit\``,
    `┗ *rematch* after it ends (sides swap)`,
    '',
    `📊 \`${p}ttt stats\` · \`${p}ttt top\``,
  ].join('\n');
}

export async function handleTtt(sock, msg, args = [], mellow = {}) {
  liveSock = sock;
  ensureSweeper();
  const p = PREFIX();
  const chatId = mellow.chatID || msg.key.remoteJid;
  const group = isGroupChat(chatId);
  const a = args.map((x) => String(x).toLowerCase());
  const sub = a[0] || '';
  const g = games.get(chatId);
  const who = await whoSent(sock, msg);

  if (/^\d{1,2}$/.test(sub)) {
    if (g?.status !== 'playing') return reply(sock, msg, `No game running here. Start one: *${p}ttt ai* or *${p}ttt @someone*.`);
    if (!(await humanMove(sock, g, who, Number(sub), msg))) return reply(sock, msg, '👀 You\'re not in this game.');
    return;
  }
  if (sub === 'help' || sub === '?' || (!sub && !g)) return reply(sock, msg, helpText(p));
  if (!sub || sub === 'board' || sub === 'show') {
    if (g.status !== 'playing') return reply(sock, msg, g.status === 'invite' ? `⏳ Waiting for ${label({ jid: g.toJid, name: g.toName }, group)} to *accept*.` : '⏳ Waiting for someone to *join*.');
    return send(sock, g, boardMessage(g, { footer: turnFooter(g) }), msg);
  }
  if (/^(accept|yes|decline|no)$/.test(sub)) {
    if (g?.status !== 'invite' || !(await answerInvite(sock, g, who, /^(accept|yes)$/.test(sub), msg))) return reply(sock, msg, 'No challenge waiting for you here.');
    return;
  }
  if (sub === 'join') {
    if (g?.status !== 'open' || !(await joinOpen(sock, g, who, msg))) return reply(sock, msg, 'No open game to join here.');
    return;
  }
  if (/^(quit|resign|forfeit|leave|end|stop|cancel)$/.test(sub)) {
    if (!g) return reply(sock, msg, 'No game running here.');
    const idx = g.status === 'playing' ? g.players.findIndex((x) => !x.bot && same(x, who.keys)) : -1;
    if (idx >= 0) return finish(sock, g, { winnerIdx: 1 - idx, reason: 'resign', quoted: msg });
    if ((g.status !== 'playing' && same(g.from, who.keys)) || msg.key.fromMe) {
      games.delete(chatId);
      return reply(sock, msg, '🛑 Game cancelled.');
    }
    return reply(sock, msg, '👀 Only the players (or the owner) can end this game.');
  }
  if (/^(rematch|again)$/.test(sub)) {
    if (!(await rematch(sock, chatId, who, msg))) return reply(sock, msg, 'Nothing to rematch — the last game here ended more than 3 minutes ago.');
    return;
  }
  if (/^(stats|me|record)$/.test(sub)) {
    const target = mellow.ctxInfo?.mentionedJid?.[0] || mellow.ctxInfo?.participant;
    const keys = target ? await keysFor(sock, target) : who.keys;
    const row = stats().forUser([...keys][0]) || {};
    const n = (v) => Number(v) || 0;
    const pvp = n(row.wins) + n(row.losses) + n(row.draws);
    const rate = pvp ? ` (${Math.round((n(row.wins) / pvp) * 100)}% wins)` : '';
    return reply(sock, msg, [
      `📊 *Tic-tac-toe* — ${row.name || (target ? `+${jidNum(target)}` : who.name)}`,
      `┣ vs players: ${n(row.wins)}W · ${n(row.losses)}L · ${n(row.draws)}D${rate}`,
      `┗ vs NEXUS: ${n(row.ai_wins)}W · ${n(row.ai_losses)}L · ${n(row.ai_draws)}D`,
    ].join('\n'));
  }
  if (/^(top|leaderboard|lb|rank|ranks)$/.test(sub)) {
    const rows = stats().top(chatId, 10);
    if (!rows.length) return reply(sock, msg, '📊 No games played in this chat yet.');
    const medal = ['🥇', '🥈', '🥉'];
    return reply(sock, msg, [`🏆 *Tic-tac-toe leaderboard*`, '', ...rows.map((r, i) =>
      `${medal[i] || `${i + 1}.`} *${r.name || `+${r.user}`}* — ${r.points} pts · ${r.wins + r.ai_wins}W ${r.losses + r.ai_losses}L ${r.draws + r.ai_draws}D`),
    '', '_3 pts a win, 1 a draw (players and NEXUS)_'].join('\n'));
  }

  // Starting something new.
  if (g) return reply(sock, msg, `🎮 A game is already running here — finish it or *${p}ttt quit*.`);
  const n = parseSize(a);

  if (/^(ai|nexus|bot|cpu|computer|solo)$/.test(sub)) {
    const level = a.map((t) => LEVEL_ALIASES[t]).find(Boolean) || 'hard';
    const nexusFirst = a.some((t) => /^(second|2nd|nexusfirst|botfirst)$/.test(t));
    const human = { ...who, mark: nexusFirst ? 'O' : 'X' };
    const players = nexusFirst ? [nexusPlayer('X'), human] : [human, nexusPlayer('O')];
    return startGame(sock, makeGame(chatId, n, players, level), msg, `🤖 _${pick(LINES.start)}_`);
  }
  if (/^(open|lobby|anyone|any)$/.test(sub)) {
    games.set(chatId, { status: 'open', chatId, n, from: who, expiresAt: deps.now() + OPEN_TTL_MS });
    return say(sock, chatId, `🎮 ${label(who, group)} wants a ${n}×${n} game of tic-tac-toe.\nType *join* to play (3 min).`, msg, [who.jid].filter(Boolean));
  }

  let target = mellow.ctxInfo?.mentionedJid?.[0] || mellow.ctxInfo?.participant || null;
  if (!target && /^(pvp|vs|1v1|duel|challenge)$/.test(sub) && !group) target = chatId; // DM partner
  if (!target) return reply(sock, msg, helpText(p));
  const toKeys = await keysFor(sock, target);
  if ([...toKeys].some((k) => who.keys.has(k)) || target === ownerJid(sock) && msg.key.fromMe) {
    return reply(sock, msg, `You can't challenge yourself — try *${p}ttt ai*.`);
  }
  const toName = `+${jidNum(target)}`;
  games.set(chatId, { status: 'invite', chatId, n, from: who, toJid: target, toKeys, toName, expiresAt: deps.now() + INVITE_TTL_MS });
  const toLabel = group ? `@${jidNum(target)}` : '*you*';
  return say(sock, chatId, `⚔️ ${label(who, group)} challenges ${toLabel} to ${n}×${n} tic-tac-toe!\nReply *accept* or *decline* (2 min).`, msg, [who.jid, target].filter(Boolean));
}

export const commands = [{ name: 'ttt', aliases: ['tictactoe', 'xo', 'tic', 'tictac'], execute: handleTtt }];
