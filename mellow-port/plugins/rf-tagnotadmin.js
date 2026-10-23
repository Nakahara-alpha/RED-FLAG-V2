import { commands } from "../rf/commands/group-admin.js";
const _c = commands.find((c) => c.name === "tagnotadmin");
export default {
  name: "tagnotadmin",
  aliases: ["tagmembers"],
  description: "RED FLAG tagnotadmin",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
