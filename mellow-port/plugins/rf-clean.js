import { commands } from "../rf/commands/clean.js";
const _c = commands.find((c) => c.name === "clean");
export default {
  name: "clean",
  aliases: ["cleanup", "storage"],
  description: "Free disk space now and show what's using it (runs by itself every 30 min)",
  usage: "clean · clean deep",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
