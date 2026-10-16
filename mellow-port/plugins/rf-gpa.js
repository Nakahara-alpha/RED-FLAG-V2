import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "gpa");
export default {
  name: "gpa",
  aliases: [],
  description: "RED FLAG gpa",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
