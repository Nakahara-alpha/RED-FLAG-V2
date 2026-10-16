import { commands } from "../rf/commands/chat-tools.js";
const _c = commands.find((c) => c.name === "remind");
export default {
  name: "remind",
  aliases: [],
  description: "RED FLAG remind",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
