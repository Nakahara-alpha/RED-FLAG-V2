import { commands } from "../rf/commands/chat-tools.js";
const _c = commands.find((c) => c.name === "schedule");
export default {
  name: "schedule",
  aliases: [],
  description: "RED FLAG schedule",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
