import { commands } from "../rf/commands/productivity.js";
const _c = commands.find((c) => c.name === "ideas");
export default {
  name: "ideas",
  aliases: [],
  description: "RED FLAG ideas",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
