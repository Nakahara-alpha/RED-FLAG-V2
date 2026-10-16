import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "airing");
export default {
  name: "airing",
  aliases: [],
  description: "RED FLAG airing",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
