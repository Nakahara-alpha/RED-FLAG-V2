// The one "still working" note NEXUS posts on a slow job. It stays quiet when
// something already reached the chat, and holds off while NEXUS is between steps
// (usually writing its answer). If the answer lands right after the note anyway,
// the note is edited into the answer instead of leaving both.
export const PROGRESS_TEXT = '⚡ Still working on it.';

/**
 * @param state { updated, busy, steps } — filled in by the NEXUS service while it works
 * @param send (text) → the sent message
 * @param edit (key, content) → replaces the note
 */
export function startProgressNote(state, { send, edit, waitMs = 45000, holdMs = 10000, maxHolds = 3, mergeMs = 20000 }) {
  let timer, note = null, sentAt = 0, holds = 0;
  const fire = () => {
    if (state.updated) return;
    if (state.steps && !state.busy && holds < maxHolds) { holds++; timer = setTimeout(fire, holdMs); return; }
    sentAt = Date.now();
    note = Promise.resolve().then(() => send(PROGRESS_TEXT)).catch(() => null);
  };
  timer = setTimeout(fire, waitMs);
  return {
    stop() { clearTimeout(timer); },
    /** True when the note was turned into the answer, so nothing else needs sending. */
    async finish(content) {
      clearTimeout(timer);
      if (!note || Date.now() - sentAt > mergeMs) return false;
      const key = (await note)?.key;
      if (!key) return false;
      try { await edit(key, content); return true; } catch { return false; }
    },
  };
}
