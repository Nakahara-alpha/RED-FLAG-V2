import { commands } from "../rf/commands/group-admin.js";
const _c = commands.find((c) => c.name === "stats");
export default {
  name: "stats",
  description: "RED FLAG stats",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
