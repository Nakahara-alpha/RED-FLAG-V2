import { commands } from "../rf/commands/bridge.js";
const _c = commands.find((c) => c.name === "done");
export default {
  name: "done",
  aliases: [],
  description: "Tell Claude you finished a course/task (logged to Supabase)",
  usage: "done <course>",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
