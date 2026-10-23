import { commands } from "../rf/commands/group-admin.js";
const _c = commands.find((c) => c.name === "everyone");
export default {
  name: "everyone",
  aliases: ["tagall"],
  description: "RED FLAG everyone",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
