import { commands } from "../rf/commands/backfill.js";
const _c = commands.find((c) => c.name === "backfill");
export default {
  name: "backfill",
  aliases: ["history"],
  description: "RED FLAG backfill",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
