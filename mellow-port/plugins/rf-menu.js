// OVERRIDE plugin for Mellow's built-in .menu.
//
// Mellow loads `plugins/menu.js` from its tracked upstream tree, and that stock
// menu prints the old category dump with no banner. Our exact RED FLAG menu
// lives in `rf/commands/menu.js`; this wrapper registers it as the live `.menu`
// command and re-registers after boot so it wins regardless of plugin order.
import { commands } from "../rf/commands/menu.js";

const menuCommand = commands.find((c) => c.name === "menu");
if (!menuCommand) throw new Error("rf/commands/menu.js no longer exports a menu command");

export default {
  name: "menu",
  aliases: ["rf"],
  description: "RED FLAG menu",
  category: "General",
  ownerOnly: false,
  execute: (sock, msg, args) => menuCommand.execute(sock, msg, args),
};

// Stock plugins/menu.js may load after this file on some filesystems. Register
// once more after startup so `.menu` always resolves to the branded frame.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand({ ...menuCommand, aliases: ["rf"] }, "rf-menu.js");
  } catch (err) {
    console.error(`[RF] menu override failed: ${err.message}`);
  }
}, 5000);
