// Tic-tac-toe (RED FLAG). Replaces any older tic-tac-toe plugin installed with
// .plugin: after Mellow finishes loading we register ours and drop other
// commands that use our names, so .ttt / .tictactoe always reach this one.
import { commands } from "../rf/commands/ttt.js";
const _c = commands.find((c) => c.name === "ttt");
const command = {
  name: "ttt",
  aliases: ["tictactoe", "xo", "tic", "tictac"],
  description: "Tic-tac-toe: challenge people, open games, or play NEXUS (3×3 / 4×4 / 5×5)",
  usage: "ttt @someone · ttt open · ttt ai hard · ttt 4 · ttt stats · ttt top",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
export default command;

setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    for (const name of [command.name, ...command.aliases]) {
      const existing = commandHandler.commands.get(name);
      if (existing && existing.file !== "rf-ttt.js") {
        commandHandler.commands.delete(name);
        console.log(`[RF-TTT] replaced older "${name}" command from ${existing.file || "unknown"}`);
      }
      if (commandHandler.aliases.get(name) && name !== command.name) commandHandler.aliases.delete(name);
    }
    commandHandler.registerCommand(command, "rf-ttt.js");
  } catch {}
}, 6000);
