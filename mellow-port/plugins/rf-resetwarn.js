import { commands } from "../rf/commands/group-admin.js";
const _c = commands.find((c) => c.name === "resetwarn");
export default {
  name: "resetwarn",
  description: "RED FLAG resetwarn",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
