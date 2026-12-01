// RED FLAG × Mellow-MD — idempotent core patcher.
//
// Mellow is plugin-based, but two RED FLAG pieces can't live in a plugin:
//   1. boot hooks that need the live socket — the scheduler (digest, reminders,
//      anime alerts) AND the live message cache that feeds NEXUS's chat context.
//   2. the no-prefix "nexus …" wake word — only the message handler sees
//      non-command messages.
// So we stamp two marker-guarded blocks into Mellow's own files. apply() first
// restores the files to pristine upstream (git checkout) and then re-injects, so
// a changed stamp always takes effect and `git pull` is always clean. We never
// commit these edits.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
// index.js is stock + our stamped hook block, so restoring it is safe.
// lib/handlers.js is NOT restored: it carries the RED FLAG owner/sudo/LID
// changes. Resetting it here silently reverted the command hotfix on every boot
// (the old bot still looked "online" because the banner and scheduler are
// outside this file, but every command died at sock.user.lid.split()).
export const CORE_FILES = ["index.js"];

const HOOKS_BLOCK = [
  `        // RF-PATCH:hooks START`,
  `        try {`,
  `          const { attachRf } = await import("./rf/services/rfhooks.js");`,
  `          await attachRf(sock);`,
  `        } catch (e) { console.error("[RF-PATCH] hooks not attached:", e.message); }`,
  `        try { // after an automatic restart, skip Mellow's "connected" DM`,
  `          const rfRestart = await import("./rf/services/auto-restart.js");`,
  `          if (rfRestart.consumeQuietBoot?.() && typeof hasSent !== "undefined") hasSent = true;`,
  `        } catch {}`,
  `        // RF-PATCH:hooks END`,
].join("\n");

// Bound socket queries and keep the connection active. Runtime recovery and
// connection diagnostics live in rf/services/socket-health.js. While pairing,
// rf/lib/session-guard.js sets globalThis.__rfPairing ({ browser, version }) so
// the link request looks like desktop Chrome on WhatsApp Web's current version;
// it comes after Mellow's `browser:` key, so it wins only for pairing sockets.
const SOCKET_HEALTH_BLOCK = [
  `    // RF-PATCH:socket-health START`,
  `    defaultQueryTimeoutMs: 60000,`,
  `    keepAliveIntervalMs: 25000,`,
  `    ...(globalThis.__rfPairing || {}),`,
  `    // RF-PATCH:socket-health END`,
].join("\n");

const WAKE_BLOCK = [
  `  // RF-PATCH:nexus-wake START`,
  `  if (!usedPrefix && (fromMe || isSudo(senderID))) {`,
  `    const wake = (process.env.NEXUS_WAKE || "nexus").toLowerCase();`,
  `    const parts = messageText.trim().split(/\\s+/);`,
  `    const first = (parts[0] || "").toLowerCase().replace(/[,:]$/, "");`,
  `    if (first === wake) {`,
  `      const plugin = commandHandler.getCommand("nexus");`,
  `      if (plugin) {`,
  `        const rest = messageText.trim().slice(parts[0].length).trim();`,
  `        const nxArgs = rest ? rest.split(/\\s+/) : [];`,
  `        void Promise.resolve().then(() => reactToMessage(sock, msg, "⚡")).catch(() => {});`,
  `        try { await plugin.command.execute(sock, msg, nxArgs, mellow); }`,
  `        catch (e) { console.error("[RF-PATCH] nexus wake failed:", e); }`,
  `        return;`,
  `      }`,
  `    }`,
  `  }`,
  `  // RF-PATCH:nexus-wake END`,
].join("\n");

// Session guard (rf/lib/session-guard.js): replaces Mellow's fragile
// initSession/validateCreds (one gist account, no retry, stale re-download over
// a corrupt session, `npm stop` on any error) and watches each socket for
// logout / replaced-connection / pairing. "replace" stamps keep the original
// line in an RF-ORIGINAL comment so stripping restores it even without git.
const SESSION_BLOCK = [
  `    // RF-PATCH:session START`,
  `    // RF-ORIGINAL:    await initSession(process.env.SESSION_ID);`,
  `    const rfSession = await import("./rf/lib/session-guard.js");`,
  `    const rfReady = await rfSession.prepareSession(process.env.SESSION_ID);`,
  `    if (!rfReady.ok) await rfSession.waitAndExit(rfReady);`,
  `    // RF-PATCH:session END`,
].join("\n");

const SESSION_VALIDATE_BLOCK = [
  `    // RF-PATCH:session-validate START`,
  `    // RF-ORIGINAL:    await validateCreds();`,
  `    // validated by rf/lib/session-guard.js (pairing mode starts without creds)`,
  `    // RF-PATCH:session-validate END`,
].join("\n");

// Crash-safe session storage (rf/lib/auth-state.js): Baileys' multi-file store
// rewrites key files in place, so a full disk or a kill mid-write empties them —
// the "online, but doesn't see my commands" break. Same files, atomic writes.
// Falls back to Baileys' own store if ours can't load.
const AUTH_STATE_BLOCK = [
  `  // RF-PATCH:auth-state START`,
  `  // RF-ORIGINAL:  const { state, saveCreds } = await useMultiFileAuthState("session");`,
  `  const { state, saveCreds } = await import("./rf/lib/auth-state.js")`,
  `    .then((m) => m.useSafeMultiFileAuthState("session"))`,
  `    .catch((e) => { console.error("[RF-SESSION] safe session store unavailable, using Baileys':", e.message); return useMultiFileAuthState("session"); });`,
  `  // RF-PATCH:auth-state END`,
].join("\n");

const SESSION_GUARD_BLOCK = [
  `  // RF-PATCH:session-guard START`,
  `  try { (await import("./rf/lib/session-guard.js")).attachSessionGuard(sock, state); }`,
  `  catch (e) { console.error("[RF-SESSION] guard not attached:", e.message); }`,
  `  // RF-PATCH:session-guard END`,
].join("\n");

const PATCHES = [
  { marker: "RF-PATCH:hooks", file: "index.js", anchor: `if (connection === "open") {`, where: "after", block: HOOKS_BLOCK },
  { marker: "RF-PATCH:socket-health", file: "index.js", anchor: `    markOnlineOnConnect: process.env.ALWAYS_ONLINE === "true" || false,`, where: "after", block: SOCKET_HEALTH_BLOCK },
  { marker: "RF-PATCH:session", file: "index.js", anchor: `    await initSession(process.env.SESSION_ID);`, where: "replace", block: SESSION_BLOCK },
  { marker: "RF-PATCH:session-validate", file: "index.js", anchor: `    await validateCreds();`, where: "replace", block: SESSION_VALIDATE_BLOCK },
  { marker: "RF-PATCH:auth-state", file: "index.js", anchor: `  const { state, saveCreds } = await useMultiFileAuthState("session");`, where: "replace", block: AUTH_STATE_BLOCK },
  { marker: "RF-PATCH:session-guard", file: "index.js", anchor: `  sock.ev.on("creds.update", saveCreds);`, where: "after", block: SESSION_GUARD_BLOCK },
  { marker: "RF-PATCH:nexus-wake", file: "lib/handlers.js", anchor: `  if (usedPrefix) {`, where: "before", block: WAKE_BLOCK },
];

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), "utf8"); }
function write(rel, text) { fs.writeFileSync(path.join(ROOT, rel), text); }

// Remove any previously-stamped block for this marker (sentinel-delimited), so a
// re-apply with changed contents replaces it cleanly even without git.
function strip(src, marker) {
  const re = new RegExp(`[ \\t]*// ${marker} START[\\s\\S]*?// ${marker} END[^\\n]*\\n?`, "g");
  // A "replace" stamp carries the line it replaced; put that line back.
  return src.replace(re, (block) => {
    const original = block.match(/\/\/ RF-ORIGINAL:(.*)\n/);
    return original ? `${original[1]}\n` : "";
  });
}

function applyOne(p) {
  let src = strip(read(p.file), p.marker);
  const idx = src.indexOf(p.anchor);
  if (idx === -1) { write(p.file, src); return { marker: p.marker, file: p.file, status: "anchor-missing" }; }
  const lineStart = src.lastIndexOf("\n", idx) + 1;
  const lineEnd = src.indexOf("\n", idx);
  const line = src.slice(lineStart, lineEnd === -1 ? src.length : lineEnd);
  let out;
  if (p.where === "replace") {
    out = src.slice(0, lineStart) + p.block + src.slice(lineStart + line.length);
  } else if (p.where === "after") {
    const cut = lineEnd === -1 ? src.length : lineEnd;
    out = src.slice(0, cut) + "\n" + p.block + src.slice(cut);
  } else {
    out = src.slice(0, lineStart) + p.block + "\n" + line + src.slice(lineStart + line.length);
  }
  write(p.file, out);
  return { marker: p.marker, file: p.file, status: "applied" };
}

// Return the core files to pristine upstream (removes our stamps). Quiet=true for
// the pre-apply reset; loud for the CLI `restore` used around updates.
export function restore(quiet = false) {
  try {
    execSync(`git checkout -- ${CORE_FILES.join(" ")}`, { cwd: ROOT, stdio: "pipe" });
    if (!quiet) console.log(`[RF-PATCH] restored ${CORE_FILES.join(", ")} to pristine upstream`);
    return true;
  } catch (e) {
    if (!quiet) console.error("[RF-PATCH] restore failed:", e.message);
    return false;
  }
}

export function apply() {
  restore(true); // pristine first → stamp changes always take, git pull stays clean
  const results = PATCHES.map(applyOne);
  for (const r of results) {
    const tag = r.status === "applied" ? "✓" : "✗";
    console.log(`[RF-PATCH] ${tag} ${r.marker} (${r.file}) — ${r.status}`);
    if (r.status === "anchor-missing") {
      console.error(`[RF-PATCH] !! anchor not found in ${r.file}. Mellow upstream changed it — update the anchor in rf/patch.mjs.`);
    }
  }
  return results;
}

export function check() {
  return PATCHES.map((p) => ({ marker: p.marker, present: read(p.file).includes(`${p.marker} START`) }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = (process.argv[2] || "apply").toLowerCase();
  if (cmd === "restore") restore();
  else if (cmd === "check") console.log(check());
  else apply();
}

