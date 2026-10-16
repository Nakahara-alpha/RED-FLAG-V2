import { commands } from "../rf/commands/uni.js";
const _c = commands.find((c) => c.name === "tt");
export default {
  name: "tt",
  aliases: ["timetable"],
  description: "RED FLAG tt",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
