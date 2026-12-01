// Tic-tac-toe engine: any n×n board, k in a row, plus an AI with difficulty
// levels. Pure functions only (no WhatsApp), so it is easy to test.
//
//   3×3 → 3 in a row (classic)      4×4 → 4 in a row      5×5 → 4 in a row
//
// The AI uses alpha-beta search: a perfect full search on 3×3 (memoised), and a
// depth-limited search with a line-counting heuristic on bigger boards.

export const MARKS = ['X', 'O'];
export const other = (m) => (m === 'X' ? 'O' : 'X');
export const winLength = (n) => (n <= 3 ? 3 : 4);

const lineCache = new Map();
/** Every run of k cells (rows, columns, both diagonals) on an n×n board. */
export function linesFor(n, k = winLength(n)) {
  const key = `${n}:${k}`;
  if (lineCache.has(key)) return lineCache.get(key);
  const out = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      for (const [dr, dc] of [[0, 1], [1, 0], [1, 1], [1, -1]]) {
        const er = r + dr * (k - 1), ec = c + dc * (k - 1);
        if (er < 0 || er >= n || ec < 0 || ec >= n) continue;
        out.push(Array.from({ length: k }, (_, i) => (r + dr * i) * n + (c + dc * i)));
      }
    }
  }
  lineCache.set(key, out);
  return out;
}

export const newBoard = (n = 3) => Array(n * n).fill(null);
export const emptyCells = (cells) => cells.reduce((a, v, i) => (v ? a : (a.push(i), a)), []);

/** { mark, line } for a finished line, else null. */
export function winnerOf(cells, n, k = winLength(n)) {
  for (const line of linesFor(n, k)) {
    const a = cells[line[0]];
    if (a && line.every((i) => cells[i] === a)) return { mark: a, line };
  }
  return null;
}
export const isFull = (cells) => cells.every(Boolean);

/** 'X' | 'O' | 'draw' | null (still going). */
export function outcome(cells, n, k = winLength(n)) {
  const w = winnerOf(cells, n, k);
  if (w) return w.mark;
  return isFull(cells) ? 'draw' : null;
}

/** A move that wins for `mark` right now, or -1. */
export function winningMove(cells, n, mark, k = winLength(n)) {
  for (const i of emptyCells(cells)) {
    cells[i] = mark;
    const w = winnerOf(cells, n, k);
    cells[i] = null;
    if (w) return i;
  }
  return -1;
}

// Heuristic: open lines with more of my marks are good, theirs are bad
// (defence weighted a little higher so the AI doesn't ignore threats).
function evaluate(cells, n, k, me) {
  const opp = other(me);
  let score = 0;
  for (const line of linesFor(n, k)) {
    let mine = 0, theirs = 0;
    for (const i of line) {
      if (cells[i] === me) mine++;
      else if (cells[i] === opp) theirs++;
    }
    if (mine && !theirs) score += 10 ** mine;
    else if (theirs && !mine) score -= 1.3 * 10 ** theirs;
  }
  return score;
}

// Centre-first ordering makes alpha-beta prune far more.
function ordered(cells, n) {
  const mid = (n - 1) / 2;
  return emptyCells(cells).sort((a, b) => {
    const da = Math.abs(Math.floor(a / n) - mid) + Math.abs((a % n) - mid);
    const db = Math.abs(Math.floor(b / n) - mid) + Math.abs((b % n) - mid);
    return da - db || a - b;
  });
}

const WIN = 1e7;
// With a memo (3×3) the search is exact minimax — the whole game tree is only a
// few thousand positions, and caching scores is only sound without pruning.
// Without a memo (bigger boards) it is depth-limited alpha-beta.
function search(cells, n, k, toMove, me, depth, alpha, beta, memo) {
  const w = winnerOf(cells, n, k);
  if (w) return w.mark === me ? WIN + depth : -WIN - depth; // faster wins / slower losses
  const moves = ordered(cells, n);
  if (!moves.length) return 0;
  if (depth === 0) return evaluate(cells, n, k, me);
  const key = memo ? cells.map((c) => c || '-').join('') + toMove : null;
  if (key && memo.has(key)) return memo.get(key);
  let best = toMove === me ? -Infinity : Infinity;
  for (const i of moves) {
    cells[i] = toMove;
    const v = search(cells, n, k, other(toMove), me, depth - 1, alpha, beta, memo);
    cells[i] = null;
    if (toMove === me) best = Math.max(best, v); else best = Math.min(best, v);
    if (!memo) {
      if (toMove === me) alpha = Math.max(alpha, v); else beta = Math.min(beta, v);
      if (beta <= alpha) break;
    }
  }
  if (key) memo.set(key, best);
  return best;
}

function searchDepth(cells, n) {
  const free = emptyCells(cells).length;
  if (n <= 3) return 9;
  if (free <= 8) return 8;
  if (n === 4) return free > 12 ? 4 : 5;
  return free > 18 ? 3 : 4;
}

/** Every legal move scored for `me`, best first. */
export function rankMoves(cells, n, me, { depth, k = winLength(n) } = {}) {
  const d = depth ?? searchDepth(cells, n);
  const memo = n <= 3 ? new Map() : null;
  const work = cells.slice();
  return ordered(work, n).map((i) => {
    work[i] = me;
    const score = search(work, n, k, other(me), me, d - 1, -Infinity, Infinity, memo);
    work[i] = null;
    return { i, score };
  }).sort((a, b) => b.score - a.score);
}

export const LEVELS = ['easy', 'medium', 'hard', 'impossible'];

/**
 * Pick the AI's move. Returns { i, why } where why ∈ win | block | best | random.
 *   easy       — mostly random, takes a free win about half the time
 *   medium     — always wins / blocks, otherwise a shallow search or a guess
 *   hard       — always wins / blocks, otherwise best move with the odd slip
 *   impossible — perfect on 3×3, strongest search on bigger boards
 */
export function aiMove(cells, n, me, level = 'hard', rng = Math.random) {
  const free = emptyCells(cells);
  if (!free.length) return null;
  const pick = (arr) => arr[Math.floor(rng() * arr.length) % arr.length];
  const win = winningMove(cells, n, me);
  const block = winningMove(cells, n, other(me));
  if (level === 'easy') {
    if (win >= 0 && rng() < 0.5) return { i: win, why: 'win' };
    if (block >= 0 && rng() < 0.25) return { i: block, why: 'block' };
    return { i: pick(free), why: 'random' };
  }
  if (win >= 0) return { i: win, why: 'win' };
  if (block >= 0) return { i: block, why: 'block' };
  if (level === 'medium') {
    if (rng() < 0.45) return { i: pick(free), why: 'random' };
    return { i: rankMoves(cells, n, me, { depth: 2 })[0].i, why: 'best' };
  }
  const ranked = rankMoves(cells, n, me);
  if (level === 'hard' && ranked.length > 1 && rng() < 0.15) {
    // A human-ish slip: the second-best move, unless it walks into a loss.
    if (ranked[1].score > -WIN) return { i: ranked[1].i, why: 'best' };
  }
  return { i: ranked[0].i, why: 'best' };
}

// ── rendering ────────────────────────────────────────────────────────────────
const KEYCAP = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣'];
export const SYMBOL = { X: '❌', O: '⭕' };

/** 3×3 → emoji grid; bigger boards → aligned monospace grid with numbers. */
export function renderBoard(cells, n) {
  if (n === 3) {
    const rows = [];
    for (let r = 0; r < 3; r++) rows.push(cells.slice(r * 3, r * 3 + 3).map((v, c) => (v ? SYMBOL[v] : KEYCAP[r * 3 + c])).join(' '));
    return rows.join('\n');
  }
  const cell = (v, i) => ` ${(v || String(i + 1)).padStart(2, ' ')} `;
  const rows = [];
  for (let r = 0; r < n; r++) {
    rows.push(cells.slice(r * n, r * n + n).map((v, c) => cell(v, r * n + c)).join('│'));
    if (r < n - 1) rows.push(Array(n).fill('────').join('┼'));
  }
  return '```\n' + rows.join('\n') + '\n```';
}
