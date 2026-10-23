import { commands } from "../rf/commands/nexus.js";
const _c = commands.find((c) => c.name === "ai");
export default {
  name: "ai",
  aliases: ["ask", "gpt"],
  description: "Ask the AI, or show the active provider/model",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
