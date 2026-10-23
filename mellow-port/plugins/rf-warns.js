import { commands } from "../rf/commands/group-admin.js";
const _c = commands.find((c) => c.name === "warns");
export default {
  name: "warns",
  description: "RED FLAG warns",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
