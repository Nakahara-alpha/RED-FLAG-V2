import { commands } from "../rf/commands/health.js";
const _c = commands.find((c) => c.name === "health");
export default {
  name: "health",
  aliases: ["crashes"],
  description: "Server memory now, heavy jobs running, and why the server stopped the last few times",
  usage: "health",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
