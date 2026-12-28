import { commands } from "../rf/commands/audio-edit.js";
const _c = commands.find((c) => c.name === "join");
export default {
  name: "join",
  aliases: ["merge"],
  description: "Join two audios into one",
  usage: "join (reply to the first, then to the second)",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
