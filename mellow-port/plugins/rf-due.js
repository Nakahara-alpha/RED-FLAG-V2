import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "due");
export default {
  name: "due",
  aliases: [],
  description: "RED FLAG due",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
