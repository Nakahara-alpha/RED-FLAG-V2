import fs from "fs/promises";
import { isSudo, refreshSudoCache, loadSudoUsers } from "../lib/sudo.js";
import normaliseJidToPN from "../lib/normaliseJidToPN.js";

export default {
  name: "setsudo",
  description: "Add sudo user",
  category: "Sudo",
  usage: "Reply to a user, mention them, or use `setsudo <number>`.",
  aliases: ["addsudo", "sudoadd", "addsudouser", "asudo"],
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const { ctxInfo, chatID, botID } = mellow;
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
        text: "Reply to a user or mention one, or use `setsudo <number>`.",
      });
      return;
    }
    if (targetJid === botID) {
      await sock.sendMessage(chatID, {
        text: "You can't add bot as sudo.",
      });
      return;
    }

    // RED FLAG — store BOTH address forms when resolvable (phone number + @lid):
    // groups address members by LID as often as by number, and sudo checks must
    // match whichever form the message arrives with. LID digits are never used
    // as a phone number.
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

    if ([...forms].some((f) => isSudo(f))) {
      await sock.sendMessage(chatID, {
        text: "User is already sudo.",
      });
      return;
    }

    for (const f of forms) if (!sudoUsers.includes(f)) sudoUsers.push(f);
    await fs.writeFile(sudoPath, JSON.stringify(sudoUsers));
    await refreshSudoCache();
    await sock.sendMessage(chatID, { text: `${targetJid} is now sudo` });
  },
};
