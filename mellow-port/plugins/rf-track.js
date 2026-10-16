import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "track");
export default {
  name: "track",
  aliases: ["follow"],
  description: "RED FLAG track",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
