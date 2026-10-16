import { commands } from "../rf/commands/trackers.js";
const _c = commands.find((c) => c.name === "bday");
export default {
  name: "bday",
  aliases: ["birthday","bdays"],
  description: "RED FLAG bday",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
