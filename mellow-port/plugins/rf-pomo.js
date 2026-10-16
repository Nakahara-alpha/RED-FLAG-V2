import { commands } from "../rf/commands/productivity.js";
const _c = commands.find((c) => c.name === "pomo");
export default {
  name: "pomo",
  aliases: ["pomodoro"],
  description: "RED FLAG pomo",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
