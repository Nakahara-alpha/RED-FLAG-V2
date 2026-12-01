import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './support.mjs';

const E = await loadModule('rf/lib/ttt-engine.js');
const GROUP = 'fixture@g.us';
const A = '2348000000001@s.whatsapp.net';
const B = '2348000000002@s.whatsapp.net';
const C = '2348000000003@s.whatsapp.net';
const OWNER = '2340000000000@s.whatsapp.net';

async function harness({ rng = () => 0.1 } = {}) {
  let now = 1_000_000;
  const recorded = [];
  const mod = await loadModule('rf/commands/ttt.js', {
    stubs: {
      '../lib/helpers.js': {
        PREFIX: () => '.',
        async reply(sock, msg, c) { return sock.sendMessage(msg.key.remoteJid, typeof c === 'string' ? { text: c } : c); },
        senderPhoneJid: (m) => (m.key.fromMe ? OWNER : m.key.participant || m.key.remoteJid),
        resolvePhoneJid: async (_s, j) => j,
        jidNum: (j) => String(j || '').split('@')[0].split(':')[0],
        ownerJid: () => OWNER,
        getText: (m) => m?.conversation || m?.extendedTextMessage?.text || '',
      },
      '../db/queries.js': { getDb() { throw new Error('tests use the fake stats'); } },
      '../lib/ttt-engine.js': E,
    },
    globals: { setInterval: () => ({ unref() {} }), process: { env: {} } },
  });
  mod.__reset();
  mod.__setDeps({
    now: () => now, rng, delay: async () => {},
    stats: {
      record: (chat, user, name, result, vsAi) => recorded.push([user, result, vsAi]),
      forUser: () => ({ name: 'Ada', wins: 3, losses: 1, draws: 0, ai_wins: 0, ai_losses: 2, ai_draws: 1 }),
      top: () => [{ user: '2348000000001', name: 'Ada', wins: 3, losses: 1, draws: 0, ai_wins: 0, ai_losses: 2, ai_draws: 1, points: 10 }],
    },
  });
  const sent = [];
  const sock = { user: { id: '2340000000000:9@s.whatsapp.net' }, sendMessage: async (jid, content, opts) => { sent.push({ jid, ...content, quoted: !!opts?.quoted }); } };
  let n = 0;
  const msgFrom = (from, text, { chat = GROUP, fromMe = false, pushName } = {}) => ({
    key: { id: `m${++n}`, remoteJid: chat, participant: chat.endsWith('@g.us') ? from : undefined, fromMe },
    message: { conversation: text }, pushName: pushName || from.slice(10, 13), messageTimestamp: Math.floor(now / 1000),
  });
  const cmd = (from, args, opts = {}, mellow = {}) => mod.handleTtt(sock, msgFrom(from, `.ttt ${args.join(' ')}`, opts), args, { chatID: opts.chat || GROUP, ...mellow });
  const say = (from, text, opts = {}, type = 'notify') => mod.handleTttMessage(sock, msgFrom(from, text, opts), type);
  const last = () => sent.at(-1);
  return { mod, sock, sent, last, cmd, say, recorded, advance: (ms) => { now += ms; }, game: (chat = GROUP) => mod.__games.get(chat) };
}

test('engine: lines, wins and rendering for 3×3, 4×4 and 5×5', () => {
  assert.equal(E.linesFor(3).length, 8);
  assert.equal(E.linesFor(4).length, 10);  // 4 in a row on 4×4
  assert.equal(E.linesFor(5).length, 28);  // 4 in a row on 5×5
  const b = E.newBoard(3); b[0] = b[4] = b[8] = 'X';
  assert.equal(E.winnerOf(b, 3).mark, 'X');
  assert.equal(E.renderBoard(b, 3), '❌ 2️⃣ 3️⃣\n4️⃣ ❌ 6️⃣\n7️⃣ 8️⃣ ❌');
  const big = E.renderBoard(E.newBoard(4), 4);
  assert.match(big, /^```\n  1 │  2 │  3 │  4 \n────┼/);
  assert.match(big, / 16 \n```$/);
});

test('engine: "impossible" never loses a 3×3 game against any opponent line', () => {
  let losses = 0, games = 0;
  const play = (cells, toMove, ai) => {
    const o = E.outcome(cells, 3);
    if (o) { games++; if (o !== 'draw' && o !== ai) losses++; return; }
    if (toMove === ai) { const m = E.aiMove(cells, 3, ai, 'impossible', () => 0.99); cells[m.i] = ai; play(cells, E.other(ai), ai); cells[m.i] = null; return; }
    for (const i of E.emptyCells(cells)) { cells[i] = toMove; play(cells, E.other(toMove), ai); cells[i] = null; }
  };
  play(E.newBoard(3), 'X', 'O');
  play(E.newBoard(3), 'X', 'X');
  assert.ok(games > 500);
  assert.equal(losses, 0);
});

test('engine: every level takes a win and (except easy) blocks; big boards block threats', () => {
  const b = E.newBoard(3); b[0] = b[1] = 'O'; b[3] = b[4] = 'X';
  for (const level of ['medium', 'hard', 'impossible']) assert.deepEqual(JSON.parse(JSON.stringify(E.aiMove(b.slice(), 3, 'O', level, () => 0.9))), { i: 2, why: 'win' });
  const t = E.newBoard(3); t[0] = t[1] = 'X'; t[4] = 'O';
  assert.equal(E.aiMove(t, 3, 'O', 'hard', () => 0.9).i, 2);
  for (const n of [4, 5]) {
    const g = E.newBoard(n); g[0] = g[1] = g[2] = 'X'; g[n + 1] = 'O';
    assert.equal(E.aiMove(g, n, 'O', 'impossible').i, 3);
  }
});

test('you vs NEXUS: plain-number moves, NEXUS answers in the same message, result + stats', async () => {
  const h = await harness({ rng: () => 0.99 });
  await h.cmd(OWNER, ['ai', 'impossible'], { fromMe: true });
  assert.match(h.last().text, /🎮 \*TIC-TAC-TOE\* · 3×3 · NEXUS: impossible\n❌ @2340000000000  vs  ⭕ 🤖 \*NEXUS\*/); // players are @mentioned in groups
  assert.match(h.last().text, /👉 Your move \(❌\) — send a number 1-9/);
  assert.equal(await h.say(OWNER, '1', { fromMe: true }), true);
  assert.match(h.last().text, /🤖 NEXUS took \*5\*/);       // perfect reply to a corner
  assert.equal(h.game().cells[4], 'O');
  // Play it out: NEXUS on impossible never loses.
  for (let guard = 0; h.game() && guard < 5; guard++) {
    const free = E.emptyCells(h.game().cells)[0];
    await h.say(OWNER, String(free + 1), { fromMe: true });
  }
  assert.equal(h.game(), undefined);
  assert.match(h.last().text, /(🏆 🤖 \*NEXUS\* wins!|🤝 \*Draw\.\*)[\s\S]*🤖 _.+_\nType \*rematch\*/);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0][2], true); // counted as a vs-NEXUS game
});

test('NEXUS can open ("second"), and bigger boards work', async () => {
  const h = await harness();
  await h.cmd(OWNER, ['nexus', 'easy', '4', 'second'], { fromMe: true });
  const g = h.game();
  assert.equal(g.n, 4);
  assert.equal(g.k, 4);
  assert.equal(g.cells.filter(Boolean).length, 1);
  assert.match(h.last().text, /4×4 · 4 in a row · NEXUS: easy[\s\S]*🤖 NEXUS took[\s\S]*```[\s\S]*Your move \(⭕\) — send a number 1-16/);
});

test('challenge → accept → coin toss → turns, wrong turn, taken square, win line, rematch swaps', async () => {
  const h = await harness({ rng: () => 0.1 }); // coin: challenger goes first
  await h.cmd(A, [`@${B.split('@')[0]}`], {}, { ctxInfo: { mentionedJid: [B] } });
  assert.match(h.last().text, /⚔️ @2348000000001 challenges @2348000000002 to 3×3 tic-tac-toe!\nReply \*accept\*/);
  assert.deepEqual([...h.last().mentions], [A, B]);
  assert.equal(await h.say(C, 'accept'), false);   // only the challenged person can accept
  assert.equal(await h.say(B, 'accept'), true);
  assert.match(h.last().text, /🪙 Coin toss: @2348000000001 goes first/);
  await h.say(B, '5');
  assert.match(h.last().text, /⏳ Not your turn — waiting for @2348000000001/);
  await h.say(A, '1');
  await h.say(B, '1');
  assert.match(h.last().text, /Square 1 is taken/);
  await h.say(B, '4');
  assert.equal(await h.say(C, '2'), false);        // spectators can chat numbers freely
  await h.say(A, '2'); await h.say(B, '5'); await h.say(A, '3');
  assert.match(h.last().text, /🏆 @2348000000001 wins! \(1 · 2 · 3\)/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.recorded)), [['2348000000001', 'win', false], ['2348000000002', 'loss', false]]);
  await h.say(B, 'rematch');
  assert.match(h.last().text, /🔁 Rematch — sides swapped/);
  assert.equal(h.game().players[0].jid, B);         // loser-side now starts as ❌
});

test('decline, open lobby + join, resign, and owner cancel', async () => {
  const h = await harness();
  await h.cmd(A, ['x'], {}, { ctxInfo: { participant: B } }); // challenge by replying to B
  await h.say(B, 'no');
  assert.match(h.last().text, /🙅 .* declined/);
  assert.equal(h.game(), undefined);

  await h.cmd(A, ['open', '5']);
  assert.match(h.last().text, /wants a 5×5 game[\s\S]*Type \*join\*/);
  assert.equal(await h.say(A, 'join'), false);     // can't join your own game
  await h.say(C, 'join');
  assert.match(h.last().text, /🙋 @2348000000003 joined/);
  await h.cmd(C, ['quit']);
  assert.match(h.last().text, /🏳️ @2348000000003 resigned — 🏆 @2348000000001 wins\./);

  await h.cmd(A, ['open']);
  await h.cmd(OWNER, ['end'], { fromMe: true });
  assert.match(h.last().text, /🛑 Game cancelled/);
  assert.equal(h.game(), undefined);
});

test('idle players get a 1-minute warning, then lose on time; stale invites expire', async () => {
  const h = await harness({ rng: () => 0.1 });
  await h.cmd(A, ['x'], {}, { ctxInfo: { mentionedJid: [B] } });
  await h.say(B, 'accept');
  h.advance(2 * 60 * 1000 + 1000);
  await h.mod.sweep(h.sock);
  assert.match(h.last().text, /⏰ @2348000000001, 1 minute left/);
  h.advance(60 * 1000);
  await h.mod.sweep(h.sock);
  assert.match(h.last().text, /⏰ @2348000000001 ran out of time — 🏆 @2348000000002 wins\./);

  await h.cmd(A, ['x'], {}, { ctxInfo: { mentionedJid: [C] } });
  h.advance(2 * 60 * 1000 + 1);
  await h.mod.sweep(h.sock);
  assert.match(h.last().text, /challenge expired/);
});

test('guards: one game per chat, no self-challenge, old replayed moves ignored, DM pvp', async () => {
  const h = await harness();
  await h.cmd(OWNER, ['ai'], { fromMe: true });
  await h.cmd(A, ['ai']);
  assert.match(h.last().text, /already running here/);
  const before = h.sent.length;
  const old = { key: { id: 'old1', remoteJid: GROUP, fromMe: true }, message: { conversation: '5' }, messageTimestamp: 1 };
  assert.equal(await h.mod.handleTttMessage(h.sock, old, 'append'), false); // history replay is not a move
  assert.equal(h.sent.length, before);

  const g = await harness();
  await g.cmd(A, ['x'], {}, { ctxInfo: { mentionedJid: [A] } });
  assert.match(g.last().text, /can't challenge yourself/);
  await g.cmd(OWNER, ['pvp'], { chat: B, fromMe: true }); // the owner, in a DM with B
  assert.match(g.last().text, /challenges \*you\* to 3×3/);
  await g.say(B, 'accept', { chat: B });
  assert.equal(g.game(B).status, 'playing');
  assert.match(g.last().text, /\*[^*]+\*  vs  /); // names, not @mentions, in a DM
});

test('help, stats and leaderboard read well', async () => {
  const h = await harness();
  await h.cmd(A, []);
  assert.match(h.last().text, /🎮 \*TIC-TAC-TOE\*[\s\S]*\.ttt ai hard[\s\S]*just send the square's number/);
  await h.cmd(A, ['stats']);
  assert.match(h.last().text, /📊 \*Tic-tac-toe\* — Ada\n┣ vs players: 3W · 1L · 0D \(75% wins\)\n┗ vs NEXUS: 0W · 2L · 1D/);
  await h.cmd(A, ['top']);
  assert.match(h.last().text, /🏆 \*Tic-tac-toe leaderboard\*\n\n🥇 \*Ada\* — 10 pts · 3W 3L 1D/);
});
