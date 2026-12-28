import { commands } from "../rf/commands/pins.js";
const _c = commands.find((c) => c.name === "unpin");
const command = {
  name: "unpin",
  aliases: [],
  description: "RED FLAG unpin",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};

export default command;

// Win over Mellow's stock unpin no matter the plugin load order.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-unpin.js");
  } catch {}
}, 5000);
