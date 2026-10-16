import { commands } from "../rf/commands/chat-tools.js";
const _c = commands.find((c) => c.name === "remindme");
export default {
  name: "remindme",
  aliases: [],
  description: "RED FLAG remindme",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
