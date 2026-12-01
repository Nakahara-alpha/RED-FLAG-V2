import { commands } from "../rf/commands/asticker.js";
const _c = commands.find((c) => c.name === "asticker");
export default {
  name: "asticker",
  aliases: ["astick", "astik", "soundsticker", "ssticker"],
  description: "Sound sticker: video with sound → sticker, or add a saved sound to any sticker/image",
  usage: "reply to a video · reply to a voice note then to a sticker/image · asticker 1:05 · asticker clear",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
