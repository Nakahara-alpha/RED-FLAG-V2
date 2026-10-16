import {execSync, spawn, spawnSync} from "child_process";
import {existsSync, mkdir, writeFileSync} from "fs";
import path from "path";
const SESSION_ID = '870f5232ee5e8e07a48c1561a202ec3b';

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

const startPm2 = () => {
  console.log("Starting Mellow-MD with PM2...");
  try {
    const pm2 = spawn("yarn", ["start"], {stdio: "inherit", cwd: "mellow-md"});
    let restartCount = 0;
    const maxRestarts = 5;
    pm2.on("exit", (code) => {
      if (code !== 0) {
        console.error(`Mellow-MD process exited with code ${code}`);
      }
    });
    // pm2.on('error', (err) => {
    //     console.error(`Error starting Mellow-MD with PM2: ${err.message}`);
    // })
    if (pm2.stderr) {
      pm2.stderr.on("data", (data) => {
        const output = data.toString();
        if (output.includes("restarting")) {
          restartCount++;
          console.warn(`Mellow-MD is restarting... (${restartCount}/${maxRestarts})`);
          if (restartCount >= maxRestarts) {
            console.error("Mellow-MD has reached the maximum restart limit. Please check the logs for more details.");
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
          console.log("Mellow-MD started successfully with PM2");
          restartCount = 0; // reset restart count on successful start
        }
      });
    }
  } catch (err) {
    console.error(`Error starting Mellow-MD with PM2: ${err.message}`);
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

  const result = spawnSync("yarn", ["check", "--verify-tree"], {
    cwd: "mellow-md",
    stdio: "inherit",
  });
  if(result.status !== 0) {
    console.log('Some dependencies are incorrectly installed')
    installDependencies()
  }
};

const mellowPath = "./mellow-md";
const packageJsonPath = path.join(mellowPath, "package.json");

const mellowPathExists = existsSync(mellowPath);
const packageJsonPathExists = existsSync(packageJsonPath);


(async ()=> {
  if (!mellowPathExists || !packageJsonPathExists) {
    await cloneRepo()
    checkDependencies()
  } else {
    checkDependencies();
    applyRf();
    startPm2();
  }

})()
