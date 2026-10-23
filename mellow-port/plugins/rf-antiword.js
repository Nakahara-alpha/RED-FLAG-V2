import { commands } from "../rf/commands/antiword.js";
const _c = commands.find((c) => c.name === "antiword");
export default {
  name: "antiword",
  aliases: ["bannedword", "banword"],
  description: "Group banned-word filter",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
