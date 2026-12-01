import { viewOnceInfo, commandContext, formatRevealedText } from "../rf/lib/viewonce.js";
import { quotedViewOnceText } from "../rf/commands/viewonce.js";

export default {
  name: "vv",
  description: "Reveal a quoted view-once (photo, video, voice note or text)",
  category: "Media",
  usage: "Reply to a view-once message with .vv || .vv me (to send to yourself)",
  execute: async (sock, msg, args, mellow = {}) => {
    const { chatID, quotedMessage, botID } = mellow;
    try {
      if (!quotedMessage) {
        return sock.sendMessage(chatID, {
          text: "Reply to a view-once message with .vv",
        });
      }
      // RED FLAG patch (3): view-once TEXT (WhatsApp, Nov 2026). Quoted copies
      // often arrive with the text withheld, so fall back to the live cache.
      const voInfo = viewOnceInfo(quotedMessage);
      if (voInfo.kind === "text" || voInfo.empty) {
        const stanzaId = commandContext(msg)?.stanzaId;
        const got = quotedViewOnceText(quotedMessage, stanzaId);
        if (!got.ok) {
          return sock.sendMessage(chatID, {
            text: got.reason === "withheld"
              ? "👁️ WhatsApp hid that view-once text from the bot, and it wasn't received live, so it can't be revealed. Turn on .antivo to catch the next ones as they arrive."
              : "Quoted message is not a view-once message.",
          });
        }
        const revealed = formatRevealedText(got.text);
        return sock.sendMessage(args[0] === "me" ? botID : chatID, { text: revealed });
      }

      let actualMessage = quotedMessage;

      // RED FLAG patch (1): remember whether WhatsApp wrapped it as a view-once.
      // The wrapper itself is proof of view-once — the inner flag can be absent
      // on some client versions.
      const wrapped = Boolean(
        quotedMessage?.viewOnceMessage?.message ||
        quotedMessage?.viewOnceMessageV2?.message ||
        quotedMessage?.viewOnceMessageV2Extension?.message
      );

      if (quotedMessage?.viewOnceMessage?.message) {
        actualMessage = quotedMessage.viewOnceMessage.message;
      } else if (quotedMessage?.viewOnceMessageV2?.message) {
        actualMessage = quotedMessage.viewOnceMessageV2.message;
      } else if (quotedMessage?.viewOnceMessageV2Extension?.message) {
        actualMessage = quotedMessage.viewOnceMessageV2Extension.message;
      }

      // RED FLAG patch (2): find the media by known key. Object.keys()[0] could
      // be a non-media field (e.g. messageContextInfo), which made this command
      // say "not a view-once" on a perfectly good view-once.
      const MEDIA_KEYS = ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"];
      const mediaType = MEDIA_KEYS.find((k) => actualMessage[k]);
      const media = mediaType ? actualMessage[mediaType] : null;

      if (!media || (!media.viewOnce && !wrapped)) {
        return sock.sendMessage(chatID, {
          text: "Quoted message is not a view-once message.",
        });
      }

      const { downloadContentFromMessage } = await import("@whiskeysockets/baileys");

      const type = mediaType.replace("Message", "").toLowerCase();

      const stream = await downloadContentFromMessage(media, type);

      let buffer = Buffer.from([]);
      for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
      }

      const sendObject = {};

      if (type === "image") {
        sendObject.image = buffer;
        sendObject.caption = media.caption || "";
      } else if (type === "video") {
        sendObject.video = buffer;
        sendObject.caption = media.caption || "";
      } else if (type === "audio") {
        sendObject.audio = buffer;
        sendObject.mimetype = media.mimetype || "audio/ogg; codecs=opus";
        sendObject.ptt = media.ptt || false;
      } else {
        sendObject.document = buffer;
        sendObject.fileName = "file";
      }
      if (args[0] === "me") {
        return await sock.sendMessage(botID, sendObject);
      }
      await sock.sendMessage(chatID, sendObject);
    } catch (err) {
      console.error("vv error:", err);
      sock.sendMessage(chatID, {
        text: "❌ Failed to reveal view-once.",
      });
    }
  },
};
