import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "cgpa");
export default {
  name: "cgpa",
  aliases: [],
  description: "RED FLAG cgpa",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
