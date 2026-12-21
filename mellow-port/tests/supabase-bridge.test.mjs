import test from "node:test";
import assert from "node:assert/strict";
import {
  startBridge, stopBridge, pollOutbox, logEvent, recipientJid, missingConfig, _resetBridge, PREFIX,
} from "../rf/services/supabase-bridge.js";

const ENV = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_KEY: "sk-secret-123", OWNER_NUMBER: "2348012345678" };

// A tiny stand-in for supabase-js: records every query and answers from `rows`.
function fakeDb({ rows = [], failSelect = null, failUpdate = null, failInsert = null } = {}) {
  const calls = [];
  const table = new Map(rows.map((r) => [r.id, { ...r }]));
  const db = {
    calls,
    table,
    from(name) {
      const q = { table: name, op: "select", filters: [], order: null, limit: null, payload: null };
      calls.push(q);
      const b = {
        select(cols) { if (q.op === "select") q.cols = cols; return b; },
        insert(p) { q.op = "insert"; q.payload = p; return b; },
        update(p) { q.op = "update"; q.payload = p; return b; },
        eq(col, val) { q.filters.push([col, val]); return b; },
        order(col, o) { q.order = [col, o]; return b; },
        limit(n) { q.limit = n; return b; },
        single() { return b; },
        then(res, rej) { return Promise.resolve(run(q)).then(res, rej); },
      };
      return b;
    },
  };
  function run(q) {
    if (q.op === "insert") return failInsert ? { data: null, error: { message: failInsert } } : { data: { id: 77 }, error: null };
    if (q.op === "update") {
      if (failUpdate) return { error: { message: failUpdate } };
      const id = q.filters.find(([c]) => c === "id")?.[1];
      const r = table.get(id);
      if (r && q.filters.every(([c, v]) => r[c] === v)) Object.assign(r, q.payload);
      return { error: null };
    }
    if (failSelect) return { data: null, error: { message: failSelect } };
    let out = [...table.values()].filter((r) => q.filters.every(([c, v]) => r[c] === v));
    out.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return { data: out.slice(0, q.limit ?? out.length).map(({ id, body }) => ({ id, body })), error: null };
  }
  return db;
}
const fakeSock = ({ fail = null } = {}) => {
  const sent = [];
  return { sent, sendMessage: async (jid, content) => { if (fail) throw new Error(fail); sent.push({ jid, text: content.text }); } };
};
const row = (id, status, body, t) => ({ id, status, body, created_at: `2026-12-21T10:0${t}:00Z`, recipient: "999@s.whatsapp.net" });
const quiet = async (fn) => { const o = { log: console.log, warn: console.warn }; const lines = []; console.log = console.warn = (...a) => lines.push(a.join(" ")); try { await fn(); } finally { Object.assign(console, o); } return lines; };

test.beforeEach(() => _resetBridge());

test("recipient comes from OWNER_NUMBER only (first entry, digits)", () => {
  assert.equal(recipientJid({ OWNER_NUMBER: "+234 801 234 5678, 111" }), "2348012345678@s.whatsapp.net");
  assert.equal(recipientJid({}), null);
  assert.deepEqual(missingConfig({}), ["SUPABASE_URL", "SUPABASE_SERVICE_KEY", "OWNER_NUMBER"]);
});

test("sends only approved rows, oldest first, max 5, with the 🤖 prefix, to the owner; marks them sent", async () => {
  const db = fakeDb({ rows: [
    row(1, "pending", "not yet", 1), row(2, "approved", "second", 3), row(3, "approved", "first", 2),
    row(4, "sent", "old", 0), ...[5, 6, 7, 8, 9].map((i) => row(i, "approved", `n${i}`, i)),
  ] });
  const sock = fakeSock();
  await quiet(() => pollOutbox({ env: ENV, sock, getDb: async () => db }));
  const sel = db.calls[0];
  assert.deepEqual(sel.filters, [["status", "approved"]]);
  assert.deepEqual(sel.order, ["created_at", { ascending: true }]);
  assert.equal(sel.limit, 5);
  assert.deepEqual(sock.sent.map((s) => s.text), [`${PREFIX}first`, `${PREFIX}second`, `${PREFIX}n5`, `${PREFIX}n6`, `${PREFIX}n7`]);
  assert.ok(sock.sent.every((s) => s.jid === "2348012345678@s.whatsapp.net"), "never the row's own recipient");
  assert.equal(db.table.get(3).status, "sent");
  assert.ok(db.table.get(3).sent_at);
  assert.equal(db.table.get(1).status, "pending", "pending rows are never touched");
  assert.equal(db.table.get(8).status, "approved", "6th+ wait for the next poll");
});

test("a send error marks the row failed with the error text", async () => {
  const db = fakeDb({ rows: [row(1, "approved", "hi", 1)] });
  await quiet(() => pollOutbox({ env: ENV, sock: fakeSock({ fail: "not connected" }), getDb: async () => db }));
  assert.equal(db.table.get(1).status, "failed");
  assert.equal(db.table.get(1).error, "not connected");
});

test("a sent message whose 'sent' update fails is not sent again on the next poll", async () => {
  const db = fakeDb({ rows: [row(1, "approved", "once", 1)], failUpdate: "timeout" });
  const sock = fakeSock();
  await quiet(() => pollOutbox({ env: ENV, sock, getDb: async () => db }));
  await quiet(() => pollOutbox({ env: ENV, sock, getDb: async () => db }));
  assert.equal(sock.sent.length, 1);
});

test("polls never overlap", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const db = fakeDb({ rows: [row(1, "approved", "x", 1)] });
  const slowDb = async () => { await gate; return db; };
  const first = pollOutbox({ env: ENV, sock: fakeSock(), getDb: slowDb });
  const second = await pollOutbox({ env: ENV, sock: fakeSock(), getDb: slowDb });
  assert.deepEqual(second, { skipped: true });
  release();
  await quiet(() => first);
});

test("a Supabase failure is logged (without the key) and never thrown", async () => {
  const lines = await quiet(async () => {
    const r = await pollOutbox({ env: ENV, sock: fakeSock(), getDb: async () => fakeDb({ failSelect: "permission denied for schema bot" }) });
    assert.match(r.error, /permission denied/);
    const e = await logEvent("note", { body: "x" }, { env: ENV, getDb: async () => { throw new Error("network down"); } });
    assert.deepEqual(e, { ok: false, error: "network down" });
  });
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((l) => !l.includes(ENV.SUPABASE_SERVICE_KEY)));
});

test("logEvent inserts kind/course/body/meta", async () => {
  const db = fakeDb();
  const r = await logEvent("done", { course: "CSC201", meta: { via: "whatsapp" } }, { env: ENV, getDb: async () => db });
  assert.deepEqual(r, { ok: true, id: 77 });
  assert.equal(db.calls[0].table, "events");
  assert.deepEqual(db.calls[0].payload, { kind: "done", course: "CSC201", body: null, meta: { via: "whatsapp" } });
});

test("reconnects keep exactly one poller, using the newest socket", async () => {
  const timers = [];
  const deps = {
    env: ENV, getDb: async () => fakeDb(),
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
  };
  const realClear = globalThis.clearInterval;
  globalThis.clearInterval = (t) => { if (t) t.cleared = true; };
  try {
    await quiet(async () => { startBridge(fakeSock(), deps); startBridge(fakeSock(), deps); startBridge(fakeSock(), deps); });
    assert.equal(timers.length, 3);
    assert.equal(timers.filter((t) => !t.cleared).length, 1);
    assert.equal(timers[2].ms, 30000);
  } finally {
    stopBridge();
    globalThis.clearInterval = realClear;
  }
});

test("bridge stays off (no poller) when config is missing", async () => {
  let made = 0;
  const lines = await quiet(() => { assert.equal(startBridge(fakeSock(), { env: { OWNER_NUMBER: "1" }, setInterval: () => { made++; } }), false); });
  assert.equal(made, 0);
  assert.match(lines.join("\n"), /SUPABASE_URL, SUPABASE_SERVICE_KEY/);
});

// ── the commands ─────────────────────────────────────────────────────────────
import { loadModule } from "./support.mjs";
// Objects made inside the sandboxed module have a different prototype; compare plain copies.
const plain = (v) => JSON.parse(JSON.stringify(v));

const OWNER = "2348012345678";
const sockOn = (num) => ({ user: { id: `${num}:3@s.whatsapp.net` } });
const ownerMsg = { key: { fromMe: true, remoteJid: `${OWNER}@s.whatsapp.net` } };
const groupMember = { key: { fromMe: false, remoteJid: "123@g.us", participant: "2347000000000@s.whatsapp.net" } };

async function loadCommands({ env = ENV, logEventImpl } = {}) {
  const replies = [];
  const events = [];
  const helpers = {
    reply: async (_s, _m, text) => { replies.push(text); },
    jidNum: (j) => String(j || "").split("@")[0].split(":")[0],
    senderPhoneJid: (msg, sock) => (msg.key.fromMe ? `${String(sock.user.id).split(":")[0]}@s.whatsapp.net` : msg.key.participant || msg.key.remoteJid),
    PREFIX: () => ".",
  };
  const bridge = {
    ownerNumber: (e = env) => String(e.OWNER_NUMBER || "").split(",")[0].replace(/\D/g, ""),
    missingConfig: (e = env) => ["SUPABASE_URL", "SUPABASE_SERVICE_KEY"].filter((k) => !e[k]),
    logEvent: logEventImpl || (async (kind, data) => { events.push({ kind, ...data }); return { ok: true, id: 1 }; }),
  };
  const mod = await loadModule("rf/commands/bridge.js", {
    stubs: { "../lib/helpers.js": helpers, "../services/supabase-bridge.js": bridge },
    globals: { process: { env } },
  });
  return { mod, replies, events };
}

test(".done (owner) logs a 'done' event with the course in capitals", async () => {
  const { mod, replies, events } = await loadCommands();
  await mod.commands.find((c) => c.name === "done").execute(sockOn(OWNER), ownerMsg, ["csc", "201"]);
  assert.deepEqual(plain(events), [{ kind: "done", course: "CSC 201", meta: { via: "whatsapp" } }]);
  assert.deepEqual(replies, ["Logged: CSC 201 ✅"]);
});

test(".done from anyone else (a group member) is ignored silently", async () => {
  const { mod, replies, events } = await loadCommands();
  await mod.commands.find((c) => c.name === "done").execute(sockOn(OWNER), groupMember, ["csc201"]);
  assert.equal(events.length, 0);
  assert.equal(replies.length, 0);
});

test(".done on a bot linked to a different number than OWNER_NUMBER ignores the bot's own messages", async () => {
  const { mod, events } = await loadCommands();
  await mod.commands.find((c) => c.name === "done").execute(sockOn("2349999999999"), ownerMsg, ["csc201"]);
  assert.equal(events.length, 0);
});

test(".done reports a Supabase failure instead of crashing", async () => {
  const { mod, replies } = await loadCommands({ logEventImpl: async () => ({ ok: false, error: "network down" }) });
  await mod.commands.find((c) => c.name === "done").execute(sockOn(OWNER), ownerMsg, ["mth101"]);
  assert.match(replies[0], /Couldn't log that for Claude \(network down\)/);
});

test("noteForClaude: owner → 'note' event with the full text; others / bridge off → nothing", async () => {
  const { mod, events } = await loadCommands();
  const r = await mod.noteForClaude(sockOn(OWNER), ownerMsg, ["test"]);
  assert.deepEqual(plain(r), { ok: true, id: 1 });
  assert.deepEqual(plain(events), [{ kind: "note", body: "test", meta: { via: "whatsapp" } }]);
  assert.equal(await mod.noteForClaude(sockOn(OWNER), groupMember, ["hi"]), null);
  const off = await loadCommands({ env: { OWNER_NUMBER: OWNER } });
  assert.equal(await off.mod.noteForClaude(sockOn(OWNER), ownerMsg, ["hi"]), null);
  assert.equal(off.events.length, 0);
});
