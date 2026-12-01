import { commands } from "../rf/commands/viewonce.js";
const _c = commands.find((c) => c.name === "vo");
export default {
  name: "vo",
  aliases: ["votext", "once"],
  description: "Send a view-once text (new WhatsApp feature)",
  usage: "vo <text> · reply to a text with vo · vo to <number> <text>",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
