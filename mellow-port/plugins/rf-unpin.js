import { commands } from "../rf/commands/pins.js";
const _c = commands.find((c) => c.name === "unpin");
export default {
  name: "unpin",
  aliases: [],
  description: "RED FLAG unpin",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
