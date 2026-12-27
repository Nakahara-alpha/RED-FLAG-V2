// The owner's "ON button": a tiny status page behind a private Instabox link.
//
// Instabox wakes a paused machine when its private link is opened, so opening
// this page IS the button. The page itself only reports status: it accepts no
// input, runs no commands and shows no numbers, names or keys. It listens on
// localhost only; Instabox's proxy checks the link's token before anything
// reaches it. It doesn't refresh itself once the bot is connected, so a page
// left open doesn't pretend the server is in use.
//
// While the server is off, Instabox answers instead of this page (cooldown,
// waking up, nothing listening). A small service worker keeps a copy of the page
// on the phone and shows that instead, so it can turn those answers into a
// countdown or a "waking up" screen. It only works after the page has been
// opened once while the bot is on. When a cooldown ends it waits for a tap.
//
// Off unless WAKE_PAGE_PORT is set in config.env. WAKE_LINK (the full private
// link) is optional: it lets a home-screen icon keep working after the
// browser forgets its cookie.
import http from "node:http";

const TICK_MS = 5000;
const SLEEP_GAP_MS = 60000; // the clock jumped this far between ticks: we were paused

let server = null;
let ticker = null;
let current = null;       // the live WhatsApp socket
let connectedAt = 0;
let lastTick = 0;
let wokeAt = 0;

function tick(now = Date.now()) {
  if (lastTick && now - lastTick > SLEEP_GAP_MS) wokeAt = now;
  lastTick = now;
}

/** Connected = the socket is open, and not just a leftover from before a pause. */
export function botStatus(now = Date.now()) {
  tick(now);
  const open = !!current && current.ws?.isOpen !== false;
  const fresh = connectedAt >= wokeAt || now - wokeAt > SLEEP_GAP_MS;
  return { connected: open && fresh };
}

const ICON = Buffer.from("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", "base64");

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>RED FLAG</title>
<meta name="robots" content="noindex"><meta name="theme-color" content="#170b0d">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" href="/icon.png"><link rel="apple-touch-icon" href="/icon.png">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px;padding:24px;background:#170b0d;color:#fbeeee;font:17px/1.5 system-ui,sans-serif;text-align:center}
#lamp{width:168px;height:168px;border-radius:50%;border:0;display:grid;place-items:center;background:#3a2226;color:#fbeeee;cursor:pointer;transition:background .3s}
#lamp svg{width:76px;height:76px}#lamp:focus-visible{outline:3px solid #fff;outline-offset:5px}
body.on #lamp{background:#c81e2b}body.ready #lamp{box-shadow:0 0 0 6px #c81e2b}
#c{font-size:64px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums}#c[hidden]{display:none}h1{margin:0;font-size:30px;line-height:1.2}p{margin:8px 0 0;color:#d3b9bc;max-width:32ch}
form{display:flex;flex-direction:column;gap:12px;width:100%;max-width:340px}form[hidden]{display:none}
form input,form button{font:inherit;padding:13px 16px;border-radius:12px;border:1px solid #6d4349;background:#2a1519;color:#fbeeee;width:100%}form button{background:#c81e2b;border-color:#c81e2b;font-weight:600}
@media(prefers-reduced-motion:reduce){#lamp{transition:none}}
</style></head><body>
<button id="lamp" aria-label="Turn on or check again"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 3v8"/><path d="M6.6 6.6a7.7 7.7 0 1 0 10.8 0"/></svg></button>
<div id="c" role="timer" aria-live="off" hidden></div>
<div role="status"><h1 id="t">Turning on…</h1><p id="d">Checking the server.</p></div>
<form id="f" hidden><input id="k" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://8787-…?_token=…" aria-label="Your private link"><button>Connect</button></form>
<script>
var $=function(i){return document.getElementById(i)},run=0,n=0,clock=0,mem="";
// The proxy's cookie dies with the browser session, so the token is kept here too.
function token(v){try{if(v)localStorage.setItem("wake",v);return localStorage.getItem("wake")||v||mem}catch(e){if(v)mem=v;return mem}}
function find(u){var m=/[?&]_token=([\\w.~-]+)/.exec(u||"");return m?m[1]:""}
token(find(location.search));
function status(){var o={cache:"no-store"};return fetch("/status"+(find(location.search)?location.search:""),o).then(function(r){
var k=token();return r.status===401&&k?fetch("/status?_token="+k,o):r})}
function remember(){fetch("/manifest.webmanifest",{cache:"no-store"}).then(function(r){return r.ok?r.json():{}}).then(function(j){token(find(j.start_url))}).catch(function(){})}
function show(cls,a,b){clearInterval(clock);$("c").hidden=true;$("f").hidden=true;document.body.className=cls;$("t").textContent=a;$("d").textContent=b}
function countdown(sec){
var end=Date.now()+sec*1000,at=new Date(end).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"});
show("","Server is resting","Instabox lets it start again at "+at+". Nothing can wake it before then.");
function tick(){var s=Math.ceil((end-Date.now())/1000);
if(s<=0)return show("ready","Ready to turn on","The rest is over. Tap the button to wake the bot.");
var h=Math.floor(s/3600),m=Math.floor(s/60)%60,x=("0"+s%60).slice(-2);
$("c").textContent=(h?h+":"+("0"+m).slice(-2):m)+":"+x;$("c").hidden=false}
clock=setInterval(tick,500);tick()}
function again(id,a,b,late){if(++n<30){show("",a,b);setTimeout(function(){check(id)},3000)}else show("ready",late,"Tap the button to check again.")}
function check(id){if(id!==run)return;
status().then(function(r){return r.json().catch(function(){return{}}).then(function(j){
if(id!==run)return;var e=j&&j.error||{};
if(r.ok)remember();
if(r.ok&&j.connected===true)return show("on","Bot is on","Connected to WhatsApp. You can close this page.");
if(r.ok&&j.connected===false)return again(id,"Server is awake","Connecting to WhatsApp\u2026","WhatsApp hasn't connected yet");
if(e.code==="machine_cooldown"){var s=Number(e.retryAfterSeconds||r.headers.get("Retry-After"));return countdown(s>0?s:60)}
if(r.status===401||r.status===403){show("","Connect your link","This phone isn't signed in. Paste your private link once and it will be remembered.");$("f").hidden=false;return}
if(r.status===502)return again(id,"Server is awake","The bot is starting\u2026","The bot hasn't started yet");
if(r.status===503||r.status===409)return again(id,"Waking the server\u2026","This can take up to a minute.","Still waking up");
show("ready","Something went wrong","Instabox answered with error "+r.status+". Tap the button to try again.")})
}).catch(function(){if(id===run)show("ready","Can't reach the server","Check your internet, then tap the button to try again.")})}
function start(){n=0;run++;show("","Turning on\u2026","Checking the server.");check(run)}
$("lamp").onclick=start;
$("f").onsubmit=function(e){e.preventDefault();var k=find($("k").value);if(!k){$("d").textContent="That doesn't look like the full link. It should contain ?_token= near the end.";return}
token(k);$("k").value="";if(location.search)history.replaceState(null,"","/");start()};
start();
if("serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js").catch(function(){});
</script></body></html>`;

// Opening the app: use the live page when it answers quickly; otherwise show the
// saved copy, which asks /status itself and explains what's going on.
const WORKER = `const C="rf-wake-2";
self.addEventListener("install",e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.add("/")))});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",e=>{
if(e.request.mode!=="navigate"||new URL(e.request.url).pathname!=="/")return;
const saved=()=>caches.open(C).then(c=>c.match("/"));
const live=fetch(e.request).then(async r=>{
if(r.type==="opaqueredirect")return r;
if(r.ok){if(!r.redirected&&(r.headers.get("X-RF-Wake")==="1")){const c=await caches.open(C);await c.put("/",r.clone())}return r}
return (await saved())||r});
e.waitUntil(live.catch(()=>{}));
const slow=new Promise(f=>setTimeout(f,2500)).then(saved).then(r=>r||live);
e.respondWith(Promise.race([live,slow]).catch(async()=>(await saved())||Response.error()))});`;

function manifest(env) {
  // Only an https link with a token is worth using; otherwise the plain page.
  let start = "/";
  try { const u = new URL(String(env.WAKE_LINK || "")); if (u.protocol === "https:") start = `/${u.search}`; } catch { /* not set */ }
  return JSON.stringify({ name: "RED FLAG ON", short_name: "Bot ON", start_url: start, scope: "/", display: "standalone", background_color: "#170b0d", theme_color: "#170b0d", icons: [{ src: "/icon.png", sizes: "192x192", type: "image/png" }] });
}

export function handleRequest(req, res, env = process.env) {
  const send = (code, type, body) => {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-RF-Wake": "1" });
    res.end(req.method === "HEAD" ? undefined : body);
  };
  if (req.method !== "GET" && req.method !== "HEAD") return send(405, "text/plain", "Not allowed");
  const path = String(req.url || "/").split("?")[0];
  if (path === "/") return send(200, "text/html; charset=utf-8", PAGE);
  if (path === "/status") return send(200, "application/json", JSON.stringify(botStatus()));
  if (path === "/sw.js") return send(200, "text/javascript; charset=utf-8", WORKER);
  if (path === "/icon.png") return send(200, "image/png", ICON);
  if (path === "/manifest.webmanifest") return send(200, "application/manifest+json", manifest(env));
  return send(404, "text/plain", "Not found");
}

/** Called on every connect; the server itself starts once. */
export function startWakePage(sock, { env = process.env } = {}) {
  const port = Number(env.WAKE_PAGE_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
  current = sock;
  connectedAt = Date.now();
  if (server) return true;
  tick();
  ticker = setInterval(() => tick(), TICK_MS);
  ticker.unref?.();
  server = http.createServer((req, res) => handleRequest(req, res, env));
  server.on("error", (e) => {
    console.error(`[RF-WAKE] page is off: ${e.code || e.message}`);
    stopWakePage();
  });
  server.listen(port, "127.0.0.1", () => console.log("[RF-WAKE] on: the owner's wake page is running"));
  server.unref?.();
  return true;
}

export function stopWakePage() {
  clearInterval(ticker);
  try { server?.close(); } catch { /* already closed */ }
  server = null; ticker = null; current = null; connectedAt = 0; lastTick = 0; wokeAt = 0;
}
