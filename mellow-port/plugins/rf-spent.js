import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "spent");
export default {
  name: "spent",
  aliases: [],
  description: "RED FLAG spent",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
