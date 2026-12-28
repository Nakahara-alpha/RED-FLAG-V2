// Boot-time hooks that need the live socket. The launcher stamps a call to
// attachRf(sock) into Mellow's connection.update "open" handler (see rf/patch.mjs),
// so this runs every time Mellow connects — including after a reconnect, which
// creates a fresh socket.
import { setSock, startScheduler } from "./scheduler.js";
import { getText, contentTypeOf, senderPhoneJid, resolvePhoneJid, wat, isLiveUpsert, mediaLabel } from "../lib/helpers.js";
import { cacheMsg, bumpStat } from "../db/queries.js";
import { attachHistorySync } from "./history.js";
import { syncSavedContacts } from "../lib/contact-sync.js";
import { checkAntiword } from "./antiword.js";
import { brandContent } from "../branding.mjs";
import { nameOutgoingSticker } from "../lib/sticker-name.js";
import { startSocketHealth } from "./socket-health.js";
import { captureViewOnce, cacheViewOnceMedia } from "../commands/viewonce.js";
import { handleTttMessage } from "../commands/ttt.js";
import { handleCalls } from "../commands/callblock.js";
import { startAutoRestart, noteInbound, checkRelinkRequest } from "./auto-restart.js";
import { noteCommand, reportPreviousStop } from "./blackbox.js";
import { startBridge } from "./supabase-bridge.js";
import { startLease } from "./instabox-lease.js";
import { startWakePage } from "./wake-page.js";
import { watchSoundStickers } from "./sound-stickers.js";
import { claimOwnCommands } from "../lib/own-commands.js";

export async function attachRf(sock) {
  // First, so no message can reach a stock command that we replace.
  try { await claimOwnCommands(); } catch (e) { console.error("[RF] stock commands may answer for ours:", e.message); }
  console.log(`[RF] bot account: ${sock?.user?.id || "?"} (lid: ${sock?.user?.lid || "none"})`);
  // Scheduler: digest, reminders, deadlines, habits, recurring, birthdays, anime
  // episode DMs, nightly backup. Interval is set once; setSock keeps it pointed at
  // the current (possibly reconnected) socket.
  setSock(sock);
  startScheduler(sock);
  // Supabase bridge: deliver Claude's approved outbox messages to the owner.
  // Restarted on every connect so the single poller always uses this socket.
  try { startBridge(sock); } catch (e) { console.error("[RF-BRIDGE] couldn't start:", e.message); }
  // On Instabox: hold an activity lease while the bot runs (off elsewhere).
  try { startLease(); } catch (e) { console.error("[RF-LEASE] couldn't start:", e.message); }
  // The owner's "ON button" page (off unless WAKE_PAGE_PORT is set).
  try { startWakePage(sock); } catch (e) { console.error("[RF-WAKE] couldn't start:", e.message); }
  // Restart every 12 h at a quiet moment, and when nothing has come in for too
  // long; a RELINK file in the bot folder makes it DM you a link code.
  startAutoRestart();
  void checkRelinkRequest(sock).catch((e) => console.error("[RF-RESTART] relink request failed:", e.message));
  // If the last run ended badly (killed, out of memory, server stopped), say so once.
  setTimeout(() => { void reportPreviousStop(sock).catch(() => {}); }, 15000).unref?.();

  // Rebrand safety net: stock plugins and future upstream additions may still
  // contain the old product name. Scrub every outgoing text/caption while
  // preserving URLs, so no visible Mellow wording can slip through.
  if (!sock.__rfBranded && typeof sock.sendMessage === "function") {
    try {
      const sendMessage = sock.sendMessage.bind(sock);
      sock.sendMessage = (jid, content, options) => {
        try { content = brandContent(content); } catch { /* never block a send */ }
        try { content = nameOutgoingSticker(content); } catch { /* never block a send */ }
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

  startSocketHealth(sock);

  // Sound stickers: a reply to one doesn't carry its sound, so remember them.
  try { watchSoundStickers(sock, (await import("@whiskeysockets/baileys")).proto); }
  catch (e) { console.error("[RF-AST] can't watch for sound stickers:", e?.message || e); }

  // Anything arriving (even a message it can't decrypt) proves WhatsApp still
  // delivers to this device; long silence in the daytime triggers a restart.
  sock.ev.on("messages.upsert", (ev) => { if (ev?.messages?.some((m) => isLiveUpsert(ev.type, m))) noteInbound(); });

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
        // Media is remembered too, as a short tag (‹sticker›, ‹photo› caption,
        // ‹voice note 0:07›…), so NEXUS knows it was sent and by whom.
        const media = mediaLabel(m.message);
        if (!text && !media) continue;
        // RF-IN confirms an upsert reached this process; arguments are never logged.
        const prefixes = process.env.PREFIX
          ? String(process.env.PREFIX).split(",").map(p => p.trim()).filter(Boolean)
          : [".", "!"];
        if (text && isLiveUpsert(ev?.type, m) && (prefixes.some(p => text.startsWith(p)) || /^nexus\b/i.test(text.trim()))) {
          noteCommand(text.trim().split(/\s+/)[0]); // name only, for the flight recorder
        }
        if (process.env.RF_DIAG === "1" && text && (prefixes.some(p => text.startsWith(p)) || /^nexus\b/i.test(text.trim()))) {
          const sent = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0);
          const age = sent ? `${Math.round((Date.now() - (sent > 1e12 ? sent : sent * 1000)) / 1000)}s` : "?";
          console.log(`[RF-IN] ${ev.type || "-"} age=${age} chat=${m.key.remoteJid} fromMe=${!!m.key.fromMe} sender=${m.key.participant || m.key.remoteJid} command=${JSON.stringify(text.trim().split(/\s+/)[0].slice(0, 32))}`);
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
          content: media ? (text ? `${media} ${text}` : media) : text,
          media_path: null,
          from_me: m.key.fromMe ? 1 : 0,
          ts: tsSec > 0 ? tsSec * 1000 : Date.now(),
        });
        // Group activity: count live, non-owner text messages once. Replayed
        // history ("append") is skipped so a reconnect cannot double-count.
        if (text && isLiveUpsert(ev?.type, m) && sender && !m.key.fromMe && m.key.remoteJid.endsWith("@g.us")) {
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
    for (const m of ev?.messages || []) {
      try {
        if (!isLiveUpsert(ev?.type, m)) continue; // replayed history is never punished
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
        if (!m.key?.fromMe && isLiveUpsert(ev.type, m)) continue; // Mellow's handler (antidelete plugin) owns live ones
        const { forwardRevocation } = await import("../../plugins/antidelete.js");
        await forwardRevocation(sock, m);
      }
    } catch (e) {
      console.error("[RF] antidelete relay failed:", e.message);
    }
  });

  // View-once: save the media the moment it arrives (so .vv works even after
  // WhatsApp strips the key from replies / deletes opened media), then the
  // optional .antivo auto-forward to the owner's DM. Replayed history ignored.
  sock.ev.on("messages.upsert", async (ev) => {
    for (const m of ev?.messages || []) {
      if (!isLiveUpsert(ev?.type, m)) continue;
      let saved = null;
      try { saved = await cacheViewOnceMedia(sock, m); }
      catch (e) { console.error("[RF-VV] view-once save failed:", e.message); }
      try { await captureViewOnce(sock, m, { prefetched: saved?.buffer }); }
      catch (e) { console.error("[RF] view-once capture failed:", e.message); }
    }
  });

  // Tic-tac-toe: plain-message moves ("5"), accept / join / rematch. Cheap
  // no-op unless a game (or a recent one) exists in that chat.
  sock.ev.on("messages.upsert", async (ev) => {
    for (const m of ev?.messages || []) {
      try { await handleTttMessage(sock, m, ev?.type); }
      catch (e) { console.error("[RF-TTT] move failed:", e.message); }
    }
  });

  // Call block: decline calls from the people / groups on the list (.callblock)
  // the moment they ring. Declining on this linked device ends it everywhere.
  sock.ev.on("call", async (calls) => {
    try { await handleCalls(sock, calls); }
    catch (e) { console.error("[RF-CALL] call block failed:", e.message); }
  });

  // Backfill: WhatsApp on-demand / bootstrap history (opt-in via HISTORY_SYNC=1).
  attachHistorySync(sock);

  // Restore the owner's saved contact names from app state. Fire-and-forget:
  // contact sync must never delay or break the live connection.
  void syncSavedContacts(sock);

  console.log(
    "[RF] hooks attached — scheduler + live msg-cache + antiword + view-once capture + call block + brand scrub" +
      (process.env.HISTORY_SYNC === "1" ? " + history sync" : ""),
  );
}
