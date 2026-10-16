import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "today");
export default {
  name: "today",
  aliases: [],
  description: "RED FLAG today",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
