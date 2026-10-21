// Mellow disables history sync, and Baileys only starts app-state sync from its
// history-sync state machine. WhatsApp's saved contact names live in app-state
// contact actions, not in the push-name `contacts.update` events, so without a
// replay the contacts table only ever sees profile names. This asks Baileys to
// replay app state once per process; the local app-state version makes it cheap
// (and event-free) when it is already current.
export const APP_STATE_COLLECTIONS = [
  "critical_block",
  "critical_unblock_low",
  "regular_high",
  "regular_low",
  "regular",
];

let started = false;

export async function syncSavedContacts(sock) {
  if (started) return;
  if (typeof sock?.resyncAppState !== "function") return;
  started = true;
  try {
    await sock.resyncAppState(APP_STATE_COLLECTIONS, true);
    console.log("[RF] app-state contact sync complete — saved names should now be in the store");
  } catch (e) {
    started = false; // allow the next reconnect to retry
    console.error("[RF] app-state contact sync failed:", e.message);
  }
}
