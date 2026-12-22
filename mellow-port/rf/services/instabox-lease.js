// Instabox activity lease: tells Instabox "a task is running" while the bot is
// up, so a quiet chat doesn't count as an idle machine.
//
// This is Instabox's documented way to keep a machine awake during a silent task
// (instabox.sh/docs/idle-suspend.md). The bot renews a short lease while it
// runs; if the bot stops, the lease runs out by itself and the machine can
// pause. It does NOT extend the plan's maximum runtime, and nothing here tries
// to: when a run ends, the machine rests until its cooldown is over.
//
// Off unless both INSTABOX_API_KEY and INSTABOX_MACHINE_ID are in config.env.
export const TTL_SECONDS = 900;             // the lease outlives two missed renewals
export const RENEW_MS = 5 * 60 * 1000;
const API = "https://api.instabox.sh/v1";
const TASK_ID = "redflag-bot";

let timer = null;
let busy = false;
let lastState = null; // log only when something changes, not every 5 minutes

function note(state, line, warn = false) {
  if (state === lastState) return;
  lastState = state;
  (warn ? console.warn : console.log)(`[RF-LEASE] ${line}`);
}

function config(env) {
  const key = String(env.INSTABOX_API_KEY || "").trim();
  const machine = String(env.INSTABOX_MACHINE_ID || "").trim();
  return key && /^m_[a-z0-9]+$/i.test(machine) ? { key, machine } : null;
}

/** Take or renew the lease once. Never throws and never logs the key. */
export async function renewLease({ env = process.env, fetchFn = fetch } = {}) {
  const cfg = config(env);
  if (!cfg) return { ok: false, error: "not configured" };
  if (busy) return { ok: false, error: "already renewing" };
  busy = true;
  try {
    const res = await fetchFn(`${API}/machines/${cfg.machine}/activity-leases/${TASK_ID}`, {
      method: "PUT",
      headers: { "X-API-Key": cfg.key, "Content-Type": "application/json" },
      body: JSON.stringify({ ttlSeconds: TTL_SECONDS }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) {
      note("on", "on: Instabox knows the bot is running, so it won't pause for being idle");
      return { ok: true };
    }
    let code = "";
    try { code = String((await res.json())?.error?.code || "").replace(/[^\w-]/g, "").slice(0, 60); } catch { /* no JSON body */ }
    const error = `HTTP ${res.status}${code ? ` ${code}` : ""}`;
    note(error, `Instabox refused the lease (${error}); trying again in 5 min`, true);
    return { ok: false, error };
  } catch (e) {
    const error = e?.name === "TimeoutError" ? "timed out" : "network error";
    note(error, `couldn't reach Instabox (${error}); trying again in 5 min`, true);
    return { ok: false, error };
  } finally {
    busy = false;
  }
}

/** Start renewing. Safe to call on every reconnect: there is only ever one timer. */
export function startLease(deps = {}) {
  stopLease();
  if (!config(deps.env || process.env)) return false;
  timer = (deps.setInterval || setInterval)(() => { renewLease(deps); }, RENEW_MS);
  timer?.unref?.();
  renewLease(deps);
  return true;
}

export function stopLease() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function _resetLease() { stopLease(); busy = false; lastState = null; }
