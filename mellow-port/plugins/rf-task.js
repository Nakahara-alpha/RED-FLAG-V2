import { commands } from "../rf/commands/tasks.js";
const _c = commands.find((c) => c.name === "task");
export default {
  name: "task",
  aliases: ["tasks", "cron"],
  description: "Schedule any command (or a NEXUS instruction) once or on repeat in this chat",
  usage: "task daily 9am airing · task monday 8am news · task every 2h <cmd> · task at 18:30 <cmd> · task daily 8am ask <instruction> · task list · task stop <id>",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
