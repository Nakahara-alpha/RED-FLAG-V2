import test from "node:test";
import assert from "node:assert/strict";
import { renewLease, startLease, stopLease, _resetLease, TTL_SECONDS, RENEW_MS } from "../rf/services/instabox-lease.js";

const ENV = { INSTABOX_API_KEY: "ib-secret-1", INSTABOX_MACHINE_ID: "m_abc123" };
const quiet = async (fn) => { const o = { log: console.log, warn: console.warn }; const lines = []; console.log = console.warn = (...a) => lines.push(a.join(" ")); try { await fn(); } finally { Object.assign(console, o); } return lines; };
test.beforeEach(() => _resetLease());

test("renews the documented lease for this machine, logging once", async () => {
  const calls = [];
  const fetchFn = async (url, o) => { calls.push({ url, o }); return { ok: true, status: 200 }; };
  const lines = await quiet(async () => { await renewLease({ env: ENV, fetchFn }); await renewLease({ env: ENV, fetchFn }); });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://api.instabox.sh/v1/machines/m_abc123/activity-leases/redflag-bot");
  assert.equal(calls[0].o.method, "PUT");
  assert.deepEqual(JSON.parse(calls[0].o.body), { ttlSeconds: TTL_SECONDS });
  assert.equal(lines.length, 1);
  assert.ok(TTL_SECONDS >= 30 && TTL_SECONDS <= 3600 && TTL_SECONDS * 1000 > 2 * RENEW_MS);
});

test("failures never throw and never log the key", async () => {
  const lines = await quiet(async () => {
    const a = await renewLease({ env: ENV, fetchFn: async () => ({ ok: false, status: 403, json: async () => ({ error: { code: "missing_scope" } }) }) });
    assert.deepEqual(a, { ok: false, error: "HTTP 403 missing_scope" });
    const b = await renewLease({ env: ENV, fetchFn: async () => { throw new Error(`bad header ${ENV.INSTABOX_API_KEY}`); } });
    assert.deepEqual(b, { ok: false, error: "network error" });
  });
  assert.equal(lines.length, 2);
  assert.ok(lines.every((l) => !l.includes(ENV.INSTABOX_API_KEY)));
});

test("off without a key or with a bad machine id", async () => {
  const fetchFn = async () => { throw new Error("must not be called"); };
  const never = () => { throw new Error("no timer expected"); };
  assert.equal(startLease({ env: {}, fetchFn, setInterval: never }), false);
  assert.equal(startLease({ env: { ...ENV, INSTABOX_MACHINE_ID: "../x" }, fetchFn, setInterval: never }), false);
});

test("reconnects keep one timer", async () => {
  const timers = [], real = globalThis.clearInterval;
  globalThis.clearInterval = (t) => { if (t) t.cleared = true; };
  const deps = { env: ENV, fetchFn: async () => ({ ok: true, status: 200 }), setInterval: (fn, ms) => { const t = { ms, unref() {} }; timers.push(t); return t; } };
  try {
    await quiet(async () => { startLease(deps); startLease(deps); await new Promise((r) => setImmediate(r)); });
    assert.equal(timers.filter((t) => !t.cleared).length, 1);
    assert.equal(timers[0].ms, RENEW_MS);
  } finally { stopLease(); globalThis.clearInterval = real; }
});
