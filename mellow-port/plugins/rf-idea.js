import { commands } from "../rf/commands/productivity.js";
const _c = commands.find((c) => c.name === "idea");
export default {
  name: "idea",
  aliases: [],
  description: "RED FLAG idea",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
