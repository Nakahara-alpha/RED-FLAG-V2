import {execFileSync, execSync, spawn} from "child_process";
import {cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from "fs";
import os from "os";
import path from "path";
// Never hardcode a session here (this file is public). A fresh install takes
// SESSION_ID / PAIRING_NUMBER from the panel's environment, if set.
const SESSION_ID = process.env.SESSION_ID || "";
const PAIRING_NUMBER = process.env.PAIRING_NUMBER || "";
const BOT_NAME = "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";

// RED FLAG hook: before Mellow starts, stamp our NEXUS wake-word + scheduler
// hooks into Mellow's files. Idempotent and re-applied every boot; nothing lives
// permanently inside Mellow's git-tracked code. Updating is handled by the
// in-chat `.update now` command (no files to create).
const applyRf = () => {
  try {
    console.log("[RF] applying NEXUS + scheduler hooks…");
    execSync(`"${process.execPath}" rf/patch.mjs apply`, {stdio: "inherit", cwd: "mellow-md"});
  } catch (err) {
    console.error(`[RF] patch step failed: ${err.message}`);
  }
};

// Stock Mellow-MD hardcodes its old name in the connection banner, .version,
// .repo, sticker fallbacks and the error link. Apply the visible-brand pass
// AFTER the core patch, so it cannot be overwritten by a restore, and before
// PM2 starts so the loaded modules already carry the new name.
const applyBranding = () => {
  try {
    console.log("[RF] applying bot branding…");
    execSync(`"${process.execPath}" rf/branding.mjs`, {stdio: "inherit", cwd: "mellow-md"});
  } catch (err) {
    console.error(`[RF] branding step failed: ${err.message}`);
  }
};

const startPm2 = () => {
  // A panel "restart" can restart only this launcher while the old PM2 daemon
  // keeps the previous bot process alive. That process keeps the old code and a
  // possibly half-dead socket: it can still send the online banner/digest but
  // stop receiving commands. Delete the stale entry so `yarn start` always
  // launches a genuinely fresh bot with the files we just extracted.
  try {
    execSync("./node_modules/.bin/pm2 delete mellow", {stdio: "ignore", cwd: "mellow-md"});
    console.log("[RF] cleared the previous PM2 process");
  } catch { /* no previous PM2 entry */ }
  console.log(`Starting ${BOT_NAME} with PM2...`);
  try {
    const pm2 = spawn("yarn", ["start"], {stdio: "inherit", cwd: "mellow-md"});
    let restartCount = 0;
    const maxRestarts = 5;
    pm2.on("exit", (code) => {
      if (code !== 0) {
        console.error(`${BOT_NAME} process exited with code ${code}`);
      }
    });
    // pm2.on('error', (err) => {
    //     console.error(`Error starting ${BOT_NAME} with PM2: ${err.message}`);
    // })
    if (pm2.stderr) {
      pm2.stderr.on("data", (data) => {
        const output = data.toString();
        if (output.includes("restarting")) {
          restartCount++;
          console.warn(`${BOT_NAME} is restarting... (${restartCount}/${maxRestarts})`);
          if (restartCount >= maxRestarts) {
            console.error(`${BOT_NAME} has reached the maximum restart limit. Please check the logs for more details.`);
            pm2.kill();
          }
        }
        console.error(`PM2 error: ${data}`);
      });
    }
    if (pm2.stdout) {
      pm2.stdout.on("data", (data) => {
        const output = data.toString();
        if (output.includes("Checking for updates...")) {
          console.log(`${BOT_NAME} started successfully with PM2`);
          restartCount = 0; // reset restart count on successful start
        }
      });
    }
  } catch (err) {
    console.error(`Error starting ${BOT_NAME} with PM2: ${err.message}`);
  }
};

const installDependencies = () => {
  console.log("Installing dependencies...");
  try {
    execSync("yarn install --force --non-interactive --network-concurrency 3", {
      stdio: "inherit",
      cwd: "mellow-md",
      env: {...process.env, NODE_ENV: "production"},
    });
    console.log("Dependencies installed successfully");
  } catch (err) {
    throw new Error(`Dependency installation failed: ${err.message}`);
  }
};

// RED FLAG: free the cached junk so the panel's small disk quota (OptikLink free =
// 4 GB total) can't fill up again. Runs every boot, before and after any install:
//  - `yarn cache clean` + `npm cache clean --force`: package tarball caches live
//    under /home/container (~/.cache/yarn, ~/.npm) so they count against the
//    quota — they can silently grow to hundreds of MB / 1 GB+.
//  - PM2 never rotates its logs by default (~/.pm2/logs/*.log grow forever), so
//    truncate them (safe even if a log file is currently open).
// All steps are best-effort: failure never blocks the boot.
const cleanupDisk = () => {
  console.log("[RF] cleaning caches + PM2 logs to keep the disk quota healthy...");
  try { execSync("yarn cache clean", {stdio: "ignore"}); } catch {}
  try { execSync("npm cache clean --force", {stdio: "ignore"}); } catch {}
  // Download leftovers, old media copies, extra backups, big logs — files only
  // (the bot itself also runs this every 30 min). See rf/services/janitor.js.
  if (existsSync(path.resolve("mellow-md/rf/services/janitor.js"))) {
    try { execSync(`"${process.execPath}" rf/services/janitor.js`, {stdio: "inherit", cwd: "mellow-md", timeout: 120000}); } catch {}
  }
  try {
    const pm2Logs = path.join(os.homedir(), ".pm2", "logs");
    if (existsSync(pm2Logs)) {
      for (const f of readdirSync(pm2Logs)) {
        if (f.endsWith(".log")) writeFileSync(path.join(pm2Logs, f), "");
      }
    }
  } catch {}
};
// Repair an overlay-only or interrupted installation without replacing any
// existing file (including config, auth, database and customized handlers).
const copyMissing = (source, destination) => {
  const existing = lstatSync(destination, {throwIfNoEntry: false});
  if (!existing) {
    cpSync(source, destination, {recursive: true, force: false, errorOnExist: true});
    return;
  }
  if (!existing.isDirectory() || existing.isSymbolicLink()) return;
  if (!lstatSync(source).isDirectory()) return;
  for (const entry of readdirSync(source)) {
    // Never merge two Git databases. An existing checkout keeps its metadata.
    if (entry === ".git" && lstatSync(path.join(destination, entry), {throwIfNoEntry: false})) continue;
    copyMissing(path.join(source, entry), path.join(destination, entry));
  }
};

const cloneRepo = async () => {
  const destination = path.resolve("mellow-md");
  const existing = lstatSync(destination, {throwIfNoEntry: false});
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
    throw new Error("mellow-md must be a regular directory; existing path was left untouched.");
  }
  let source = "https://github.com/DemmyJay-99/Mellow-MD.git";
  if (existsSync(path.join(destination, ".git"))) {
    // Recover the installed revision when its Git history is still available.
    try {
      execFileSync("git", ["-C", destination, "rev-parse", "--verify", "HEAD"], {stdio: "pipe"});
      source = destination;
    } catch { /* incomplete Git metadata: recover missing files from upstream */ }
  }
  const staging = mkdtempSync(path.resolve(".mellow-bootstrap-"));
  console.log(existing ? "[RF] Restoring missing Mellow files; existing files will be kept." : "[RF] Installing Mellow.");
  try {
    await new Promise((resolve, reject) => {
      const cloneResult = spawn("git", ["clone", "--no-hardlinks", source, staging], {stdio: "inherit"});
      cloneResult.on("close", (code) => code === 0 ? resolve() : reject(new Error(`Git clone failed with code ${code}; existing mellow-md files were kept.`)));
      cloneResult.on("error", reject);
    });
    if (!existsSync(path.join(staging, "package.json")) || !existsSync(path.join(staging, "index.js"))) {
      throw new Error("Recovered checkout is missing package.json or index.js; existing files were left untouched.");
    }
    mkdirSync(destination, {recursive: true});
    const configPath = path.join(destination, "config.env");
    if (!existsSync(configPath)) {
      writeFileSync(configPath, `SESSION_ID=${SESSION_ID}\nPAIRING_NUMBER=${PAIRING_NUMBER}\nPLATFORM = 'VPS'`, {flag: "wx"});
    }
    copyMissing(staging, destination);
    console.log("[RF] Mellow base files ready.");
  } finally {
    // Only delete the unique temporary checkout created by this invocation.
    if (path.dirname(staging) === process.cwd() && path.basename(staging).startsWith(".mellow-bootstrap-")) {
      try { rmSync(staging, {recursive: true, force: true}); }
      catch (err) { console.warn(`[RF] Could not remove temporary checkout: ${err.message}`); }
    }
  }
};

const checkDependencies = () => {
  if (!existsSync(path.resolve("mellow-md/package.json"))) {
    throw new Error("mellow-md/package.json is still missing after recovery.");
  }

  // RED FLAG: `yarn check --verify-tree` always failed here — the install runs
  // with NODE_ENV=production (devDeps like eslint are skipped), so the check
  // saw them "missing" and force-reinstalled all ~519 packages on EVERY boot.
  // That churned the disk caches (filling the 4 GB quota) and wasted minutes.
  // Verify the pieces the bot actually needs instead.
  const markers = [
    "mellow-md/node_modules/.yarn-integrity",
    "mellow-md/node_modules/@whiskeysockets/baileys/package.json",
    "mellow-md/node_modules/.bin/pm2",
  ];
  if (markers.every((m) => existsSync(path.resolve(m)))) {
    console.log("Dependencies OK (skipping install).");
    return;
  }
  console.log("Dependencies missing or incomplete - installing...");
  installDependencies();
};

// Packages RED FLAG needs on top of stock Mellow. `yarn add` records them in
// Mellow's package.json, so later installs keep them. A failure here is logged
// and skipped: the feature that needs the package stays off, the bot still runs.
const RF_EXTRA_DEPS = [["@supabase/supabase-js", "^2"]];
const ensureRfDeps = () => {
  for (const [name, range] of RF_EXTRA_DEPS) {
    if (existsSync(path.resolve("mellow-md/node_modules", name, "package.json"))) continue;
    console.log(`[RF] installing ${name}…`);
    try {
      execSync(`yarn add ${name}@${range} --non-interactive --ignore-engines`, {stdio: "inherit", cwd: "mellow-md"});
    } catch (err) {
      console.warn(`[RF] couldn't install ${name} (${err.message}); the feature that needs it stays off.`);
    }
  }
};

const mellowPath = "./mellow-md";
const packageJsonPath = path.join(mellowPath, "package.json");

await (async ()=> {
  cleanupDisk();          // free space BEFORE recovery or dependency installation
  if (!existsSync(packageJsonPath) || !existsSync(path.join(mellowPath, "index.js"))) {
    await cloneRepo();
  }
  checkDependencies();
  ensureRfDeps();
  cleanupDisk();
  applyRf();
  applyBranding();
  startPm2();
})().catch((err) => {
  console.error(`[RF] Startup failed: ${err.message}`);
  process.exitCode = 1;
});
