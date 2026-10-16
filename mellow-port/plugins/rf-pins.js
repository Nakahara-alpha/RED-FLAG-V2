import { commands } from "../rf/commands/pins.js";
const _c = commands.find((c) => c.name === "pins");
export default {
  name: "pins",
  aliases: [],
  description: "RED FLAG pins",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
