// RED FLAG × Mellow-MD — idempotent core patcher.
//
// Mellow is plugin-based, but two RED FLAG features can't live in a plugin:
//   1. the scheduler (6:30 digest, anime episode DMs, due/recurring reminders) —
//      it needs `sock` at connection time, which plugins never get at boot.
//   2. the no-prefix "nexus …" wake word — only the message handler sees
//      non-command messages.
// So we stamp two tiny, marker-guarded blocks into Mellow's own files. We NEVER
// commit these edits — they are re-applied at every boot and stripped before any
// `git pull`, so pulling Mellow's upstream updates is always conflict-free and
// your features come right back.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");

// Files we touch (relative to the Mellow root). Keep this list in sync with
// restore() so a pull is always clean.
export const CORE_FILES = ["index.js", "lib/handlers.js"];

// Each patch: a marker (idempotency key), the file, an anchor line to locate the
// insertion, where to put the block relative to the anchor, and the block itself.
const PATCHES = [
  {
    marker: "RF-PATCH:scheduler",
    file: "index.js",
    anchor: `print("connection", "Connected to whatsapp");`,
    where: "after",
    block: [
      ``,
      `        // RF-PATCH:scheduler — start RED FLAG scheduler (digest, anime alerts, reminders)`,
      `        try {`,
      `          const sched = await import("./rf/services/scheduler.js");`,
      `          if (globalThis.__rfSchedStarted) sched.setSock?.(sock);`,
      `          else { globalThis.__rfSchedStarted = true; await sched.startScheduler(sock); }`,
      `        } catch (e) { console.error("[RF-PATCH] scheduler not started:", e.message); }`,
    ].join("\n"),
  },
  {
    marker: "RF-PATCH:nexus-wake",
    file: "lib/handlers.js",
    anchor: `  if (usedPrefix) {`,
    where: "before",
    block: [
      `  // RF-PATCH:nexus-wake — natural no-prefix "nexus …" address for the owner`,
      `  if (!usedPrefix && (fromMe || isSudo(senderID))) {`,
      `    const wake = (process.env.NEXUS_WAKE || "nexus").toLowerCase();`,
      `    const parts = messageText.trim().split(/\\s+/);`,
      `    const first = (parts[0] || "").toLowerCase().replace(/[,:]$/, "");`,
      `    if (first === wake) {`,
      `      const plugin = commandHandler.getCommand("nexus");`,
      `      if (plugin) {`,
      `        const rest = messageText.trim().slice(parts[0].length).trim();`,
      `        const nxArgs = rest ? rest.split(/\\s+/) : [];`,
      `        try { await reactToMessage(sock, msg, "⚡"); } catch {}`,
      `        try { await plugin.command.execute(sock, msg, nxArgs, mellow); }`,
      `        catch (e) { console.error("[RF-PATCH] nexus wake failed:", e); }`,
      `        return;`,
      `      }`,
      `    }`,
      `  }`,
      ``,
    ].join("\n"),
  },
];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}
function write(rel, text) {
  fs.writeFileSync(path.join(ROOT, rel), text);
}

// Insert one patch block. Idempotent (skips if the marker is already present),
// and fail-safe (if the anchor can't be found — e.g. upstream moved the code —
// it refuses to touch the file and reports loudly instead of corrupting it).
function applyOne(p) {
  const src = read(p.file);
  if (src.includes(p.marker)) return { file: p.file, marker: p.marker, status: "already" };
  const idx = src.indexOf(p.anchor);
  if (idx === -1) return { file: p.file, marker: p.marker, status: "anchor-missing" };

  const lineStart = src.lastIndexOf("\n", idx) + 1;
  const lineEnd = src.indexOf("\n", idx);
  const line = src.slice(lineStart, lineEnd === -1 ? src.length : lineEnd);

  let out;
  if (p.where === "after") {
    const cut = lineEnd === -1 ? src.length : lineEnd;
    out = src.slice(0, cut) + "\n" + p.block + src.slice(cut);
  } else {
    out = src.slice(0, lineStart) + p.block + "\n" + line + src.slice(lineStart + line.length);
  }
  write(p.file, out);
  return { file: p.file, marker: p.marker, status: "applied" };
}

export function apply() {
  const results = PATCHES.map(applyOne);
  for (const r of results) {
    const tag = r.status === "applied" ? "✓" : r.status === "already" ? "·" : "✗";
    console.log(`[RF-PATCH] ${tag} ${r.marker} (${r.file}) — ${r.status}`);
    if (r.status === "anchor-missing") {
      console.error(`[RF-PATCH] !! anchor not found in ${r.file}. Mellow upstream likely changed it — update the anchor in rf/patch.mjs.`);
    }
  }
  return results;
}

export function check() {
  return PATCHES.map((p) => ({ marker: p.marker, present: read(p.file).includes(p.marker) }));
}

// Return the core files to pristine upstream so `git pull` never conflicts with
// our stamps. Only run this around an update (see update.mjs).
export function restore() {
  try {
    execSync(`git checkout -- ${CORE_FILES.join(" ")}`, { cwd: ROOT, stdio: "pipe" });
    console.log(`[RF-PATCH] restored ${CORE_FILES.join(", ")} to pristine upstream`);
    return true;
  } catch (e) {
    console.error("[RF-PATCH] restore failed (not a git repo, or files unchanged):", e.message);
    return false;
  }
}

// CLI: `node rf/patch.mjs apply|restore|check`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = (process.argv[2] || "apply").toLowerCase();
  if (cmd === "restore") restore();
  else if (cmd === "check") console.log(check());
  else apply();
}

