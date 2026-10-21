// Boot-time hooks that need the live socket. The launcher stamps a call to
// attachRf(sock) into Mellow's connection.update "open" handler (see rf/patch.mjs),
// so this runs every time Mellow connects — including after a reconnect, which
// creates a fresh socket.
import { setSock, startScheduler } from "./scheduler.js";
import { getText, contentTypeOf, senderPhoneJid, resolvePhoneJid } from "../lib/helpers.js";
import { cacheMsg } from "../db/queries.js";
import { attachHistorySync } from "./history.js";
import { syncSavedContacts } from "../lib/contact-sync.js";

export async function attachRf(sock) {
  // Scheduler: digest, reminders, deadlines, habits, recurring, birthdays, anime
  // episode DMs, nightly backup. Interval is set once; setSock keeps it pointed at
  // the current (possibly reconnected) socket.
  setSock(sock);
  startScheduler(sock);

  // Listeners bind to THIS socket object; a reconnect makes a new one.
  if (sock.__rfWired) return;
  sock.__rfWired = true;

  // Live message cache → powers NEXUS's "recent messages in this chat" context,
  // .export, and the backfill seed. We store the sender's PHONE jid, not the raw
  // @lid WhatsApp now addresses group members by — otherwise NEXUS sees/tags a
  // meaningless LID number (the "ID errors" in group replies). senderPhoneJid
  // prefers the paired @s.whatsapp.net; resolvePhoneJid is the async LID→PN
  // fallback via Baileys' mapping.
  sock.ev.on("messages.upsert", async (ev) => {
    for (const m of ev?.messages || []) {
      try {
        if (!m?.key?.id || !m.key.remoteJid || m.key.remoteJid === "status@broadcast") continue;
        const text = getText(m.message);
        if (!text) continue;
        let sender = senderPhoneJid(m, sock);
        if (sender && sender.endsWith("@lid")) sender = await resolvePhoneJid(sock, sender);
        const tsSec = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0);
        cacheMsg({
          msg_id: m.key.id,
          chat_id: m.key.remoteJid,
          sender,
          push_name: m.pushName || null,
          type: contentTypeOf(m.message),
          content: text,
          media_path: null,
          from_me: m.key.fromMe ? 1 : 0,
          ts: tsSec > 0 ? tsSec * 1000 : Date.now(),
        });
      } catch { /* caching must never break the socket */ }
    }
  });

  // Antidelete assist: Mellow's handler skips revokes of the account's OWN
  // messages (fromMe) and never sees non-"notify" sync events — catch both here
  // so an enabled antidelete always forwards. Member deletions arriving live
  // ("notify") stay with Mellow's plugin, so nothing gets sent twice.
  sock.ev.on("messages.upsert", async (ev) => {
    try {
      for (const m of ev?.messages || []) {
        if (m?.message?.protocolMessage?.type !== 0) continue;
        if (!m.key?.fromMe && ev.type === "notify") continue; // Mellow's antidelete plugin owns this case
        const { forwardRevocation } = await import("../../plugins/antidelete.js");
        await forwardRevocation(sock, m);
      }
    } catch (e) {
      console.error("[RF] antidelete relay failed:", e.message);
    }
  });

  // Backfill: WhatsApp on-demand / bootstrap history (opt-in via HISTORY_SYNC=1).
  attachHistorySync(sock);

  // Restore the owner's saved contact names from app state. Fire-and-forget:
  // contact sync must never delay or break the live connection.
  void syncSavedContacts(sock);

  console.log(
    "[RF] hooks attached — scheduler + live msg-cache" +
      (process.env.HISTORY_SYNC === "1" ? " + history sync" : ""),
  );
}
