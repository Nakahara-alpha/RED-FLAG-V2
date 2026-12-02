// NEXUS command — talk to the bot's AI brain in natural language. It can act on
// your data (reminders, deadlines, timetable, notes, expenses, …) via tool-calls
// through AgentRouter, and remembers context across messages. Owner-only.
import { askNexus, nexusReady } from '../services/nexus.js';
import {
  AI_PROVIDERS, CLAUDE_MODELS, DEFAULT_CLAUDE_MODEL, aiStatus, claudeModelLabel,
  currentClaudeModel, currentProvider, lookupClaudeModel, providerLabel,
  providerNoKeyMessage, setAiProvider, setClaudeModel,
} from '../services/ai-client.js';
import {
  GLOBAL, clearNexusHistory, listNexusMemory, deleteNexusMemory, clearNexusMemory,
  recentMsgs, delConfig,
} from '../db/queries.js';
import { reply, PREFIX, getText, jidNum, groupMeta, ownerNumbers, senderPhoneJid, isOwnerMsg, resolvePhoneJid, unwrapMessage, downloadFromMsg, downloadQuoted, ownerJid, fmtDT } from '../lib/helpers.js';

// WhatsApp renders "@2348012345678" as a real tag ONLY if the payload also carries
// that person's jid in `mentions`. NEXUS writes plain @<number> in its text, so map
// every @number in the reply back to a real jid. The model is shown RESOLVED phone
// numbers (see chatContext), while a LID-addressed chat expects mentions as @lid —
// so each pool jid is indexed under BOTH digit-forms (raw and LID→PN) and the
// mention goes out in the form the chat already addresses that person by.
export async function resolveMentions(sock, chatId, text, known = []) {
  const nums = [...new Set((String(text).match(/@(\d{5,})/g) || []).map(s => s.slice(1)))];
  if (!nums.length) return [];
  const pool = [...known];
  if (chatId.endsWith('@g.us')) {
    try {
      const meta = await groupMeta(sock, chatId);
      for (const p of meta.participants) for (const j of [p.id, p.jid, p.lid]) if (j) pool.push(j);
    } catch { /* roster unavailable — fall back to what the message gave us */ }
  }
  const byDigits = new Map();
  for (const j of [...new Set(pool)].filter(Boolean)) {
    const raw = jidNum(j);
    if (!byDigits.has(raw)) byDigits.set(raw, j);
    const pn = await resolvePhoneJid(sock, j);
    if (pn !== j && !byDigits.has(jidNum(pn))) byDigits.set(jidNum(pn), j);
  }
  return [...new Set(nums.map(n => byDigits.get(n) || `${n}@s.whatsapp.net`))];
}

// Last few messages in this chat, so NEXUS knows what's being talked about and can
// map a display name ("Moyin") to the number it must tag. Every line is marked
// with its REAL sender — groups have many people and NEXUS must keep them apart.
// LID senders show their RESOLVED phone number (LID digits are not phone numbers
// and must never be dressed as one). Bounded to stay cheap.
// Media rows are a bare tag (‹sticker›, ‹photo›…). The same tag from the same
// sender in a row collapses ("‹sticker› ×20"), so a sticker spree or a batch
// the bot just sent can't push the actual conversation out of view.
const MEDIA_ONLY = /^‹[^›]+›$/;
export function collapseMedia(entries) {
  const out = [];
  for (const e of entries) {
    const prev = out[out.length - 1];
    if (prev && prev.who === e.who && prev.content === e.content && MEDIA_ONLY.test(e.content)) prev.count++;
    else out.push({ ...e, count: 1 });
  }
  return out.map((e) => `${e.who}: ${String(e.content).slice(0, 200)}${e.count > 1 ? ` ×${e.count}` : ''}`);
}

async function chatContext(sock, chatId, limit = 20, charBudget = 1500) {
  const rows = recentMsgs(chatId, limit).filter(r => r.content);
  if (!rows.length) return '';
  const ownerNums = new Set(ownerNumbers().map(jidNum));
  const entries = [];
  for (const r of rows) {                                  // oldest-first
    const rn = jidNum(r.sender);
    const upn = jidNum(await resolvePhoneJid(sock, r.sender));
    const who = r.from_me
      ? `Owner${r.push_name ? ` (${r.push_name})` : ''}`
      : (ownerNums.has(rn) || ownerNums.has(upn))
        ? `Owner (${r.push_name || 'another device'})`
        : `${r.push_name || 'Unknown'} (${upn})`;
    entries.push({ who, content: r.content });
  }
  const all = collapseMedia(entries);
  const lines = [];
  let budget = charBudget;
  for (let i = all.length - 1; i >= 0; i--) {             // newest-first, keep what fits
    if ((budget -= all[i].length) < 0) break;
    lines.unshift(all[i]);
  }
  // Outgoing lines are ambiguous by nature: the bot runs on the owner's account,
  // so BOTH the owner typing and a command result/error sent for a member show up
  // as fromMe. Say that plainly so NEXUS credits a failed command to the person
  // who ran it, not automatically to the owner or whoever speaks next.
  return lines.length ? `[Recent messages in this chat, oldest first — each line names its sender; different lines can be DIFFERENT people. Outgoing lines marked Owner come from the account I run on: they may be the owner himself OR a command result/error the bot sent for a member. A bot result directly follows the command it answered — credit it to that member, not automatically to the Owner or the current speaker. Media shows as a tag (‹sticker›, ‹photo› + caption, ‹voice note 0:07›, ‹document: name›, ×N = several in a row): you know it was sent and by whom, not what it shows:\n${lines.join('\n')}\n]` : '';
}

// Which image (if any) should ride along with this turn — his own attachment
// first, then the message he's replying to (view-once wrappers included; the
// download path unwraps those). Stickers count as images too: WhatsApp stickers
// are little WebP pictures (usually memes with text), and NEXUS should be able
// to read one he replies to just like a photo. Exported for the rig tests.
export function imageCandidate(directMessage, quotedMessage) {
  const direct = unwrapMessage(directMessage) || {};
  if (direct.imageMessage) return { from: 'direct', media: direct.imageMessage, kind: 'image' };
  if (direct.stickerMessage) return { from: 'direct', media: direct.stickerMessage, kind: 'sticker' };
  const quoted = quotedMessage ? (unwrapMessage(quotedMessage) || {}) : {};
  if (quoted.imageMessage) return { from: 'quoted', media: quoted.imageMessage, kind: 'image' };
  if (quoted.stickerMessage) return { from: 'quoted', media: quoted.stickerMessage, kind: 'sticker' };
  return null;
}

// A sticker is a WebP, often animated. Gemini reads still images, so hand it a
// PNG of the first frame; if sharp can't decode it, pass the original WebP
// bytes through (Gemini accepts image/webp). Exported for the rig tests.
export async function stickerVisionFrame(buffer, mime = 'image/webp') {
  try {
    const mod = await import('sharp');
    const sharp = mod.default || mod;
    const png = await sharp(buffer).png().toBuffer(); // default = first page/frame
    if (png?.length) return { buffer: png, mime: 'image/png' };
  } catch (err) {
    console.error('[RF] sticker vision frame:', err?.message || err);
  }
  return { buffer, mime: mime || 'image/webp' };
}

// Display name for a jid, from this chat's recent senders (used to label who a
// quoted message is FROM). Matches across address forms: the chat may store the
// @lid form while the quoted author is the paired phone number (or vice versa).
async function nameForJid(sock, chatId, jid) {
  if (!jid) return null;
  const raw = jidNum(jid);
  const pn = jidNum(await resolvePhoneJid(sock, jid));
  const rows = recentMsgs(chatId, 50).filter(r => r.push_name);
  const direct = rows.find(r => jidNum(r.sender) === raw)
    || (pn !== raw ? rows.find(r => jidNum(r.sender) === pn) : null);
  if (direct) return direct.push_name;
  // Last resort: a row stored under the paired form of a LID jid (cheap after
  // the first pass — resolvePhoneJid caches successes).
  for (const r of rows.slice(0, 15)) {
    const rpn = jidNum(await resolvePhoneJid(sock, r.sender));
    if (rpn === pn || rpn === raw) return r.push_name;
  }
  return null;
}

// The quoted words may be someone else's even though the CURRENT speaker is the
// one asking. Spell out the attribution and the pronoun rule so "he said X" never
// comes back as "you said X" when the speaker is only quoting another member.
// Exported for the rig tests.
export function replyAttributionNote(speakerName, qLabel) {
  return `[${speakerName} is replying to ${qLabel}. If you discuss the quoted words, attribute them to their author — name them or use he/she/they; do not address the current speaker as if the quoted words were theirs.`;
}

// Label for the author of a quoted message — whose words is the model looking at?
// "his own side" = the owner/bot account; otherwise the member's name when the
// chat history can resolve it. Exported for tests: misreading this once made
// NEXUS roast the owner believing he was a debate opponent.
export function quotedAuthorLabel(qAuthor, mineNums, lookupName) {
  const qNum = qAuthor ? jidNum(qAuthor) : '';
  if (qNum && mineNums.includes(qNum)) return 'a message from his own side (him or one of my earlier replies)';
  const qName = qAuthor ? lookupName(qAuthor) : null;
  return qName ? `${qName}'s message` : 'a message from another member (not the owner)';
}

// ── provider + Claude model control (owner only) ─────────────────────────────
// `.aimodel` is the one command the owner needs: no args shows the active
// provider/model, `provider claude` switches, and `sonnet`/`haiku`/`opus` sets
// the Claude model (automatically switching to Claude). `.ai provider/model`
// accepts the same subcommands because `.ai` is the menu's AI entry point.
function aiStatusText() {
  const s = aiStatus();
  const model = s.provider === 'claude'
    ? `*${s.modelLabel}* (\`${s.model}\`)`
    : `\`${s.model}\``;
  const keyName = s.provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY / GEMINI_API_KEYS';
  const keyLine = s.ready
    ? '✅ ready'
    : `❌ missing — add *${keyName}* to config.env, then restart`;
  return `🤖 *AI settings*\nProvider: *${s.providerLabel}*\nModel: ${model}\nKey: ${keyLine}\n\n` +
    `Switch provider: *${PREFIX()}aimodel provider claude|gemini*\n` +
    `Claude model: *${PREFIX()}aimodel sonnet|haiku|opus*\n` +
    `Both at once: *${PREFIX()}aimodel use claude sonnet*\n` +
    `Model list: *${PREFIX()}aimodel list*`;
}

function aiModelListText() {
  const rows = Object.entries(CLAUDE_MODELS).map(([alias, m]) =>
    `• \`${alias}\` → ${m.label} (\`${m.id}\`)${m.id === DEFAULT_CLAUDE_MODEL ? ' — default' : ''}`);
  return `🤖 *Claude models*\n${rows.join('\n')}\n\n` +
    `Providers: ${AI_PROVIDERS.map(p => `\`${p}\``).join(' · ')}\n` +
    `Set: *${PREFIX()}aimodel <haiku|sonnet|opus>* or a full Claude API id.`;
}

async function switchAi(sock, msg, providerName, modelName = '') {
  const provider = String(providerName || '').trim().toLowerCase();
  if (!AI_PROVIDERS.includes(provider)) {
    return reply(sock, msg, `Usage: *${PREFIX()}aimodel provider claude|gemini*`);
  }
  // Validate a model BEFORE changing the provider, so a typo can't leave the
  // bot half-switched.
  let model = null;
  if (modelName && provider === 'claude') {
    model = lookupClaudeModel(modelName);
    if (!model) return reply(sock, msg, `⚠️ Unknown Claude model *${modelName}*. Try *haiku*, *sonnet*, *opus*, or a full \`claude-...\` API id.`);
  }
  setAiProvider(provider);
  if (model) setClaudeModel(model);
  const s = aiStatus();
  const keyName = provider === 'claude' ? 'ANTHROPIC_API_KEY' : 'GEMINI_API_KEY / GEMINI_API_KEYS';
  const warn = s.ready ? '' : `\n\n⚠️ *${keyName}* is not set in config.env — add it and restart before asking NEXUS anything.`;
  return reply(sock, msg,
    `✅ AI provider → *${s.providerLabel}*` +
    (provider === 'claude' ? `\nModel → *${s.modelLabel}* (\`${s.model}\`)` : `\nModel → \`${s.model}\``) +
    warn);
}

export async function handleAiControl(sock, msg, args = []) {
  if (!isOwnerMsg(msg, sock)) {
    return reply(sock, msg, "🔒 AI provider/model settings are owner-only. He can change them directly.");
  }
  const sub = String(args[0] || '').toLowerCase();
  const rest = args.slice(1).join(' ').trim();

  if (!sub || sub === 'status') return reply(sock, msg, aiStatusText());
  if (sub === 'list' || sub === 'models') return reply(sock, msg, aiModelListText());
  if (sub === 'reset') {
    delConfig(GLOBAL, 'ai_provider');
    delConfig(GLOBAL, 'ai_claude_model');
    return reply(sock, msg, `♻️ AI settings reset to auto.\n\n${aiStatusText()}`);
  }
  if (sub === 'provider') {
    if (!rest) return reply(sock, msg, `Usage: *${PREFIX()}aimodel provider claude|gemini*`);
    const bits = rest.split(/\s+/);
    return switchAi(sock, msg, bits[0], bits.slice(1).join(' '));
  }
  if (sub === 'use') {
    const bits = rest.split(/\s+/).filter(Boolean);
    if (!bits.length) return reply(sock, msg, `Usage: *${PREFIX()}aimodel use claude sonnet* or *${PREFIX()}aimodel use gemini*`);
    return switchAi(sock, msg, bits[0], bits.slice(1).join(' '));
  }
  if (sub === 'model') {
    const model = lookupClaudeModel(rest);
    if (!model) return reply(sock, msg, aiModelListText());
    setClaudeModel(model);
    setAiProvider('claude');
    return reply(sock, msg, `✅ Claude model → *${claudeModelLabel(model)}* (\`${model}\`).\nProvider → *Claude*.\n\n${aiStatusText()}`);
  }
  if (sub === 'claude' || sub === 'gemini') {
    return switchAi(sock, msg, sub, rest);
  }

  // Friendly model aliases (also accept "sonnet 5.5" and full API ids).
  const model = lookupClaudeModel(args.join(' ').trim());
  if (model) {
    setClaudeModel(model);
    setAiProvider('claude');
    return reply(sock, msg, `✅ Claude model → *${claudeModelLabel(model)}* (\`${model}\`).\nProvider → *Claude*.\n\n${aiStatusText()}`);
  }
  return reply(sock, msg, aiStatusText());
}

async function handleAi(sock, msg, args, mellow) {
  // `.ai` is the owner's shortcut/status control. Sudo'd helpers still have
  // NEXUS through normal messages and `.nexus`, but cannot inspect or switch
  // the AI provider/model through this command.
  if (!isOwnerMsg(msg, sock)) {
    return reply(sock, msg, "🔒 `.ai` is owner-only. NEXUS still answers normal messages.");
  }
  const sub = String(args[0] || '').toLowerCase();
  if (!args.length) return reply(sock, msg, aiStatusText());
  if (['status', 'list', 'models', 'reset', 'provider', 'use', 'model'].includes(sub)) {
    return handleAiControl(sock, msg, args);
  }
  // `.ai ask ...` is a convenience alias for a NEXUS turn.
  if (sub === 'ask') return handleNexus(sock, msg, args.slice(1), mellow);
  return handleNexus(sock, msg, args, mellow);
}

async function handleNexus(sock, msg, args, mellow) {
  const sub = (args[0] || '').toLowerCase();

  // Memory (viewing/forgetting facts, resetting this chat's context) is the
  // owner's — sudo'd members get a friendly wall, not his private notes.
  if (sub === 'auto' || sub === 'autopilot') {
    if (!isOwnerMsg(msg, sock)) return reply(sock, msg, "⚡ That one's owner-only.");
    return handleAutopilot(sock, msg, args.slice(1));
  }
  if ((sub === 'reset' || sub === 'memory' || sub === 'mem' || sub === 'forget') && !isOwnerMsg(msg, sock)) {
    return reply(sock, msg, "⚡ That one's owner-only — memory is his. I can still help with anything else.");
  }

  if (sub === 'reset') {
    clearNexusHistory(msg.key.remoteJid);
    return reply(sock, msg, '⚡ NEXUS conversation reset for this chat — starting fresh (saved facts kept).');
  }
  if (sub === 'memory' || sub === 'mem') {
    const mems = listNexusMemory();
    return reply(sock, msg, mems.length
      ? `⚡ *NEXUS remembers:*\n${mems.map(m => `*#${m.id}* ${m.fact}`).join('\n')}\n\nForget: *${PREFIX()}nexus forget <id|all>*`
      : '⚡ NEXUS has no saved facts yet. Tell me things like "remember I\'m a 300-level CS student".');
  }
  if (sub === 'forget') {
    if ((args[1] || '').toLowerCase() === 'all') {
      const n = clearNexusMemory();
      return reply(sock, msg, `⚡ Cleared ${n} memor${n === 1 ? 'y' : 'ies'}.`);
    }
    const id = parseInt(args[1], 10);
    if (!id) return reply(sock, msg, `Usage: *${PREFIX()}nexus forget <id|all>* (see *${PREFIX()}nexus memory*)`);
    const n = deleteNexusMemory(id);
    return reply(sock, msg, n ? `⚡ Forgot #${id}.` : `⚠️ No memory #${id}.`);
  }

  const text = args.join(' ').trim();
  if (!text) {
    if (!isOwnerMsg(msg, sock)) {
      return reply(sock, msg,
        `⚡ You dare summon me — the henchman and humble servant of the supreme 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺?\n\n` +
        `State your business after my name… or forever begone.`);
    }
    return reply(sock, msg,
      `⚡ *NEXUS* — your assistant brain. Talk to me normally, no prefix needed. ` +
      `Reminders, notes, music, stickers, group admin — just say what you need.\n\n` +
      `*${PREFIX()}menu* for the full command list · *${PREFIX()}nexus memory* · *${PREFIX()}nexus reset*`);
  }
  if (!nexusReady()) {
    return reply(sock, msg, providerNoKeyMessage());
  }
  try {
    const chatId = msg.key.remoteJid;
    const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
    // WHO is talking? Groups can have sudo'd members using NEXUS — never assume
    // the speaker is the owner. isOwnerMsg covers fromMe (the bot runs on the
    // owner's account) + OWNER_NUMBER, LID-safe; everyone else is a member.
    const speakerJid = await resolvePhoneJid(sock, senderPhoneJid(msg, sock) || msg.key.remoteJid);
    const isOwner = isOwnerMsg(msg, sock);
    let isSudoMember = false;
    if (!isOwner) {
      try {
        const { isSudo } = await import('../../lib/sudo.js');
        isSudoMember = [speakerJid, msg.key?.participant, msg.key?.participantAlt]
          .filter(Boolean).some(j => isSudo(j));
      } catch { /* sudo list unavailable — treat as a regular member */ }
    }
    const speaker = {
      jid: speakerJid,
      name: (mellow?.pushname || '').trim() || (isOwner ? (process.env.OWNER_NAME || 'Owner') : jidNum(speakerJid)),
      role: isOwner ? 'owner' : (isSudoMember ? 'sudo' : 'member'),
    };
    // If they're REPLYING to a message, feed that message to NEXUS as context
    // so "nexus translate" / "nexus what does this mean" works on the quoted text.
    // Mentions / reply-target: pass the EXACT jids so group actions (kick/promote)
    // hit the right person — a mention is a @lid/number NEXUS can't resolve itself.
    const quoted = ctxInfo?.quotedMessage;
    const quotedText = quoted ? (getText(quoted) || '').trim() : '';
    const mentions = [...new Set([...(ctxInfo?.mentionedJid || []), ...(ctxInfo?.participant ? [ctxInfo.participant] : [])])];
    let prompt = text;
    if (quotedText) {
      // WHO wrote the quoted message? Without this the model cannot tell whose
      // argument the quoted text is — misreading that once made it roast the
      // owner believing he was a debate opponent.
      const qAuthor = await resolvePhoneJid(sock, ctxInfo?.participantAlt || ctxInfo?.participant || null);
      const ourNums = [sock?.user?.id, sock?.user?.lid, ...ownerNumbers()].filter(Boolean).map(jidNum);
      const qName = qAuthor ? await nameForJid(sock, chatId, qAuthor) : null;
      const qLabel = quotedAuthorLabel(qAuthor, ourNums, () => qName);
      prompt = `${replyAttributionNote(speaker.name, qLabel)}\n"""\n${quotedText.slice(0, 2000)}\n"""]\n\n${prompt}`;
    }
    if (mentions.length) {
      // Show RESOLVED phone numbers — @lid digits are not phone numbers and the
      // model tags people by the digits it is shown. resolveMentions maps these
      // back to the chat's real addressing form on the way out.
      const mentionNums = (await Promise.all(mentions.map(m => resolvePhoneJid(sock, m)))).map(jidNum);
      prompt = `[Members @mentioned in this message: ${mentionNums.join(', ')}]\n${prompt}`;
    }
    const convo = await chatContext(sock, chatId);
    if (convo) prompt = `${convo}\n\n${prompt}`;
    // VISION: fetch the actual image/sticker bytes so NEXUS truly SEES the
    // picture this turn — attached, or the one he's replying to (view-once
    // included). Stickers are just small WebP pictures (usually memes with
    // text), so they ride the same vision path. Without this the model can only
    // guess, and guessing about media is a lie in disguise. Oversized/expired
    // media is flagged to the model HONESTLY.
    let image = null;
    const cand = imageCandidate(msg.message, quoted);
    if (cand) {
      const noun = cand.kind === 'sticker' ? 'sticker' : 'image';
      try {
        const buffer = cand.from === 'direct' ? await downloadFromMsg(msg) : await downloadQuoted(msg);
        if (buffer?.length && buffer.length <= 8 * 1024 * 1024) {
          if (cand.kind === 'sticker') {
            const frame = await stickerVisionFrame(buffer, cand.media.mimetype || 'image/webp');
            image = { buffer: frame.buffer, mime: frame.mime, kind: 'sticker' };
            prompt = `[Note: the media with this turn is a WhatsApp sticker — a little picture you can see. Treat it like an image: look at it, and read any text on it if that's what he's asking.]\n\n${prompt}`;
          } else {
            image = { buffer, mime: cand.media.mimetype || 'image/jpeg', kind: 'image' };
          }
        } else if (buffer?.length) {
          prompt = `[Note: ${speaker.name} attached ${noun === 'image' ? 'an image' : 'a sticker'} but it is too large for me to process (over 8 MB).]\n\n${prompt}`;
        } else {
          prompt = `[Note: ${noun === 'image' ? 'an image' : 'a sticker'} was attached but its bytes could not be fetched — it may have expired.]\n\n${prompt}`;
        }
      } catch (e) { console.error('[RF] nexus media fetch failed:', e.message); }
    }
    // While it works: "typing…" in the chat, and after a while a short note
    // saying what it's busy with (unless it already posted its own update).
    const progressState = { tool: null, updated: false };
    const progressMs = Math.max(5000, parseInt(process.env.NEXUS_PROGRESS_MS, 10) || 25000);
    const progress = setTimeout(() => {
      if (progressState.updated) return;
      reply(sock, msg, `⚡ On it — ${progressLine(progressState.tool)}. Give me a moment.`).catch(() => {});
    }, progressMs);
    const typing = () => { try { void sock.sendPresenceUpdate?.('composing', chatId)?.catch?.(() => {}); } catch { /* cosmetic */ } };
    typing();
    const typingTimer = setInterval(typing, 9000);
    let answer;
    try {
      ({ text: answer } = await askNexus(prompt, { sock, msg, mellow, chatId, isGroup: chatId.endsWith('@g.us'), mentions, speaker, image, userText: text, progress: progressState }));
    } finally {
      clearTimeout(progress);
      clearInterval(typingTimer);
      try { void sock.sendPresenceUpdate?.('paused', chatId)?.catch?.(() => {}); } catch { /* cosmetic */ }
    }
    // A media/GIF/sticker command already posted the actual reply. If the model
    // had nothing genuine to add, stay silent instead of sending a receipt.
    if (!answer) return;
    const out = `⚡ ${answer}`;
    return reply(sock, msg, { text: out, mentions: await resolveMentions(sock, chatId, out, mentions) });
  } catch (err) {
    console.error('[RF] nexus failed:', err);
    return reply(sock, msg, /^(?:⚡|🤖)/.test(String(err.message || ''))
      ? err.message
      : `⚡ NEXUS hit an error — try again in a moment, or check the ${providerLabel()} key/model.`);
  }
}

// ── .nexus auto — autopilot controls ────────────────────────────────────────
export async function handleAutopilot(sock, msg, args = [], deps = {}) {
  const A = deps.autopilot || await import('../services/autopilot.js');
  const p = PREFIX();
  const a = args.map((x) => String(x).toLowerCase());
  const s = A.getAutopilot();
  const quietText = (q) => (q ? `${String(q.from).padStart(2, '0')}:00–${String(q.to).padStart(2, '0')}:00` : 'off');
  const hours = (t) => { const m = /^(\d{1,2})h?$/.exec(t || ''); return m ? Math.min(24, Math.max(1, Number(m[1]))) : null; };

  if (a[0] === 'on') {
    const everyH = (a[1] === 'every' ? hours(a[2]) : hours(a[1])) || s.everyH;
    A.setAutopilot({ on: true, everyH, nextAt: Date.now() + 5 * 60 * 1000 });
    return reply(sock, msg, `🤖 *Autopilot ON* — freedom *${s.freedom || 'free'}*. I'll check in every ${everyH}h (quiet ${quietText(s.quiet)}), use my own judgment, and DM you when something's worth it — with a list of anything I did on my own.\nFirst check in ~5 min · try it now: *${p}nexus auto now* · change freedom: *${p}nexus auto freedom*`);
  }
  if (a[0] === 'off') { A.setAutopilot({ on: false }); return reply(sock, msg, '🤖 Autopilot OFF. I\'ll only speak when spoken to.'); }
  if (a[0] === 'every') {
    const h = hours(a[1]);
    if (!h) return reply(sock, msg, `Usage: *${p}nexus auto every 2h* (1–24)`);
    A.setAutopilot({ everyH: h, nextAt: Math.min(s.nextAt || Infinity, Date.now() + h * 3600 * 1000) });
    return reply(sock, msg, `🤖 Check-ins every ${h}h.`);
  }
  if (a[0] === 'quiet') {
    if (a[1] === 'off') { A.setAutopilot({ quiet: null }); return reply(sock, msg, '🤖 Quiet hours off — I may check in any time.'); }
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(a[1] || '');
    if (!m || +m[1] > 23 || +m[2] > 23) return reply(sock, msg, `Usage: *${p}nexus auto quiet 23-8* (24h clock) or *quiet off*`);
    A.setAutopilot({ quiet: { from: +m[1], to: +m[2] } });
    return reply(sock, msg, `🤖 Quiet hours ${quietText({ from: +m[1], to: +m[2] })} — no check-ins then.`);
  }
  if (a[0] === 'freedom' || a[0] === 'will' || a[0] === 'level') {
    const level = { watch: 'watch', look: 'watch', free: 'free', on: 'free', full: 'full', wild: 'full' }[a[1]];
    if (!level) {
      return reply(sock, msg, [
        `🤖 *Freedom:* ${s.freedom}`,
        `┣ *watch* — looks things up and tells you`,
        `┣ *free* — uses its own judgment and acts for you: reminders, todos, notes, memory, follows, its own follow-ups, harmless commands in your DM. Anything involving other people it asks you first`,
        `┗ *full* — also messages people and groups by itself (max ${process.env.NEXUS_AUTO_MAX_SENDS || 3} a day, always reported to you)`,
        '',
        `*${p}nexus auto freedom free*`,
      ].join('\n'));
    }
    A.setAutopilot({ freedom: level });
    return reply(sock, msg, level === 'full'
      ? `🤖 Freedom *full* — NEXUS may now message people and groups from your number on its own judgment (max ${process.env.NEXUS_AUTO_MAX_SENDS || 3} a day, every one reported to you). Back to *${p}nexus auto freedom free* any time.`
      : level === 'free'
        ? '🤖 Freedom *free* — it acts on its own for you, and asks before involving anyone else.'
        : '🤖 Freedom *watch* — it only looks and tells you.');
  }
  if (a[0] === 'now' || a[0] === 'check') {
    const r = await A.runAutopilot(sock, Date.now(), { force: true });
    if (r.status === 'sent') return msg.key.remoteJid === ownerJid(sock) ? undefined : reply(sock, msg, '🤖 Sent you a check-in in your DM.');
    if (r.status === 'error') return reply(sock, msg, `🤖 Check-in failed: ${r.text}`);
    return reply(sock, msg, '🤖 Checked — nothing worth a ping right now.');
  }
  if (a[0] === 'orders' || a[0] === 'order') {
    const rest = args.slice(2).join(' ').trim();
    if (a[1] === 'add') {
      if (!rest) return reply(sock, msg, `Usage: *${p}nexus auto orders add <what to keep an eye on>*`);
      if (s.orders.length >= 15) return reply(sock, msg, '🤖 15 standing orders already — remove one first.');
      A.setAutopilot({ orders: [...s.orders, rest.slice(0, 300)] });
      return reply(sock, msg, `🤖 Standing order #${s.orders.length + 1} added.${s.on ? '' : `\n_Autopilot is off — *${p}nexus auto on* to start._`}`);
    }
    if (/^(del|remove|rm|delete)$/.test(a[1] || '')) {
      const n = parseInt(a[2], 10);
      if (!(n >= 1 && n <= s.orders.length)) return reply(sock, msg, `🤖 No standing order #${a[2] || '?'}.`);
      A.setAutopilot({ orders: s.orders.filter((_, i) => i !== n - 1) });
      return reply(sock, msg, `🤖 Standing order #${n} removed.`);
    }
    if (a[1] === 'clear') { A.setAutopilot({ orders: [] }); return reply(sock, msg, '🤖 All standing orders cleared.'); }
    return reply(sock, msg, s.orders.length
      ? `🤖 *Standing orders*\n${s.orders.map((o, i) => `${i + 1}. ${o}`).join('\n')}\n\n_${p}nexus auto orders add <text> · del <n> · clear_`
      : `🤖 No standing orders. Add one: *${p}nexus auto orders add tell me if anything big happens in Nigerian tech*`);
  }
  return reply(sock, msg, [
    `🤖 *NEXUS autopilot* — ${s.on ? 'ON' : 'OFF'}`,
    `┣ Freedom: *${s.freedom || 'free'}* · checks in every ${s.everyH}h · quiet ${quietText(s.quiet)}`,
    `┣ Next: ${s.on && s.nextAt ? fmtDT(s.nextAt) : '—'} · last: ${s.lastAt ? `${fmtDT(s.lastAt)} (${s.lastResult || '—'})` : 'never'}`,
    `┗ Standing orders: ${s.orders.length}`,
    '',
    'It watches your deadlines, DMs waiting on you, @mentions in groups, monitors, birthdays, anime you follow and high-priority todos, uses its own judgment, acts within its freedom level, and DMs you when something is worth it — always listing what it did on its own.',
    '',
    `*${p}nexus auto on* · *off* · *now* · *freedom watch|free|full* · *every 2h* · *quiet 23-8* · *orders add <text>*`,
  ].join('\n'));
}

// What NEXUS is busy with, in plain words, for the "On it" note.
const PROGRESS_WORDS = {
  get_news: 'pulling the news', read_url: 'reading that page', web_lookup: 'looking it up',
  get_airing_anime: 'checking AniList', search_history: 'digging through the chat', run_command: 'running it',
  send_message: 'sending the messages', get_lyrics: 'getting the lyrics', group_members: 'checking the group',
  get_group_activity: 'checking who\'s been active', schedule_action: 'setting that up', open_viewonce: 'opening it',
};
export function progressLine(tool) {
  return PROGRESS_WORDS[tool] || 'this one\'s a big one';
}

export const commands = [
  { name: 'nexus', aliases: ['nx'], execute: handleNexus },
  { name: 'ai', aliases: ['ask', 'gpt'], execute: handleAi },
  { name: 'aimodel', aliases: ['model', 'setmodel', 'aiprovider', 'provider'], execute: handleAiControl },
];
