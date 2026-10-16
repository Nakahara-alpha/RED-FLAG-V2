import { commands } from "../rf/commands/chat-tools.js";
const _c = commands.find((c) => c.name === "unschedule");
export default {
  name: "unschedule",
  aliases: [],
  description: "RED FLAG unschedule",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
