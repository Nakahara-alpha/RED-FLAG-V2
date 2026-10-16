import { commands } from "../rf/commands/productivity.js";
const _c = commands.find((c) => c.name === "every");
export default {
  name: "every",
  aliases: [],
  description: "RED FLAG every",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
