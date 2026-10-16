import { commands } from "../rf/commands/pins.js";
const _c = commands.find((c) => c.name === "findpin");
export default {
  name: "findpin",
  aliases: [],
  description: "RED FLAG findpin",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
