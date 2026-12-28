// Random picks for the picture/sticker searches: without a "from <n>", every
// search gives a different mix instead of the same top results in the same order.
function shuffle(list, rand) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** The first `best` (most relevant) items in random order, then the rest, also random, as spares. */
export function randomOrder(items, best = items.length, rand = Math.random) {
  return [...shuffle(items.slice(0, best), rand), ...shuffle(items.slice(best), rand)];
}
