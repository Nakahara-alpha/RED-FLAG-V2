import { commands } from "../rf/commands/callblock.js";
const _c = commands.find((c) => c.name === "callblock");
export default {
  name: "callblock",
  aliases: ["blockcall", "blockcalls", "anticall", "nocall"],
  description: "End calls from chosen people or groups automatically, or decline every call (do-not-disturb)",
  usage: "callblock [@user|reply|number] · callblock group · callblock list · callblock off <n> · callblock all on|off · callblock msg <text>",
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args, mellow),
};
