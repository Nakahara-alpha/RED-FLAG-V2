import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest, startWakePage, stopWakePage, botStatus } from "../rf/services/wake-page.js";

const call = (url, { method = "GET", env = {} } = {}) => { const r = {}; handleRequest({ method, url }, { writeHead: (c, h) => { r.code = c; r.headers = h; }, end: (b) => { r.body = b; } }, env); return r; };
test.afterEach(() => stopWakePage());

test("off without a valid port", () => {
  assert.equal(startWakePage({}, { env: {} }), false);
  assert.equal(startWakePage({}, { env: { WAKE_PAGE_PORT: "80" } }), false);
});

test("read-only: serves the page, refuses writes and unknown paths", () => {
  assert.equal(call("/?_token=x").code, 200);
  assert.equal(call("/", { method: "POST" }).code, 405);
  assert.equal(call("/config.env").code, 404);
  assert.equal(call("/../config.env").code, 404);
});

test("status only says connected or not", () => {
  assert.deepEqual(JSON.parse(call("/status").body), { connected: false });
});

test("the token appears only in the manifest", () => {
  const env = { WAKE_LINK: "https://8787-abc.instabox.tech/?_token=ibp_secret" };
  assert.equal(JSON.parse(call("/manifest.webmanifest", { env }).body).start_url, "/?_token=ibp_secret");
  assert.equal(JSON.parse(call("/manifest.webmanifest", { env: { WAKE_LINK: "junk" } }).body).start_url, "/");
  for (const u of ["/", "/status"]) assert.ok(!String(call(u, { env }).body).includes("ibp_secret"));
});

test("after a pause, an old socket doesn't count until it reconnects", async () => {
  const o = console.log; console.log = () => {};
  try {
    const sock = { ws: { isOpen: true } }, env = { WAKE_PAGE_PORT: String(20000 + Math.floor(Math.random() * 20000)) };
    assert.equal(startWakePage(sock, { env }), true);
    const now = Date.now();
    assert.equal(botStatus(now).connected, true);
    assert.equal(botStatus(now + 3600e3).connected, false);
    assert.equal(botStatus(now + 3600e3 + 30e3).connected, false);
    sock.ws.isOpen = false;
    assert.equal(botStatus(now + 1).connected, false);
    await new Promise((r) => setTimeout(r, 30));
  } finally { console.log = o; }
});

test("the phone keeps a copy of the page, and that worker is valid and leaks nothing", () => {
  const env = { WAKE_LINK: "https://8787-abc.instabox.tech/?_token=ibp_secret" };
  const sw = call("/sw.js", { env });
  assert.equal(sw.code, 200);
  assert.match(sw.headers["Content-Type"], /javascript/);
  assert.doesNotThrow(() => new Function(sw.body));
  assert.ok(!sw.body.includes("ibp_secret"));
  const page = call("/", { env }).body;
  const script = page.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /machine_cooldown/);
  assert.match(script, /serviceWorker/);
  assert.ok(script.includes(String.raw`_token=([\w.~-]+)`), 'regex survives the template string');
  assert.ok(!page.includes('ibp_secret'));
});
