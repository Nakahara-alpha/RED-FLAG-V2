import { commandHandler } from "./command.js";
import { isSudo } from "../lib/sudo.js";
import { sudoBlocked } from "../rf/lib/sudo-guard.js";
import { isOwnerMsg } from "../rf/lib/helpers.js";
import config from "../config.js";
import { clearReact, reactToMessage } from "./index.js";
import { isEnabled } from "./perm.js";
import store from "./store.js";
import { handleMessageRevocation } from "../plugins/antidelete.js";
import { handleWelcomeEvent } from "../plugins/welcome.js";
import { handleGoodbyeEvent } from "../plugins/goodbye.js";
import { groupCache } from "./index.js";
import isEmoji from "is-emoji";
import p from "../package.json" with { type: "json" };
import { handleLinkDetection } from "../plugins/antilink.js";
import { handleStatusUpdates } from "../plugins/autostatus.js";

console.log("[RF] handler hotfix 10.25 active");

// Command-path diagnostics are useful when debugging delivery/permissions, but
// they turn every ignored group command into console noise. Set RF_DIAG=1 in
// config.env to bring the full [RF-IN]/[RF] command trace back.
const RF_DIAG = process.env.RF_DIAG === "1";

const emojiValue = process.env.REACT_EMOJI || config.reactEmoji || "";
let reactEmoji = Array.from(emojiValue)[0] || null;
if (!reactEmoji || !isEmoji(reactEmoji)) {
  reactEmoji = "✅";
}

// Self-chat commands sent from the owner's phone can arrive as an "append"
// upsert (the same bucket as history replay) instead of "notify". The stock
// handler drops every non-notify event, which makes the bot look online while
// silently ignoring every command typed in its own DM. Accept a recent append
// only when it is fromMe; old history and replayed messages stay dropped.
const processedCommandIds = new Set();

const isRecentAppend = (msg) => {
  const raw = Number(msg?.messageTimestamp?.low ?? msg?.messageTimestamp ?? 0);
  if (!raw) return false;
  const tsMs = raw > 1e12 ? raw : raw * 1000;
  return Date.now() - tsMs < 120000;
};

const handleMessage = async (sock, message) => {
  const { messages, type } = message;
  const msg = messages[0];
  if (RF_DIAG) {
    console.log(`[RF-DIAG] upsert type=${type} chat=${msg?.key?.remoteJid || "-"} fromMe=${msg?.key?.fromMe ?? "-"}`);
  }
  if (!msg || !msg.message) return;

  const msgID = msg.key.id;
  const fromMe = msg.key.fromMe;
  const appendText = (
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage?.caption ||
    msg.message?.videoMessage?.caption ||
    ""
  ).trim();
  const appendPrefixes = process.env.PREFIX
    ? String(process.env.PREFIX).split(",").map((p) => p.trim()).filter(Boolean)
    : config.prefix;
  const appendCommand =
    type === "append" &&
    fromMe &&
    isRecentAppend(msg) &&
    appendPrefixes.some((p) => appendText.startsWith(p));

  if (type !== "notify" && !appendCommand) {
    await store.saveMessage(msg).catch((err) => {
      console.log("Error in saving message:", err);
    });
    return;
  }
  try {
    await store.saveMessage(msg);
  } catch (error) {
    console.error("Error in saving message:", error);
  }

  const chatID = msg.key.remoteJid;
  const senderID = msg.key.participant || msg.key.remoteJid;
  // `sock.user.lid` is OPTIONAL in Baileys. If WhatsApp gives us a PN-only
  // session (or a reconnect omits the LID), the old direct `.split()` threw
  // before prefix parsing, so every incoming command died silently while the
  // connection banner and scheduler kept working. Fall back to sock.user.id.
  const rawBotId = sock?.user?.lid || sock?.user?.id || "";
  const botID = rawBotId
    ? `${String(rawBotId).split(":")[0].split("@")[0]}${String(rawBotId).includes("@lid") ? "@lid" : "@s.whatsapp.net"}`
    : chatID;
  const pushname = msg.pushName || "";
  const ctxInfo = msg.message?.extendedTextMessage?.contextInfo;
  const quotedMessage = ctxInfo?.quotedMessage;
  const quotedMessageText =
    quotedMessage?.conversation ||
    quotedMessage?.extendedTextMessage?.text ||
    quotedMessage?.imageMessage?.caption ||
    quotedMessage?.videoMessage?.caption ||
    "";
  const chatIDisGroup = chatID.endsWith("@g.us");
  const text =
    msg.message?.conversation ||
    msg.message?.extendedTextMessage?.text ||
    msg.message?.imageMessage?.caption ||
    msg.message?.videoMessage?.caption ||
    "";
  const messageText = text.trim();

  if (chatIDisGroup) {
    try {
      await handleLinkDetection(sock, chatID, senderID, messageText, msgID, botID);
    } catch (e) {
      console.error("[RF] antilink check failed:", e.message);
    }
  }

  if (msg.message.protocolMessage?.type === 0) {
    if (fromMe) return;
    await handleMessageRevocation(sock, msg, botID);
    return;
  }
  if (chatID === "status@broadcast") {
    if (fromMe) return;
    await handleStatusUpdates(sock, msg);
  }
  const prefix = process.env.PREFIX ? process.env.PREFIX.split(",") : config.prefix;
  const usedPrefix = prefix.find((p) => messageText.startsWith(p));

  if (!messageText) {
    return;
  }

  const mellow = {
    fromMe,
    quotedMessage,
    quotedMessageText,
    chatID,
    senderID,
    botID,
    chatIDisGroup,
    ctxInfo,
    pushname,
  };

  if (usedPrefix) {
    const args = messageText.slice(usedPrefix.length).trim().split(/\s+/);
    const commandName = args.shift().toLowerCase();
    if (msgID && processedCommandIds.has(msgID)) {
      if (RF_DIAG) console.log(`[RF] duplicate command ${commandName} ignored (${msgID})`);
      return;
    }
    if (msgID) {
      processedCommandIds.add(msgID);
      if (processedCommandIds.size > 1000) {
        processedCommandIds.delete(processedCommandIds.values().next().value);
      }
    }
    const plugin = commandHandler.getCommand(commandName);
    if (RF_DIAG) console.log(`[RF] command ${usedPrefix}${commandName} from ${senderID}${fromMe ? " (fromMe)" : ""}${appendCommand ? " (append)" : ""}`);
    if (!plugin) {
      if (RF_DIAG) console.log(`[RF] no handler registered for "${commandName}"`);
      return;
    }
    const { command } = plugin;
    // RED FLAG: sudo.json may hold one address form while this chat uses the
    // other (@lid vs @s.whatsapp.net) — match across both so a real sudo is
    // never silently locked out of their helper powers.
    let isSudoUser = isSudo(senderID);
    if (!isSudoUser) {
      try {
        const lidMap = sock?.signalRepository?.lidMapping;
        if (String(senderID).endsWith("@lid") && lidMap?.getPNForLID) {
          const pn = await lidMap.getPNForLID(senderID);
          const digits = pn ? String(pn).split(":")[0] : "";
          const pnDigits = digits.includes("@") ? digits.split("@")[0] : digits;
          if (pnDigits && (isSudo(pn) || isSudo(digits) || isSudo(pnDigits) || isSudo(pnDigits + "@s.whatsapp.net"))) isSudoUser = true;
        } else if (!String(senderID).endsWith("@lid") && lidMap?.getLIDForPN) {
          const lid = await lidMap.getLIDForPN(senderID);
          const lidDigits = lid ? String(lid).split("@")[0].split(":")[0] : "";
          if (lidDigits && (isSudo(lid) || isSudo(lidDigits + "@lid"))) isSudoUser = true;
        }
      } catch { /* mapping unavailable — exact match only */ }
    }
    // The bot usually runs on the owner's own account, so fromMe is enough. But
    // a secondary OWNER_NUMBER (or a LID-addressed message) must also count, or
    // every command from that phone is silently dropped.
    let configuredOwner = false;
    try { configuredOwner = isOwnerMsg(msg, sock); } catch { /* never block commands */ }
    const isOwner = fromMe || isSudoUser || configuredOwner;
    // RED FLAG: sudo is a helper role, not a co-owner. Group-destructive moves
    // (kick/promote/mute/rename/…) and bot-security commands (setsudo, vars,
    // plugins, restart, block/unblock, …) stay with the real owner alone.
    if (isSudoUser && !fromMe && sudoBlocked(commandName, command.name)) {
      return sock.sendMessage(chatID, { text: "That one's owner-only." });
    }
    const isPublicAndEnabled = chatIDisGroup && isEnabled(chatID, commandName);
    if (RF_DIAG) console.log(`[RF] ${commandName}: owner=${isOwner} sudo=${isSudoUser} public=${isPublicAndEnabled}`);
    if (!isPublicAndEnabled && !isOwner) {
      if (RF_DIAG) console.log(`[RF] ignored ${commandName}: sender is not owner/sudo and public is off`);
      return;
    }
    await reactToMessage(sock, msg, reactEmoji);
    try {
      await command.execute(sock, msg, args, mellow);
    } catch (error) {
      console.log("Error handling message:", error);
      const botVersion = p.version;
      const errorMsg =
        `--- ERROR! ---` +
        `\n*Bot Version:* ${botVersion}` +
        `\n*Chat ID:* ${chatID}` +
        `\n*Error:* ${error.message}` +
        `\n*Report issues to:* the bot owner`;
      await sock.sendMessage(
        botID,
        {
          text: errorMsg,
        },
        { quoted: msg },
      );
      if (chatID !== botID) {
        await sock.sendMessage(chatID, {
          text: "An error occurred while processing your command.",
        });
      }
    } finally {
      await clearReact(sock, msg);
    }
  }
};

const handleGroupUpdate = async (sock, update) => {
  const { id, action, participants } = update;
  groupCache.delete(id);
  switch (action) {
    case "add":
      await handleWelcomeEvent(sock, id, participants);
      break;
    case "remove":
      await handleGoodbyeEvent(sock, id, participants);
      break;
    case "promote":
      console.log(`Participants promoted in group ${id}:`, participants);
      break;
    case "demote":
      console.log(`Participants demoted in group ${id}:`, participants);
      break;
    default:
      console.log(`Unhandled group update action: ${action}`);
  }
};

export { handleMessage, handleGroupUpdate, handleStatusUpdates };
