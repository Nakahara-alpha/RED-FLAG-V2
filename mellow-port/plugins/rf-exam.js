import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "exam");
export default {
  name: "exam",
  aliases: [],
  description: "RED FLAG exam",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
