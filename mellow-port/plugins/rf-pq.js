import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "pq");
export default {
  name: "pq",
  aliases: [],
  description: "RED FLAG pq",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
