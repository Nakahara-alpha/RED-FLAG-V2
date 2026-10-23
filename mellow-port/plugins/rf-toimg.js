import { commands } from "../rf/commands/toimg.js";
const _c = commands.find((c) => c.name === "toimg");
export default {
  name: "toimg",
  aliases: ["toimage", "stickerimg"],
  description: "Convert a replied sticker to an image",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
