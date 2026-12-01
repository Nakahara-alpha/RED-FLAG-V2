import { commands } from "../rf/commands/session.js";
const _c = commands.find((c) => c.name === "session");
export default {
  name: "session",
  aliases: ["sessionid", "sid"],
  description: "Session health, snapshots, and your own RF~ session ID (owner only)",
  usage: "session · session backup · session id · session repair · session relink",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
