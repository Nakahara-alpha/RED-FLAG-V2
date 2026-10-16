import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "anime");
export default {
  name: "anime",
  aliases: ["airdate"],
  description: "RED FLAG anime",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
