import { commands } from "../rf/commands/pins.js";
const _c = commands.find((c) => c.name === "pin");
export default {
  name: "pin",
  aliases: [],
  description: "RED FLAG pin",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
