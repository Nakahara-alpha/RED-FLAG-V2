import { commands } from "../rf/commands/stash.js";
const _c = commands.find((c) => c.name === "readdel");
export default {
  name: "readdel",
  aliases: [],
  description: "RED FLAG readdel",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
