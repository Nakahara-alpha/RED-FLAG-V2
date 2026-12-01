import { viewOnceInfo, commandContext, formatRevealedText } from "../rf/lib/viewonce.js";
import { quotedViewOnceText, resolveViewOnceMedia, revealFailureText } from "../rf/commands/viewonce.js";
import { mediaPayload } from "../rf/lib/viewonce.js";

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
      const stanzaId = commandContext(msg)?.stanzaId;
      // A fully stripped quote may still be a photo/video we saved on arrival.
      const savedMedia = voInfo.empty ? await resolveViewOnceMedia(quotedMessage, stanzaId) : null;
      if (savedMedia?.ok) {
        const payload = mediaPayload(savedMedia.kind, savedMedia.buffer, savedMedia.node);
        if (payload) return sock.sendMessage(args[0] === "me" ? botID : chatID, payload);
      }
      if (voInfo.kind === "text" || voInfo.empty) {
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

      // RED FLAG patch (4): newer WhatsApp strips the media key from the quoted
      // copy and deletes opened view-once media, so reveal in layers: the copy
      // saved when it arrived → the quoted copy → the stored original.
      const got = await resolveViewOnceMedia(quotedMessage, stanzaId);
      if (!got.ok) {
        if (got.reason !== "not-view-once") console.error(`[RF-VV] .vv failed (${got.reason}): ${got.detail}`);
        return sock.sendMessage(chatID, { text: revealFailureText(got.reason) });
      }
      const sendObject = mediaPayload(got.kind, got.buffer, got.node);
      if (!sendObject) return sock.sendMessage(chatID, { text: "Quoted message is not a view-once message." });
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
