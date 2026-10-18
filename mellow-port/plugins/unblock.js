import normaliseJidToPN from "../lib/normaliseJidToPN.js";

export default {
  name: "unblock",
  description: "unblock a user on WhatsApp",
  category: "Owner",
  usage: "Reply to a user, mention them, or use `.unblock <number>`.",
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const { chatID, ctxInfo } = mellow;
    let targetJid;
    if (ctxInfo?.participant) {
      targetJid = ctxInfo.participant;
    } else if (ctxInfo?.mentionedJid?.length) {
      targetJid = ctxInfo.mentionedJid[0];
    } else if (args[0]) {
      const num = args[0].replace(/\D/g, "");
      if (!num) {
        await sock.sendMessage(chatID, {
          text: "Provide a valid number.",
        });
        return;
      }
      targetJid = num + "@s.whatsapp.net";
    } else {
      await sock.sendMessage(chatID, {
        text: "Reply to a user or mention one, or use `.unblock <number>`.",
      });
      return;
    }

    // RED FLAG: resolve @lid mentions to the real phone-number jid before
    // touching block state — WhatsApp blocks unblock by phone address.
    try {
      const pn = await normaliseJidToPN(sock, targetJid);
      if (pn) targetJid = pn.endsWith("@s.whatsapp.net") ? pn : pn + "@s.whatsapp.net";
    } catch { /* keep the original jid */ }
    if (!String(targetJid).endsWith("@s.whatsapp.net")) {
      await sock.sendMessage(chatID, {
        text: "Couldn't resolve that contact to a phone number — reply to their message or give me their number.",
      });
      return;
    }

    try {
      await sock.updateBlockStatus(targetJid, "unblock");
      await sock.sendMessage(chatID, {
        text: `Unblocked`,
      });
    } catch (err) {
      console.error("block error:", err);
      await sock.sendMessage(chatID, {
        text: "Failed to unblock user.",
      });
    }
  },
};
