import { handleTake } from "../rf/commands/take.js";

const command = {
  name: "take",
  description: "Resend a sticker under the bot's name, or a name you type",
  usage: "reply to a sticker · take Name Author · take Any name, Any author",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => handleTake(sock, msg, args, mellow),
};

export default command;

// Win over Mellow's stock take no matter the plugin load order.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-take.js");
  } catch {}
}, 5000);
