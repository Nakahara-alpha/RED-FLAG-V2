// NEXUS command — talk to the bot's AI brain in natural language. It can act on
// your data (reminders, deadlines, timetable, notes, expenses, …) via tool-calls
// through AgentRouter, and remembers context across messages. Owner-only.
import { askNexus, nexusReady } from '../services/nexus.js';
import { clearNexusHistory, listNexusMemory, deleteNexusMemory, clearNexusMemory, recentMsgs } from '../db/queries.js';
import { reply, PREFIX, getText, jidNum, groupMeta, ownerNumbers, senderPhoneJid, isOwnerMsg, resolvePhoneJid, unwrapMessage, downloadFromMsg, downloadQuoted } from '../lib/helpers.js';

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
async function chatContext(sock, chatId, limit = 15, charBudget = 1500) {
  const rows = recentMsgs(chatId, limit).filter(r => r.content);
  if (!rows.length) return '';
  const ownerNums = new Set(ownerNumbers().map(jidNum));
  const lines = [];
  let budget = charBudget;
  for (let i = rows.length - 1; i >= 0; i--) {           // newest-first, keep what fits
    const r = rows[i];
    const rn = jidNum(r.sender);
    const upn = jidNum(await resolvePhoneJid(sock, r.sender));
    const who = r.from_me
      ? `Owner${r.push_name ? ` (${r.push_name})` : ''}`
      : (ownerNums.has(rn) || ownerNums.has(upn))
        ? `Owner (${r.push_name || 'another device'})`
        : `${r.push_name || 'Unknown'} (${upn})`;
    const line = `${who}: ${String(r.content).slice(0, 200)}`;
    if ((budget -= line.length) < 0) break;
    lines.unshift(line);
  }
  // Outgoing lines are ambiguous by nature: the bot runs on the owner's account,
  // so BOTH the owner typing and a command result/error sent for a member show up
  // as fromMe. Say that plainly so NEXUS credits a failed command to the person
  // who ran it, not automatically to the owner or whoever speaks next.
  return lines.length ? `[Recent messages in this chat, oldest first — each line names its sender; different lines can be DIFFERENT people. Outgoing lines marked Owner come from the account I run on: they may be the owner himself OR a command result/error the bot sent for a member. A bot result directly follows the command it answered — credit it to that member, not automatically to the Owner or the current speaker:\n${lines.join('\n')}\n]` : '';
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

async function handleNexus(sock, msg, args, mellow) {
  const sub = (args[0] || '').toLowerCase();

  // Memory (viewing/forgetting facts, resetting this chat's context) is the
  // owner's — sudo'd members get a friendly wall, not his private notes.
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
    return reply(sock, msg,
      `⚡ *NEXUS* — your assistant brain. Talk to me normally, no prefix needed. ` +
      `Reminders, notes, music, stickers, group admin — just say what you need.\n\n` +
      `*${PREFIX()}menu* for the full command list · *${PREFIX()}nexus memory* · *${PREFIX()}nexus reset*`);
  }
  if (!nexusReady()) {
    return reply(sock, msg, '⚡ NEXUS needs a *GEMINI_API_KEY* in config.env (free at aistudio.google.com — several comma-separated keys spread the rate limit), then restart.');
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
    const { text: answer } = await askNexus(prompt, { sock, msg, mellow, chatId, isGroup: chatId.endsWith('@g.us'), mentions, speaker, image, userText: text });
    // A media/GIF/sticker command already posted the actual reply. If the model
    // had nothing genuine to add, stay silent instead of sending a receipt.
    if (!answer) return;
    const out = `⚡ ${answer}`;
    return reply(sock, msg, { text: out, mentions: await resolveMentions(sock, chatId, out, mentions) });
  } catch (err) {
    console.error('[RF] nexus failed:', err);
    return reply(sock, msg, err.message?.startsWith('⚡')
      ? err.message
      : '⚡ NEXUS hit an error — try again in a moment, or check the GEMINI_API_KEY/model.');
  }
}

export const commands = [
  { name: 'nexus', aliases: ['nx'], execute: handleNexus },
];
