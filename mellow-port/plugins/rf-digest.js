import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "digest");
export default {
  name: "digest",
  aliases: [],
  description: "RED FLAG digest",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
