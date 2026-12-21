// .done / .note → bot.events (Supabase), so the owner's Claude assistant sees
// them on its next visit. Owner-only: anyone else (groups included) is ignored
// silently. "Owner" means the sender's number equals OWNER_NUMBER (first entry).
import { reply, senderPhoneJid, jidNum, PREFIX } from "../lib/helpers.js";
import { logEvent, ownerNumber, missingConfig } from "../services/supabase-bridge.js";

/** True only when this message was sent by OWNER_NUMBER. */
export function isBridgeOwner(msg, sock, env = process.env) {
  const owner = ownerNumber(env);
  if (!owner || !msg?.key) return false;
  return jidNum(senderPhoneJid(msg, sock)) === owner;
}

/** `.done <course>` → event kind 'done', course in capitals. */
async function handleDone(sock, msg, args, deps = {}) {
  if (!isBridgeOwner(msg, sock, deps.env)) return; // not the owner: ignore
  const course = args.join(" ").trim().toUpperCase();
  if (!course) return reply(sock, msg, `Usage: *${PREFIX()}done <course>* — e.g. ${PREFIX()}done csc201`);
  const r = await (deps.logEvent || logEvent)("done", { course, meta: { via: "whatsapp" } });
  return reply(sock, msg, r.ok ? `Logged: ${course} ✅` : `⚠️ Couldn't log that for Claude (${r.error}). Try again in a bit.`);
}

/** The Claude half of `.note <text>`: event kind 'note' with the full text.
 *  Returns null — nothing sent, caller keeps its old reply — when the sender
 *  isn't the owner or the bridge isn't configured. */
export async function noteForClaude(sock, msg, args, deps = {}) {
  if (!isBridgeOwner(msg, sock, deps.env)) return null;
  if (missingConfig(deps.env).length) return null;
  const body = args.join(" ").trim();
  if (!body) return null;
  return (deps.logEvent || logEvent)("note", { body, meta: { via: "whatsapp" } });
}

export const commands = [
  { name: "done", execute: handleDone },
];
