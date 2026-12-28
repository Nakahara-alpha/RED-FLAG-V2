import { handleTake } from "../rf/commands/take.js";
export default {
  name: "take",
  description: "Resend a sticker under the bot's name, or a name you type",
  usage: "reply to a sticker · take Name Author · take Any name, Any author",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => handleTake(sock, msg, args, mellow),
};
