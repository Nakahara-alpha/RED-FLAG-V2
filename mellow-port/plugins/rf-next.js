import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "next");
export default {
  name: "next",
  aliases: [],
  description: "RED FLAG next",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
