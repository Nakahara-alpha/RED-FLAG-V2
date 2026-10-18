import { readData, writeData, isJid } from "../lib/index.js";
import { explicitLog, print } from "../lib/log.js";
import store from "../lib/store.js";
import { fmtDT, groupMeta, jidNum, resolvePhoneJid } from "../rf/lib/helpers.js";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const configFile = () => path.join(__dirname, "../data/antidelete.json");

// The bot's own phone-number jid, safely. sock.user.id can arrive as
// "234…:12@s.whatsapp.net" (device suffix) or as a @lid form on newer Baileys.
// The original `split(":")[0] + "@s.whatsapp.net"` built MALFORMED jids
// ("234…@s.whatsapp.net@s.whatsapp.net") whenever there was no colon — jidDecode
// then crashed relayMessage and EVERY deletion was silently lost.
function selfPn(sock) {
  const id = String(sock?.user?.id || "");
  if (!id.includes("@s.whatsapp.net")) return "";
  return id.split("@")[0].split(":")[0].replace(/\D/g, "") || "";
}

// Configured owner number (the account the bot runs on). Preferred for "me" —
// safer than sock.user.id, which can be a @lid under newer Baileys.
function ownerPn() {
  const first = String(process.env.OWNER_NUMBER || "").split(",")[0] || "";
  const m = first.match(/\d{7,15}/);
  return m ? m[0] : "";
}

async function readAction() {
  const cfg = await readData(configFile());
  const action = Array.isArray(cfg) ? cfg[0] : cfg?.action;
  return typeof action === "string" && action ? action : null;
}

// "me" → the owner's own number ("message yourself"). Bare numbers and full jids
// pass through. isJid is ASYNC — the original called it without await, so the
// returned Promise was always truthy and ANY config value passed as a "valid jid".
async function resolveDestJid(action, sock) {
  if (action === "me") {
    const num = ownerPn() || selfPn(sock);
    return num ? `${num}@s.whatsapp.net` : null;
  }
  const s = String(action);
  if (/^\d{7,15}$/.test(s)) return `${s}@s.whatsapp.net`;
  if (await isJid(s)) return s;
  return null;
}

// Media is saved to disk when the message arrives — but those downloads DO fail
// sometimes ("fetch failed / ETIMEDOUT" in the logs) and the old store dropped the
// entire message when that happened. If the file is gone, re-download from
// WhatsApp right now using the stored message proto (media stays on the CDN).
async function fetchMedia(original) {
  const media = await store.getMedia(original);
  if (media) return media;
  const node = original?.message?.imageMessage || original?.message?.videoMessage ||
    original?.message?.stickerMessage || original?.message?.documentMessage ||
    original?.message?.audioMessage;
  if (!node || !original.mediaType) return null;
  try {
    const stream = await downloadContentFromMessage(node, original.mediaType);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    return buf.length ? buf : null;
  } catch (err) {
    print("error", `antidelete: media re-download failed for ${original?.key?.id}: ${err.message}`);
    return null;
  }
}

// ── details block ("🗑️ *Anti-delete*" announcements) ──────────────────────────
// Every forward says WHO sent it, WHERE, and WHEN it was sent vs deleted (WAT
// via fmtDT). The number is recovered from the key's @s.whatsapp.net alternative
// (or the LID↔PN mapping) since groups are increasingly LID-addressed.
async function senderNumber(original, sock) {
  const k = original?.key || {};
  if (k.fromMe) return ownerPn() || selfPn(sock) || "";
  const cands = [k.participantAlt, k.participant, k.remoteJidAlt, k.remoteJid]
    .filter((j) => typeof j === "string" && !j.endsWith("@g.us") && !j.endsWith("@newsletter"));
  let jid = cands.find((j) => j.endsWith("@s.whatsapp.net")) || cands.find((j) => j.endsWith("@lid")) || cands[0] || "";
  if (jid.endsWith("@lid")) jid = await resolvePhoneJid(sock, jid);
  // Never print LID digits as a phone number — only a real PN jid counts.
  if (!jid.endsWith("@s.whatsapp.net")) return "";
  const n = jidNum(jid);
  return /^\d{7,15}$/.test(n) ? n : "";
}

// messageTimestamp arrives as seconds, milliseconds, or a protobuf Long.
function sentMs(original) {
  const t = original?.messageTimestamp;
  const sec = Number(t?.low ?? t ?? 0);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  return sec > 1e12 ? sec : sec * 1000;
}

async function detailsHeader(original, sock) {
  const num = await senderNumber(original, sock);
  const name = String(original?.pushName || "").trim();
  const who = num ? (name ? `${name} (+${num})` : `+${num}`) : (name || "unknown");
  const chat = String(original?.key?.remoteJid || "");
  let place = "DM";
  if (chat.endsWith("@g.us")) {
    let subject = "";
    try { subject = (await groupMeta(sock, chat))?.subject || ""; } catch { /* label degrades gracefully */ }
    place = subject ? `group "${subject}"` : "group";
  } else if (chat.endsWith("@s.whatsapp.net")) {
    const n = jidNum(chat);
    place = /^\d{7,15}$/.test(n) ? `DM with +${n}` : "DM";
  }
  const sent = sentMs(original);
  const when = sent
    ? `sent ${fmtDT(sent)}, deleted ${fmtDT(Date.now())}`
    : `deleted ${fmtDT(Date.now())}`;
  return `🗑️ *Anti-delete*\n\n👤 ${who}\n📍 ${place}\n🕒 ${when}`;
}

// Captions can't carry everything — a long deleted post with media gets split
// (details, then media, then the text) instead of an oversized caption.
const CAPTION_BUDGET = 3400;

async function sendDeleted(sock, jid, original, msgID) {
  let media = null;
  if (["image", "video", "sticker", "document", "audio"].includes(original.mediaType)) {
    media = await fetchMedia(original);
  }
  const header = await detailsHeader(original, sock);
  const content = String(original.content || "");
  const quoted = content ? `${header}\n\n💬 ${content}` : header;
  const tooBig = quoted.length > CAPTION_BUDGET;
  try {
    if (original.mediaType === "image" && media) {
      if (!tooBig) {
        await sock.sendMessage(jid, { image: media, caption: quoted });
      } else {
        await sock.sendMessage(jid, { text: header });
        await sock.sendMessage(jid, { image: media });
        if (content) await sock.sendMessage(jid, { text: `💬 ${content}` });
      }
    } else if (original.mediaType === "video" && media) {
      if (!tooBig) {
        await sock.sendMessage(jid, { video: media, caption: quoted });
      } else {
        await sock.sendMessage(jid, { text: header });
        await sock.sendMessage(jid, { video: media });
        if (content) await sock.sendMessage(jid, { text: `💬 ${content}` });
      }
    } else if (original.mediaType === "document" && media) {
      if (!tooBig) {
        await sock.sendMessage(jid, {
          document: media,
          caption: quoted,
          fileName: original.fileName,
          mimetype: original.mimeType,
        });
      } else {
        await sock.sendMessage(jid, { text: header });
        await sock.sendMessage(jid, { document: media, fileName: original.fileName, mimetype: original.mimeType });
        if (content) await sock.sendMessage(jid, { text: `💬 ${content}` });
      }
    } else if (original.mediaType === "sticker" && media) {
      // Stickers and audio render no captions — details go first as their own message.
      await sock.sendMessage(jid, { text: quoted });
      await sock.sendMessage(jid, { sticker: media });
    } else if (original.mediaType === "audio" && media) {
      await sock.sendMessage(jid, { text: quoted });
      await sock.sendMessage(jid, { audio: media, ptt: original.audioPtt || false });
    } else if (content) {
      // Plain text — or a media message whose bytes couldn't be recovered.
      await sock.sendMessage(jid, { text: quoted });
    } else if (original.mediaType) {
      await sock.sendMessage(jid, { text: `${header}\n\n💬 _the deleted ${original.mediaType} couldn't be recovered_` });
    } else {
      return false;
    }
    explicitLog(`antidelete: forwarded deleted ${original.mediaType || "text"} (${msgID}) to ${jid}`);
    return true;
  } catch (err) {
    print("error", `antidelete: sending ${msgID} to ${jid} failed: ${err.message}`);
    return false;
  }
}

// Shared core. Mellow's handler calls this for member deletions that arrive live;
// rf/services/rfhooks.js calls it for the OWNER's own deletions and for sync
// events Mellow never dispatches. Never throws.
let lastOffLog = 0;
export async function forwardRevocation(sock, message) {
  try {
    const action = await readAction();
    if (!action || action === "off") {
      if (Date.now() - lastOffLog > 5 * 60 * 1000) {
        lastOffLog = Date.now();
        explicitLog("antidelete: OFF — run .antidelete me to enable.");
      }
      return;
    }
    const msgID = message?.message?.protocolMessage?.key?.id;
    if (!msgID) return;
    // WhatsApp STATUS posts (status@broadcast) are NOT chat messages — the owner
    // only wants real deletions forwarded, never deleted statuses. Check the
    // revocation key here…
    if (String(message?.message?.protocolMessage?.key?.remoteJid || "") === "status@broadcast") {
      explicitLog(`antidelete: ${msgID} was a status deletion — skipped.`);
      return;
    }
    const original = await store.getMessage(msgID);
    if (!original) {
      explicitLog(`antidelete: ${msgID} was deleted but isn't in the message store — nothing to forward.`);
      return;
    }
    // …and again on the stored copy's chat, for relay paths that rebuild the
    // revocation key (rfhooks sync events).
    if (String(original?.key?.remoteJid || "") === "status@broadcast") {
      explicitLog(`antidelete: ${msgID} is a status post — skipped.`);
      return;
    }
    // The owner's OWN deletions go to him alone, never back into the chat they
    // came from (re-posting a retracted message would be wrong).
    if (original?.key?.fromMe && action !== "me") {
      explicitLog(`antidelete: ${msgID} was one of the account's own messages — destination isn't "me", skipping.`);
      return;
    }
    const jid = (await resolveDestJid(action, sock)) || original?.key?.remoteJid || null;
    if (!jid) {
      print("error", `antidelete: no destination jid for deleted message ${msgID} — nothing sent.`);
      return;
    }
    await sendDeleted(sock, jid, original, msgID);
  } catch (error) {
    console.error("Error handling message revocation:", error);
  }
}

// Mellow's handler imports this exact name.
export const handleMessageRevocation = forwardRevocation;

export default {
  name: "antidelete",
  description: "Prevents message deletion and notifies the user.",
  category: "utility",
  usage: "antidelete <me|on|jid|off>",
  aliases: ["antidel", "adel"],
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const { chatID } = mellow;
    const action = (args[0] || "").toLowerCase();
    if (!action) {
      return sock.sendMessage(chatID, {
        text: "Please provide an action: me, jid, or off.\nExample: .antidelete me",
      });
    }
    if (action === "me" || action === "on") {
      await writeData(["me"], configFile());
      return sock.sendMessage(chatID, { text: "Deleted messages will be sent to you." });
    }
    if (action === "off") {
      await writeData(["off"], configFile());
      return sock.sendMessage(chatID, { text: "Antidelete feature has been turned off." });
    }
    if (/^\d{7,15}$/.test(action)) {
      await writeData([`${action}@s.whatsapp.net`], configFile());
      return sock.sendMessage(chatID, { text: "Deleted messages will be sent to the specified JID." });
    }
    if (await isJid(action)) { // awaited — the original bug called this without await
      await writeData([action], configFile());
      return sock.sendMessage(chatID, { text: "Deleted messages will be sent to the specified JID." });
    }
    return sock.sendMessage(chatID, {
      text: "Invalid action. Please use: me, jid, or off.",
    });
  },
};
