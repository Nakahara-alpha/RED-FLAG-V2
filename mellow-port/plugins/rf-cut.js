import { commands } from "../rf/commands/audio-edit.js";
const _c = commands.find((c) => c.name === "cut");
export default {
  name: "cut",
  aliases: ["trim"],
  description: "Cut a voice note, song or video's sound",
  usage: "cut 0:30 1:15 · cut last 20s · cut out 0:30 0:45 (reply to audio)",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
