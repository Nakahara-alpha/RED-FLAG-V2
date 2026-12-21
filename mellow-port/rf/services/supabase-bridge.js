// Supabase bridge — lets the owner's Claude assistant talk to him through this
// bot, with Supabase (schema `bot`) as the shared mailbox:
//
//   Claude → WhatsApp: Claude writes rows to bot.outbox. Only rows that have
//     been marked 'approved' are sent — every 30 s, oldest first, 5 at a time,
//     to the owner's own WhatsApp — then marked 'sent' or 'failed'.
//   WhatsApp → Claude: the owner's .done / .note commands insert rows into
//     bot.events, which Claude reads on its next visit.
//
// Safety rules baked in here:
//   • The recipient comes ONLY from OWNER_NUMBER in config.env. Nothing read
//     from the database can choose who gets a message.
//   • 'pending' rows are never sent (the query asks for 'approved' only).
//   • The service key is never logged; errors are logged as short messages.
//   • Any Supabase failure is logged and swallowed — the bot keeps running.
//
// Config (config.env): SUPABASE_URL, SUPABASE_SERVICE_KEY, OWNER_NUMBER.
// If any is missing the bridge stays off and says so once.

export const POLL_MS = 30_000;
export const BATCH = 5;
export const PREFIX = "🤖 ";

const log = (...a) => console.log("[RF-BRIDGE]", ...a);
const warn = (...a) => console.warn("[RF-BRIDGE]", ...a);
const shortErr = (e) => String(e?.message || e?.error_description || e || "unknown error").slice(0, 300);

/** The owner's number from config — digits only. OWNER_NUMBER may be a comma
 *  list (other parts of the bot allow that); the first entry is the owner. */
export function ownerNumber(env = process.env) {
  return String(env.OWNER_NUMBER || "").split(",")[0].replace(/\D/g, "");
}

/** The ONE address the bridge ever sends to. Built from config only. */
export function recipientJid(env = process.env) {
  const n = ownerNumber(env);
  return n ? `${n}@s.whatsapp.net` : null;
}

/** Which settings are missing (names only — never values). */
export function missingConfig(env = process.env) {
  const missing = [];
  if (!String(env.SUPABASE_URL || "").trim()) missing.push("SUPABASE_URL");
  if (!String(env.SUPABASE_SERVICE_KEY || "").trim()) missing.push("SUPABASE_SERVICE_KEY");
  if (!ownerNumber(env)) missing.push("OWNER_NUMBER");
  return missing;
}

// ── the Supabase client ──────────────────────────────────────────────────────
// Created lazily on first use. `persistSession: false` because this is a
// server process with a service key, not a signed-in user: there's no session
// to store or refresh. `.schema('bot')` points every .from() at the bot schema.
let dbPromise = null;
export function getDb({ env = process.env, importer = () => import("@supabase/supabase-js") } = {}) {
  if (!dbPromise) {
    dbPromise = (async () => {
      const { createClient } = await importer();
      const client = createClient(String(env.SUPABASE_URL).trim(), String(env.SUPABASE_SERVICE_KEY).trim(), {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
      return client.schema("bot");
    })();
    // A failed setup (package missing, bad URL) shouldn't stick forever.
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

// ── WhatsApp → Claude: events ────────────────────────────────────────────────
/** Insert one row into bot.events. Never throws: returns { ok, id?, error? }. */
export async function logEvent(kind, { course = null, body = null, meta = {} } = {}, deps = {}) {
  const missing = missingConfig(deps.env);
  if (missing.length) return { ok: false, error: `bridge not configured (missing ${missing.join(", ")})` };
  try {
    const db = await (deps.getDb || getDb)(deps);
    const { data, error } = await db.from("events").insert({ kind, course, body, meta }).select("id").single();
    if (error) throw error;
    return { ok: true, id: data?.id };
  } catch (e) {
    warn(`couldn't log a '${kind}' event: ${shortErr(e)}`);
    return { ok: false, error: shortErr(e) };
  }
}

// ── Claude → WhatsApp: the outbox poller ─────────────────────────────────────
let timer = null;          // the one setInterval handle
let polling = false;       // overlap guard: a slow poll makes the next tick skip
let currentSock = null;    // the live socket (replaced on every reconnect)
let warnedOff = false;
// Rows we already delivered but couldn't mark 'sent' (Supabase hiccup). We keep
// retrying the status update instead of sending the message a second time.
const deliveredUnmarked = new Set();

/** Start (or restart) the poller on a freshly opened connection. Safe to call
 *  on every reconnect: the previous interval is cleared first, so there is only
 *  ever one poller, and it always uses the newest socket. */
export function startBridge(sock, deps = {}) {
  const env = deps.env || process.env;
  const missing = missingConfig(env);
  if (missing.length) {
    if (!warnedOff) log(`off — add ${missing.join(", ")} to config.env to turn it on`);
    warnedOff = true;
    return false;
  }
  currentSock = sock;
  if (timer) clearInterval(timer);
  const setI = deps.setInterval || setInterval;
  timer = setI(() => { void pollOutbox(deps); }, deps.pollMs || POLL_MS);
  timer?.unref?.();
  log(`on — checking the outbox every ${Math.round((deps.pollMs || POLL_MS) / 1000)} s, delivering to the owner's number only`);
  void pollOutbox(deps); // don't make the first approved message wait 30 s
  return true;
}

/** Stop the poller (used by tests; a reconnect just calls startBridge again). */
export function stopBridge() {
  if (timer) clearInterval(timer);
  timer = null;
  currentSock = null;
}

async function markRow(db, id, patch) {
  // Only touch rows that are still 'approved': if someone changed the row
  // meanwhile (e.g. pulled it back to 'pending'), leave their change alone.
  const { error } = await db.from("outbox").update(patch).eq("id", id).eq("status", "approved");
  if (error) throw error;
}

/** One poll: fetch up to 5 approved rows (oldest first), send, mark. */
export async function pollOutbox(deps = {}) {
  if (polling) return { skipped: true };
  polling = true;
  const result = { sent: 0, failed: 0 };
  try {
    const sock = deps.sock || currentSock;
    const to = recipientJid(deps.env);
    if (!sock || !to) return result;
    const db = await (deps.getDb || getDb)(deps);

    const { data: rows, error } = await db.from("outbox")
      .select("id, body")
      .eq("status", "approved")
      .order("created_at", { ascending: true })
      .limit(BATCH);
    if (error) throw error;

    for (const row of rows || []) {
      if (deliveredUnmarked.has(row.id)) {
        // Already on his phone — just finish the bookkeeping.
        try { await markRow(db, row.id, { status: "sent", sent_at: new Date().toISOString(), error: null }); deliveredUnmarked.delete(row.id); }
        catch (e) { warn(`outbox #${row.id}: sent earlier, still can't mark it 'sent': ${shortErr(e)}`); }
        continue;
      }
      const body = String(row.body ?? "").trim();
      try {
        if (!body) throw new Error("empty body");
        await sock.sendMessage(to, { text: PREFIX + body });
      } catch (e) {
        result.failed++;
        warn(`outbox #${row.id}: couldn't send — ${shortErr(e)}`);
        try { await markRow(db, row.id, { status: "failed", error: shortErr(e) }); }
        catch (e2) { warn(`outbox #${row.id}: couldn't mark it 'failed': ${shortErr(e2)}`); }
        continue;
      }
      result.sent++;
      try { await markRow(db, row.id, { status: "sent", sent_at: new Date().toISOString(), error: null }); }
      catch (e) { deliveredUnmarked.add(row.id); warn(`outbox #${row.id}: sent, but couldn't mark it 'sent' (will retry): ${shortErr(e)}`); }
    }
    if (result.sent || result.failed) log(`outbox: ${result.sent} sent, ${result.failed} failed`);
  } catch (e) {
    warn(`outbox check failed: ${shortErr(e)}`);
    result.error = shortErr(e);
  } finally {
    polling = false;
  }
  return result;
}

/** For tests: reset module state. */
export function _resetBridge() {
  stopBridge();
  polling = false;
  warnedOff = false;
  dbPromise = null;
  deliveredUnmarked.clear();
}
