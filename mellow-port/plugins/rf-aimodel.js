import { commands } from "../rf/commands/nexus.js";
const _c = commands.find((c) => c.name === "aimodel");
export default {
  name: "aimodel",
  aliases: ["model", "setmodel", "aiprovider", "provider"],
  description: "Choose the AI provider and Claude model (owner only)",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
