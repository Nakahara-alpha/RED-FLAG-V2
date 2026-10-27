// Boot-time hooks that need the live socket. The launcher stamps a call to
// attachRf(sock) into Mellow's connection.update "open" handler (see rf/patch.mjs),
// so this runs every time Mellow connects — including after a reconnect, which
// creates a fresh socket.
import { setSock, startScheduler } from "./scheduler.js";
import { getText, contentTypeOf, senderPhoneJid, resolvePhoneJid, jidNum, wat } from "../lib/helpers.js";
import { cacheMsg, bumpStat } from "../db/queries.js";
import { attachHistorySync } from "./history.js";
import { syncSavedContacts } from "../lib/contact-sync.js";
import { checkAntiword } from "./antiword.js";
import { brandContent } from "../branding.mjs";

export async function attachRf(sock) {
  console.log(`[RF] bot account: ${sock?.user?.id || "?"} (lid: ${sock?.user?.lid || "none"})`);
  // Scheduler: digest, reminders, deadlines, habits, recurring, birthdays, anime
  // episode DMs, nightly backup. Interval is set once; setSock keeps it pointed at
  // the current (possibly reconnected) socket.
  setSock(sock);
  startScheduler(sock);

  // Rebrand safety net: stock plugins and future upstream additions may still
  // contain the old product name. Scrub every outgoing text/caption while
  // preserving URLs, so no visible Mellow wording can slip through.
  if (!sock.__rfBranded && typeof sock.sendMessage === "function") {
    try {
      const sendMessage = sock.sendMessage.bind(sock);
      sock.sendMessage = (jid, content, options) => {
        try { content = brandContent(content); } catch { /* never block a send */ }
        return sendMessage(jid, content, options);
      };
      sock.__rfBranded = true;
    } catch (err) {
      console.warn(`[RF] brand scrub unavailable: ${err.message}`);
    }
  }

  // Listeners bind to THIS socket object; a reconnect makes a new one.
  if (sock.__rfWired) return;
  sock.__rfWired = true;

  // Baileys 7 can go "deaf": the socket stays open, sends work, but no
  // messages.upsert events arrive and connection.update never fires close
  // (WhiskeySockets/Baileys#2491). A quiet chat is normal, so a silence timer
  // alone would restart healthy bots. Probe the receive path with onWhatsApp;
  // only exit when the socket has been silent AND the probe fails. PM2 then
  // starts a genuinely fresh process, which is the only reliable recovery.
  sock.__rfLastInbound = Date.now();
  const ownNumber = jidNum(sock?.user?.id);
  if (ownNumber && typeof sock.onWhatsApp === "function" && !sock.__rfWatchdog) {
    sock.__rfWatchdog = setInterval(async () => {
      try {
        if (sock.__rfWatchdogStopping) return;
        if (!sock?.ws || Number(sock.ws.readyState) !== 1) return;
        if (Date.now() - (sock.__rfLastInbound || 0) < 2 * 60 * 1000) return;
        await Promise.race([
          sock.onWhatsApp(ownNumber),
          new Promise((_, reject) => setTimeout(() => reject(new Error("probe timeout")), 20000)),
        ]);
        sock.__rfLastInbound = Date.now();
      } catch (e) {
        // A message can arrive while the probe is in flight; don't kill a
        // socket that just proved it is receiving.
        if (Date.now() - (sock.__rfLastInbound || 0) < 30000) return;
        sock.__rfWatchdogStopping = true;
        clearInterval(sock.__rfWatchdog);
        console.error(`[RF] deaf session detected (${e.message}) — exiting for a clean PM2 restart`);
        try { sock.end?.(new Error("deaf-session")); } catch {}
        setTimeout(() => process.exit(1), 500);
      }
    }, 45000);
    sock.__rfWatchdog.unref?.();
    console.log("[RF] deaf-session watchdog armed");
  }

  sock.ev.on("connection.update", ({ connection }) => {
    if (connection === "close") {
      sock.__rfWatchdogStopping = true;
      if (sock.__rfWatchdog) clearInterval(sock.__rfWatchdog);
      sock.__rfWatchdog = null;
    }
  });

  // Live message cache → powers NEXUS's "recent messages in this chat" context,
  // .export, and the backfill seed. We store the sender's PHONE jid, not the raw
  // @lid WhatsApp now addresses group members by — otherwise NEXUS sees/tags a
  // meaningless LID number (the "ID errors" in group replies). senderPhoneJid
  // prefers the paired @s.whatsapp.net; resolvePhoneJid is the async LID→PN
  // fallback via Baileys' mapping.
  sock.ev.on("messages.upsert", async (ev) => {
    sock.__rfLastInbound = Date.now();
    for (const m of ev?.messages || []) {
      try {
        if (!m?.key?.id || !m.key.remoteJid || m.key.remoteJid === "status@broadcast") continue;
        const text = getText(m.message);
        if (!text) continue;
        // Socket-level proof that a command reached the bot. This is logged
        // BEFORE Mellow's handler, so "no [RF-IN]" means WhatsApp never
        // delivered the message to this process; "[RF-IN] but no [RF] command"
        // means Mellow's handler crashed/gated it.
        const prefixes = process.env.PREFIX
          ? String(process.env.PREFIX).split(",").map(p => p.trim()).filter(Boolean)
          : [".", "!"];
        if (process.env.RF_DIAG === "1" && (prefixes.some(p => text.startsWith(p)) || /^nexus\b/i.test(text.trim()))) {
          console.log(`[RF-IN] ${ev.type || "-"} chat=${m.key.remoteJid} fromMe=${!!m.key.fromMe} sender=${m.key.participant || m.key.remoteJid} text=${JSON.stringify(text.slice(0, 100))}`);
        }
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
        // Group activity: count live, non-owner text messages once. Replayed
        // history ("append") is skipped so a reconnect cannot double-count.
        if (ev?.type === "notify" && sender && !m.key.fromMe && m.key.remoteJid.endsWith("@g.us")) {
          bumpStat(m.key.remoteJid, sender, wat().hour());
        }
      } catch { /* caching must never break the socket */ }
    }
  });

  // Antiword: enforce on live group messages. Kept here rather than in Mellow's
  // handler so it also covers groups where commands are public and plain chat
  // that never reaches a command. `append`/history replay is ignored so a
  // reconnect never retroactively deletes old messages.
  sock.ev.on("messages.upsert", async (ev) => {
    if (ev?.type === "append") return;
    for (const m of ev?.messages || []) {
      try {
        if (!m?.key?.id || !m.key.remoteJid || m.key.remoteJid === "status@broadcast") continue;
        if (m.key.fromMe) continue;
        const body = getText(m.message);
        if (!body) continue;
        await checkAntiword(sock, m, body);
      } catch (e) {
        console.error("[RF] antiword check failed:", e.message);
      }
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
    "[RF] hooks attached — scheduler + live msg-cache + antiword + brand scrub" +
      (process.env.HISTORY_SYNC === "1" ? " + history sync" : ""),
  );
}
