// RED FLAG-aware override of Mellow's built-in `.update`.
//
// Mellow's own update runs `git pull`, which clashes with our boot-time hook
// stamps in index.js / lib/handlers.js. This version strips the stamps first,
// pulls, reinstalls deps if they changed, re-stamps, then restarts — so
// `.update now` just works and NEXUS + the scheduler come back automatically.
// No files for you to create.
//
// We force-register ourselves a few seconds after load so we win over Mellow's
// built-in `update` regardless of plugin load order (readdir order isn't stable).
import { execSync } from "child_process";
import { commandHandler } from "../lib/command.js";

const node = process.execPath;
const prefix0 = () => (process.env.PREFIX || ".").split(",")[0];
const BOT_NAME = "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";

const command = {
  name: "update",
  description: "Update the bot (keeps NEXUS + scheduler). `update now` applies it.",
  category: "owner",
  usage: "update | update now",
  ownerOnly: true,
  execute: async (sock, msg, args, mellow = {}) => {
    const chat = mellow.chatID || msg.key.remoteJid;
    const say = (text) => sock.sendMessage(chat, { text }, { quoted: msg });
    const sub = (args[0] || "").toLowerCase();
    const cwd = process.cwd(); // Mellow runs with cwd = mellow-md

    if (sub !== "now") {
      try {
        execSync("git fetch", { cwd, stdio: "pipe" });
        const local = execSync("git rev-parse HEAD", { cwd }).toString().trim();
        const remote = execSync("git rev-parse @{u}", { cwd }).toString().trim();
        if (local === remote) return say(`✅ ${BOT_NAME} is already up to date.`);
        const count = execSync("git rev-list --count HEAD..@{u}", { cwd }).toString().trim();
        return say(`⬆️ ${count} new commit(s) available.\nSend *${prefix0()}update now* to apply — NEXUS stays.`);
      } catch (e) {
        return say("⚠️ Couldn't check for updates: " + e.message);
      }
    }

    await say(`⚡ Updating ${BOT_NAME}… stripping hooks, pulling, re-applying.`);
    let out = "";
    try {
      out = execSync(`"${node}" rf/update.mjs`, { cwd, encoding: "utf8" });
    } catch (e) {
      return say("⚠️ Update failed:\n" + ((e.stdout || "") + (e.message || "")).slice(0, 500));
    }
    if (!/updated\s+[0-9a-f]{7}/.test(out)) {
      return say("✅ Already up to date — hooks re-applied, no restart needed.");
    }
    await say("✅ Updated. Restarting to load the new version…");
    setTimeout(() => process.exit(0), 1500); // pm2 autorestarts into the pulled+re-stamped build
  },
};

export default command;

// Win over Mellow's built-in `update` no matter the plugin load order.
setTimeout(() => {
  try { commandHandler.commands.set("update", { command, file: "rf-update.js" }); } catch {}
}, 5000);
