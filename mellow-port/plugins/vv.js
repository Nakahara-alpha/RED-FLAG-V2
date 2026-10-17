export default {
  name: "vv",
  description: "Reveal a quoted view-once media",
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
