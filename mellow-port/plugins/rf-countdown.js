import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "countdown");
export default {
  name: "countdown",
  aliases: [],
  description: "RED FLAG countdown",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
