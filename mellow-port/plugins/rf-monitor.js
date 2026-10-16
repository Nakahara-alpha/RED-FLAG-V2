import { commands } from "../rf/commands/trackers.js";
const _c = commands.find((c) => c.name === "monitor");
export default {
  name: "monitor",
  aliases: ["monitors"],
  description: "RED FLAG monitor",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
