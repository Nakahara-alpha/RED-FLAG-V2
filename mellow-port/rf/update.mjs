// RED FLAG update ritual for Mellow-MD.
//
// Run this when you want Mellow's upstream updates (NOT automatic):
//     node rf/update.mjs
// It (1) strips our stamps so the pull is conflict-free, (2) pulls Mellow,
// (3) reinstalls deps only if they changed, (4) re-stamps our patches.
// Your RED FLAG files (rf/** and the plugins we add) are untracked by Mellow's
// repo, so `git pull` never touches them — only index.js / lib/handlers.js get
// refreshed from upstream and then re-stamped.
import { execSync } from "child_process";
import { restore, apply, ROOT } from "./patch.mjs";
import { applyBranding } from "./branding.mjs";

function run(cmd) {
  console.log(`$ ${cmd}`);
  return execSync(cmd, { cwd: ROOT, stdio: "pipe" }).toString().trim();
}

// Where Mellow's code comes from. If you keep your own deploy repo (origin) with
// Mellow added as a remote called `upstream`, we pull `upstream`. If the clone's
// origin IS DemmyJay's Mellow, we pull `origin`. Override with RF_UPSTREAM_REMOTE
// / RF_UPSTREAM_BRANCH in config.env.
function pullTarget() {
  const remotes = run("git remote").split(/\s+/).filter(Boolean);
  const remote = process.env.RF_UPSTREAM_REMOTE || (remotes.includes("upstream") ? "upstream" : "origin");
  let branch = process.env.RF_UPSTREAM_BRANCH;
  if (!branch) {
    try { branch = run(`git remote show ${remote}`).match(/HEAD branch:\s*(\S+)/)?.[1]; } catch {}
    branch = branch || "master";
  }
  return { remote, branch };
}

try {
  const before = run("git rev-parse HEAD");

  // 1) pristine core so the merge can't conflict with our stamps
  restore();

  // 2) pull Mellow's code from the right remote/branch
  const { remote, branch } = pullTarget();
  console.log(`[RF-UPDATE] pulling ${remote}/${branch}`);
  console.log(run(`git pull ${remote} ${branch}`));

  const after = run("git rev-parse HEAD");
  if (before === after) {
    console.log("[RF-UPDATE] already up to date.");
  } else {
    // 3) deps only if package.json / yarn.lock moved
    const changed = run(`git diff --name-only ${before} ${after}`);
    if (/package\.json|yarn\.lock/.test(changed)) {
      console.log("[RF-UPDATE] dependencies changed — installing…");
      console.log(run("yarn install --frozen-lockfile"));
    }
    console.log(`[RF-UPDATE] updated ${before.slice(0, 7)} → ${after.slice(0, 7)}`);
  }
} catch (e) {
  console.error("[RF-UPDATE] failed:", e.message);
} finally {
  // 4) always re-stamp so the next boot has NEXUS + scheduler live
  apply();
  // 5) a pull restores upstream's hardcoded name — put the visible brand back
  applyBranding();
}
