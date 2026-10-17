import { readData, writeData, isJid } from "../lib/index.js";
import { explicitLog, print } from "../lib/log.js";
import store from "../lib/store.js";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// The bot's own phone-number jid, safely. sock.user.id can arrive as
// "234…:12@s.whatsapp.net" (device suffix) or with a @lid form — the old
// `split(":")[0] + "@s.whatsapp.net"` produced a MALFORMED jid
// ("234…@s.whatsapp.net@s.whatsapp.net") whenever there was no colon, and
// jidDecode crashed relayMessage ("Cannot destructure 'user' of undefined"),
// silently losing every deleted message.
function selfPn(sock) {
  const id = String(sock?.user?.id || "");
  if (!id.includes("@s.whatsapp.net")) return "";
  return id.split("@")[0].split(":")[0];
}

// A destination jid from a config value: "me", a full jid, or a bare number.
async function resolveDestJid(action, sock) {
  if (action === "me") {
    const num = selfPn(sock) || (process.env.OWNER_NUMBER || "").split(",")[0].trim().split("@")[0].split(":")[0];
    return num ? `${num}@s.whatsapp.net` : null;
  }
  const s = String(action);
  if (/^\d{7,15}$/.test(s)) return `${s}@s.whatsapp.net`;
  if (await isJid(s)) return s;          // NOTE: isJid is async — the missing await was another bug here
  return null;
}

export const handleMessageRevocation = async (sock, message) => {
  try {
    const antideleteConfig = await readData(path.join(__dirname, "../data/antidelete.json"));
    const action = Array.isArray(antideleteConfig) ? antideleteConfig[0] : antideleteConfig?.action;
    if (!action || action === "off") {
      return;
    }
    const msgID = message.message.protocolMessage.key.id;
    explicitLog(`Message with ID ${msgID} has been revoked.`);
    const original = await store.getMessage(msgID);
    if (!original) {
      explicitLog(`Original message with ID ${msgID} not found in the database.`);
      return;
    }
    // Never call sendMessage with an undefined/malformed jid (that crashed the old
    // code and the deleted message was simply lost). Last resort: the chat it came from.
    const jid = (await resolveDestJid(action, sock)) || original?.key?.remoteJid || null;
    if (!jid) {
      print("error", `No destination for revoked message ${msgID} — nothing sent.`);
      return;
    }
    if (original.mediaType === "image") {
      const media = await store.getMedia(original);
      if (!media) {
        print("error", `Media for message ID ${msgID} not found.`);
        return;
      }
      await sock.sendMessage(
        jid,
        {
          image: media,
          caption: original.content || "",
        },
        { quoted: original },
      );
    } else if (original.mediaType === "video") {
      const media = await store.getMedia(original);
      if (!media) {
        print("error", `Media for message ID ${msgID} not found.`);
        return;
      }
      await sock.sendMessage(
        jid,
        {
          video: media,
          caption: original.content || "",
        },
        { quoted: original },
      );
    } else if (original.mediaType === "sticker") {
      const media = await store.getMedia(original);
      if (!media) {
        print("error", `Media for message ID ${msgID} not found.`);
        return;
      }
      await sock.sendMessage(
        jid,
        {
          sticker: media,
        },
        { quoted: original },
      );
    } else if (original.mediaType === "document") {
      const media = await store.getMedia(original);
      if (!media) {
        print("error", `Media for message ID ${msgID} not found.`);
        return;
      }
      await sock.sendMessage(
        jid,
        {
          document: media,
          caption: original.content || "",
          fileName: original.fileName,
          mimetype: original.mimeType,
        },
        { quoted: original },
      );
    } else if (original.mediaType === "audio") {
      const media = await store.getMedia(original);
      if (!media) {
        print("error", `Media for message ID ${msgID} not found.`);
        return;
      }
      await sock.sendMessage(
        jid,
        {
          audio: media,
          caption: original.content || "",
          ptt: original.audioPtt || false,
        },
        { quoted: original },
      );
    } else {
      await sock.sendMessage(
        jid,
        {
          text: original.content || "",
        },
        { quoted: original },
      );
    }
  } catch (error) {
    console.error("Error handling message revocation:", error);
  }
};

export default {
  name: "antidelete",
  description: "Prevents message deletion and notifies the user.",
  category: "utility",
  usage: "antidelete <me|jid|off>",
  aliases: ["antidel", "adel"],
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const { chatID } = mellow;
    const action = args[0];
    if (!action) {
      return sock.sendMessage(chatID, {
        text: "Please provide an action: me, jid, or off.\nExample: .antidelete me",
      });
    }
    if (action === "me") {
      await writeData([action], path.join(__dirname, "../data/antidelete.json"));
      return sock.sendMessage(chatID, {
        text: "Deleted messages will be sent to you.",
      });
    } else if (action === "off") {
      await writeData([action], path.join(__dirname, "../data/antidelete.json"));
      return sock.sendMessage(chatID, {
        text: "Antidelete feature has been turned off.",
      });
    } else if (/^\d{7,15}$/.test(action) || (await isJid(action))) {
      const stored = /^\d{7,15}$/.test(action) ? `${action}@s.whatsapp.net` : action;
      await writeData([stored], path.join(__dirname, "../data/antidelete.json"));
      return sock.sendMessage(chatID, {
        text: "Deleted messages will be sent to the specified JID.",
      });
    } else {
      return sock.sendMessage(chatID, {
        text: "Invalid action. Please use: me, jid, or off.",
      });
    }
  },
};
