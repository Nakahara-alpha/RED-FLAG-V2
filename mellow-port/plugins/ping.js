// Stock ping plugin with ONE RED FLAG change: the bare "p" alias is removed —
// .p now belongs to the Pinterest command (plugins/rf-pinterest.js). .ping,
// .pong and .latency all keep working exactly as before.
export default {
  name: "ping",
  description: "Replies with pong!",
  category: "Utility",
  usage: "ping",
  aliases: ["pong", "latency"],
  execute: async (sock, msg, args) => {
    const start = Date.now();
    await sock.sendMessage(msg.key.remoteJid, { text: "Pong!" });
    const latency = Date.now() - start;
    await sock.sendMessage(msg.key.remoteJid, { text: `${latency}ms` }, { quoted: msg });
  },
};
