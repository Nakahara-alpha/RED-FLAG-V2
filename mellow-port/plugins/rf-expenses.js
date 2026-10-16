import { commands } from "../rf/commands/daily.js";
const _c = commands.find((c) => c.name === "expenses");
export default {
  name: "expenses",
  aliases: [],
  description: "RED FLAG expenses",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
