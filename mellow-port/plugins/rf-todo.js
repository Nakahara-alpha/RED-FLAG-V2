import { commands } from "../rf/commands/productivity.js";
const _c = commands.find((c) => c.name === "todo");
export default {
  name: "todo",
  aliases: ["todos"],
  description: "RED FLAG todo",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
