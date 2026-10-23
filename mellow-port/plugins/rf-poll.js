import { commands } from "../rf/commands/group-admin.js";
const _c = commands.find((c) => c.name === "poll");
export default {
  name: "poll",
  description: "RED FLAG poll",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
