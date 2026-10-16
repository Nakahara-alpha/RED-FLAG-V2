import { commands } from "../rf/commands/stash.js";
const _c = commands.find((c) => c.name === "later");
export default {
  name: "later",
  aliases: [],
  description: "RED FLAG later",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
