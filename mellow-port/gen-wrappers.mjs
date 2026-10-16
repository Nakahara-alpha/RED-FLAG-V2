import { pathToFileURL } from "url";
import { writeFileSync, mkdirSync } from "fs";
import path from "path";

const RF_DIR = process.argv[2]; // absolute path to the rf/ copy whose deps resolve
const OUT = process.argv[3]; // output plugins dir
mkdirSync(OUT, { recursive: true });

const MELLOW = new Set(["help","menu","ping","uptime","version","time","repo","qr","jid","lid","lyrics","aza","add","kick","promote","demote","mute","unmute","tag","ginfo","invite","revoke","leave","gcname","gcdesc","gclabel","gpp","welcome","goodbye","antilink","warn","getwarn","warnreset","enable","disable","fb","insta","tiktok","twitter","play","yta","ytv","sticker","take","mp3","mp4","reverse","vv","morse","demorse","delete","edit","antidelete","autostatus","addpp","rmpp","block","unblock","setsudo","delsudo","getsudo","setvar","getvar","delvar","allvars","plugin","delplugin","update","restart"]);

const MODULES = ["news","productivity","chat-tools","uni","stash","pins","trackers","daily","backfill","nexus"];
// RED FLAG commands that depend on RED FLAG's passive handlers / receipt tweaks
// that we deliberately don't port (Mellow owns those), so they'd be no-ops here.
const EXCLUDE = new Set(["busy","ghost","autoread","export"]);

const seen = new Set();
let count = 0;
for (const mod of MODULES) {
  const url = pathToFileURL(path.join(RF_DIR, "commands", mod + ".js")).href;
  let m;
  try { m = await import(url); }
  catch (e) { console.error(`[gen] import ${mod} FAILED:`, e.message); continue; }
  for (const c of (m.commands || [])) {
    if (!c?.name || typeof c.execute !== "function") continue;
    if (MELLOW.has(c.name)) { console.log(`[gen] skip ${c.name} (Mellow builtin)`); continue; }
    if (EXCLUDE.has(c.name)) { console.log(`[gen] skip ${c.name} (not ported)`); continue; }
    if (seen.has(c.name)) { console.log(`[gen] skip dup ${c.name}`); continue; }
    seen.add(c.name);
    const aliases = (c.aliases || []).filter((a) => !MELLOW.has(a));
    const body = `import { commands } from "../rf/commands/${mod}.js";
const _c = commands.find((c) => c.name === ${JSON.stringify(c.name)});
export default {
  name: ${JSON.stringify(c.name)},
  aliases: ${JSON.stringify(aliases)},
  description: ${JSON.stringify("RED FLAG " + c.name)},
  category: "redflag",
  ownerOnly: true,
  execute: (sock, msg, args, mellow) => _c.execute(sock, msg, args),
};
`;
    writeFileSync(path.join(OUT, `rf-${c.name}.js`), body);
    count++;
    console.log(`[gen] rf-${c.name}.js  aliases=${JSON.stringify(aliases)}`);
  }
}
for (const s of ["ai-client","anime","nexus","scheduler"]) {
  try { await import(pathToFileURL(path.join(RF_DIR, "services", s + ".js")).href); console.log(`[gen] service ${s} OK`); }
  catch (e) { console.error(`[gen] service ${s} FAILED:`, e.message); }
}
console.log(`[gen] done: ${count} wrappers`);
