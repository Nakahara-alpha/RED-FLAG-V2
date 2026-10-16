import { commands } from "../rf/commands/stash.js";
const _c = commands.find((c) => c.name === "read");
export default {
  name: "read",
  aliases: [],
  description: "RED FLAG read",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
