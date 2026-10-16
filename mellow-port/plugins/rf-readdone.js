import { commands } from "../rf/commands/stash.js";
const _c = commands.find((c) => c.name === "readdone");
export default {
  name: "readdone",
  aliases: [],
  description: "RED FLAG readdone",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
