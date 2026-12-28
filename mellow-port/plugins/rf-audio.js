import { commands } from "../rf/commands/audio-edit.js";
const _c = commands.find((c) => c.name === "audio");
export default {
  name: "audio",
  aliases: ["aedit"],
  description: "Audio versions: nightcore, slowed, lofi, phonk, underwater, demon, robot, karaoke and more",
  usage: "audio slowed reverb (reply to audio)",
  category: "redflag",
  ownerOnly: false,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
