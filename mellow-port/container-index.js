import {execSync, spawn} from "child_process";
import {existsSync, mkdir, readdirSync, writeFileSync} from "fs";
import os from "os";
import path from "path";
const SESSION_ID = '870f5232ee5e8e07a48c1561a202ec3b';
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
    console.error(`Error installing dependencies: ${err.message}`);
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
  try {
    const pm2Logs = path.join(os.homedir(), ".pm2", "logs");
    if (existsSync(pm2Logs)) {
      for (const f of readdirSync(pm2Logs)) {
        if (f.endsWith(".log")) writeFileSync(path.join(pm2Logs, f), "");
      }
    }
  } catch {}
};
const cloneRepo = () => {
  return new Promise((resolve, reject) => {
    const cloneResult = spawn("git", ["clone", "https://github.com/DemmyJay-99/Mellow-MD.git", "mellow-md"], {
      stdio: "inherit",
    });

    cloneResult.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Git clone failed with code ${code}`));
        return;
      }

      const configPath = path.join("mellow-md", "config.env");
      try {
        writeFileSync(configPath, `SESSION_ID=${SESSION_ID}\nPLATFORM = 'VPS'`);
      } catch (err) {
        reject(new Error(`Error writing to config file: ${err.message}`));
        return;
      }

      console.log("Repository cloned successfully");
      installDependencies();
      resolve();
    });

    cloneResult.on("error", reject);
  });
};

const checkDependencies = () => {
  if (!existsSync(path.resolve("mellow-md/package.json"))) {
    console.error("Package.json not found");
    console.log("Exiting...");
    process.exit(1);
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

const mellowPath = "./mellow-md";
const packageJsonPath = path.join(mellowPath, "package.json");

const mellowPathExists = existsSync(mellowPath);
const packageJsonPathExists = existsSync(packageJsonPath);


(async ()=> {
  if (!mellowPathExists || !packageJsonPathExists) {
    await cloneRepo()
    checkDependencies()
    cleanupDisk()
    applyBranding();
  } else {
    cleanupDisk();        // free space BEFORE any verify/install can run
    checkDependencies();
    cleanupDisk();        // clear whatever the install just added to the caches
    applyRf();
    applyBranding();      // after the core patch, before PM2 loads the files
    startPm2();
  }

})()
