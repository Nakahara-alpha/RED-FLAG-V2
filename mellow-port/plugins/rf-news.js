import { commands } from "../rf/commands/news.js";
const _c = commands.find((c) => c.name === "news");
export default {
  name: "news",
  aliases: ["headlines"],
  description: "RED FLAG news",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
