import { commands } from "../rf/commands/viewonce.js";
const _c = commands.find((c) => c.name === "antivo");
export default {
  name: "antivo",
  aliases: ["antiviewonce", "avo"],
  description: "Auto-save view-once texts/media to your DM",
  usage: "antivo on|off · antivo global on|off · antivo mode all|text",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
