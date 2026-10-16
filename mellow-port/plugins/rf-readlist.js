import { commands } from "../rf/commands/stash.js";
const _c = commands.find((c) => c.name === "readlist");
export default {
  name: "readlist",
  aliases: [],
  description: "RED FLAG readlist",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
