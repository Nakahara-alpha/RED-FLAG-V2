import { commands } from "../rf/commands/nexus.js";
const _c = commands.find((c) => c.name === "nexus");
export default {
  name: "nexus",
  aliases: ["nx"],
  description: "RED FLAG nexus",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
