import { commands } from "../rf/commands/sticker.js";
const _c = commands.find((c) => c.name === "nsticker");
export default {
  name: "nsticker",
  aliases: ["nstick", "stickerfull", "sfull", "nocrop", "n"],
  description: "No-crop sticker (keeps the whole image)",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
