import { refreshSudoCache, loadSudoUsers } from "../lib/sudo.js";
import fs from "fs/promises";
import normaliseJidToPN from "../lib/normaliseJidToPN.js";

export default {
  name: "delsudo",
  description: "Remove a user from sudo",
  category: "Sudo",
  usage: "Reply to a user, mention them, or use `delsudo <number>`.",
  aliases: ["removesudo", "unsudo", "dsudo"],
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const { chatID, ctxInfo } = mellow;
    const sudoPath = "./data/sudo.json";
    const sudoUsers = await loadSudoUsers();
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
        text: "Reply to a user or mention one, or use `delsudo <number>`.",
      });
      return;
    }

    // RED FLAG: sudo.json may hold either address form — remove ALL forms of
    // this person so a leftover @lid (or PN) entry can't keep their powers.
    const forms = new Set();
    try {
      if (String(targetJid).endsWith("@lid")) {
        forms.add(targetJid);
        const pn = await normaliseJidToPN(sock, targetJid);
        if (pn) forms.add(pn.endsWith("@s.whatsapp.net") ? pn : pn + "@s.whatsapp.net");
      } else {
        forms.add(targetJid);
        const lidMap = sock?.signalRepository?.lidMapping;
        if (lidMap?.getLIDForPN) {
          const lid = await lidMap.getLIDForPN(targetJid);
          const lidDigits = lid ? String(lid).split("@")[0].split(":")[0] : "";
          if (lidDigits) forms.add(lidDigits + "@lid");
        }
      }
    } catch { forms.add(targetJid); }

    let removed = 0;
    for (const f of forms) {
      const index = sudoUsers.indexOf(f);
      if (index !== -1) { sudoUsers.splice(index, 1); removed++; }
    }
    if (!removed) {
      await sock.sendMessage(chatID, {
        text: "User is not sudo.",
      });
      return;
    }
    await fs.writeFile(sudoPath, JSON.stringify(sudoUsers));
    await refreshSudoCache();
    await sock.sendMessage(chatID, { text: `${targetJid} is no longer sudo` });
  },
};
