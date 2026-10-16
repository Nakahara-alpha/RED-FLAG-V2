import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "habit");
export default {
  name: "habit",
  aliases: ["habits"],
  description: "RED FLAG habit",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
