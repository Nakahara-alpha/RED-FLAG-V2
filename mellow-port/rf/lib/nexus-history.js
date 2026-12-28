// What NEXUS remembers of a conversation, and how it is shown to the model.
//
// 1. Each request arrives with a snapshot of the recent chat in front. Only the
//    request itself is worth remembering: the snapshot goes stale and used to
//    push the real request past the length limit.
// 2. When a command's output IS the answer (a song, stickers), NEXUS says
//    nothing. That still has to be remembered as an answer. Otherwise the request
//    looks open and gets done again with the next one.

/** The request without the recent-chat snapshot. */
export function withoutChatSnapshot(text) {
  const s = String(text || '');
  const start = s.indexOf('[Recent messages in this chat');
  if (start < 0) return s;
  const end = s.lastIndexOf('\n]\n\n');
  return end < start ? s : s.slice(0, start) + s.slice(end + 4);
}

/** Bookkeeping line for a request that was answered by a command's own output. */
export function finishedNote(actions = []) {
  const what = actions.map((a) => String(a).replace(/[[\]\s]+/g, ' ').trim()).filter(Boolean).join('; ').slice(0, 300);
  return `[Finished${what ? `: ${what}` : ''}. Nothing left to do for that request.]`;
}

/** The model must not send such a line itself. */
export function stripFinishedNote(text) {
  return String(text || '').replace(/^\s*\[Finished\b[^\]]*\]\s*/gim, '').trim();
}

/** Saved turns (oldest first) → what the model sees: newest that fit, every past request closed. */
export function historyForModel(turns, { charBudget = 8000, perTurn = 1500 } = {}) {
  const kept = [];
  let budget = charBudget;
  for (let i = turns.length - 1; i >= 0; i--) {
    const user = turns[i].role !== 'assistant';
    const content = (user ? withoutChatSnapshot(turns[i].content) : String(turns[i].content || '')).slice(0, perTurn);
    budget -= content.length;
    if (budget < 0 && kept.length) break;
    kept.unshift({ role: turns[i].role, content });
  }
  const out = [];
  kept.forEach((t, i) => {
    out.push(t);
    if (t.role !== 'assistant' && kept[i + 1]?.role !== 'assistant') out.push({ role: 'assistant', content: finishedNote() });
  });
  return out;
}

/** True when a reply just pastes text a command already put in the chat (e.g. the lyrics again). */
export function repeatsPosted(reply, posted = []) {
  const plain = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const text = plain(reply);
  if (text.length < 60) return false;               // a short comment may quote a word or two
  return posted.some((p) => { const t = plain(p); return t.includes(text.slice(0, 60)) && t.includes(text.slice(-30)); });
}
