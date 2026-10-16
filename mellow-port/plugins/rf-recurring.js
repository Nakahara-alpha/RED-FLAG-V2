import { commands } from "../rf/commands/productivity.js";
const _c = commands.find((c) => c.name === "recurring");
export default {
  name: "recurring",
  aliases: [],
  description: "RED FLAG recurring",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
