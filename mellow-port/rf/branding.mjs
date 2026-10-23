// ── visible bot identity ─────────────────────────────────────────────────────
// Stock Mellow-MD hardcodes its old name in places a plugin cannot intercept:
// the connection banner, .version, .repo, .play captions, sticker fallbacks and
// the error report link. This pass rewrites those exact strings in place.
//
// It runs after rf/patch.mjs (container-index.js) and after a manual update
// (rf/update.mjs), so the name survives a pull. Replacements are exact and
// idempotent: an already-branded file is left alone, and a missing anchor only
// logs a warning — it never blocks boot.
//
// A second, runtime pass (brandText/brandContent below) scrubs any remaining
// stock wording from outgoing text and captions, including messages from
// upstream plugins that this file doesn't know about. URLs are left untouched
// so a link can never be corrupted by the rebrand.
//
// Internal identifiers stay Mellow-MD on purpose: the upstream repo URL, the
// `mellow-md/` folder, package name and the `mellow` argument used by plugins
// are plumbing, not bot branding. Renaming those would break updates.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

export const BRAND_NAME = "𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2";
export const BRAND_AUTHOR = "RED FLAG";
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ── runtime scrub for outgoing text ──────────────────────────────────────────
// Match the product name in all common spellings, but never inside a URL.
const URL_TOKEN = /(https?:\/\/[^\s<>"']+)/gi;
const PRODUCT_TOKEN = /\bmellow(?:\s*-\s*|\s+)?md\b/gi;
const STANDALONE_TOKEN = /\bmellow\b/gi;

function scrubSegment(segment) {
  return segment
    .replace(PRODUCT_TOKEN, BRAND_NAME)
    .replace(STANDALONE_TOKEN, BRAND_NAME);
}

/** Replace stock product wording in a visible string. URLs are preserved. */
export function brandText(value) {
  if (typeof value !== "string" || !value) return value;
  return value
    .split(URL_TOKEN)
    .map((part) => (/^https?:\/\//i.test(part) ? part : scrubSegment(part)))
    .join("");
}

const BRANDED_FIELDS = ["text", "caption", "footer", "title", "description", "buttonText"];

/** Return a branded shallow copy of a Baileys message-content object. */
export function brandContent(content) {
  if (typeof content === "string") return brandText(content);
  if (!content || typeof content !== "object" || Array.isArray(content)) return content;
  let next = content;
  for (const key of BRANDED_FIELDS) {
    if (typeof content[key] !== "string") continue;
    const branded = brandText(content[key]);
    if (branded === content[key]) continue;
    if (next === content) next = { ...content };
    next[key] = branded;
  }
  return next;
}


// .repo used to advertise the upstream repo. This build is private, so keep the
// command useful without putting another bot's name/repo in front of the owner.
const REPO_SOURCE = `export default {
  name: "repo",
  description: "Show this build's source policy",
  category: "Bot",
  usage: "repo",
  execute: async (sock, msg) => {
    await sock.sendMessage(msg.key.remoteJid, {
      text: ${JSON.stringify(`${BRAND_NAME}\n\nThis build is private.`)},
    });
  },
};
`;

const OVERRIDES = new Map([
  ["plugins/repo.js", REPO_SOURCE],
]);

// [file, upstream text, branded text]. Keep each `from` as short as possible so
// a small upstream formatting change does not strand the whole file.
const REPLACEMENTS = [
  ["config.js", 'botName: "Mellow MD"', `botName: ${JSON.stringify(BRAND_NAME)}`],
  ["config.js", 'OwnerName: "Mellow"', 'OwnerName: process.env.OWNER_NAME || "RED FLAG"'],

  // Linked-device label shown in WhatsApp.
  ["index.js", 'Browsers.android("Mellow")', `Browsers.android(${JSON.stringify(BRAND_NAME)})`],

  // The "bot is online" message sent to the owner on every connect.
  ["lib/message.js", " MELLOW MD V${version}", " ${config.botName} V${version}"],
  ["lib/message.js", "*Mellow MD is now online*", "*${config.botName} is now online*"],
  ["lib/message.js", "Join for updates: https://t.me/mellowmd", "Powered by ${config.botName}"],

  // Error DMs.
  ["lib/handlers.js", "*Report issues to:* https://t.me/mellowmdgc/2", "*Report issues to:* the bot owner"],

  // Stock menu fallback (the RED FLAG menu command normally overrides this).
  ["plugins/menu.js", "MELLOW MD", '" + config.botName + "'],

  // .version
  [
    "plugins/version.js",
    'import p from "../package.json" with { type: "json" };',
    'import p from "../package.json" with { type: "json" };\nimport config from "../config.js";',
  ],
  ["plugins/version.js", "Mellow MD Version:", "${config.botName} Version:"],

  // .play caption
  [
    "plugins/play.js",
    'import { print } from "../lib/log.js";',
    'import { print } from "../lib/log.js";\nimport config from "../config.js";',
  ],
  ["plugins/play.js", "*© MELLOW MD*", "*© ${config.botName}*"],

  // .sticker fallback pack metadata
  [
    "plugins/sticker.js",
    'import { getDurationFromFile, trimVideo } from "../lib/ffmpeg.js";',
    'import { getDurationFromFile, trimVideo } from "../lib/ffmpeg.js";\nimport config from "../config.js";',
  ],
  ["plugins/sticker.js", 'stickerNameRaw || "Mellow MD"', "stickerNameRaw || config.botName"],
  ["plugins/sticker.js", 'stickerAuthorRaw || "Mellow"', 'stickerAuthorRaw || "RED FLAG"'],

  // .take fallback pack metadata
  [
    "plugins/take.js",
    'import { StickerTypes, createSticker } from "stickers-formatter";',
    'import { StickerTypes, createSticker } from "stickers-formatter";\nimport config from "../config.js";',
  ],
  ["plugins/take.js", 'args[0] || stickerNameRaw || "Mellow MD"', "args[0] || stickerNameRaw || config.botName"],
  ["plugins/take.js", 'args[1] || stickerAuthorRaw || "Mellow"', 'args[1] || stickerAuthorRaw || "RED FLAG"'],

  // Boot-time update check warning (we override .update with rf-update.js).
  ["plugins/update.js", '"Your version of mellow-md is outdated"', '"Your version of the bot is outdated"'],
];

export function applyBranding({ root = ROOT, quiet = false, log = console.log } = {}) {
  const results = [];
  const files = new Set([
    ...REPLACEMENTS.map(([file]) => file),
    ...OVERRIDES.keys(),
  ]);

  for (const rel of files) {
    const abs = path.join(root, rel);
    let src;
    try {
      src = fs.readFileSync(abs, "utf8");
    } catch {
      const result = { file: rel, status: "missing", applied: 0 };
      results.push(result);
      if (!quiet) log(`[RF-BRAND] ! ${rel} — file missing (upstream layout changed)`);
      continue;
    }

    let out = src;
    let applied = 0;
    const missing = [];

    const override = OVERRIDES.get(rel);
    if (override !== undefined) {
      if (out !== override) {
        out = override;
        applied++;
      }
    } else {
      for (const [file, from, to] of REPLACEMENTS) {
        if (file !== rel) continue;
        // Check the target FIRST: import additions contain their source line,
        // so testing `from` first would append the import on every boot.
        if (out.includes(to)) continue;
        if (out.includes(from)) {
          out = out.replace(from, to);
          applied++;
        } else {
          missing.push(from);
        }
      }
    }

    if (out !== src) {
      try {
        fs.writeFileSync(abs, out);
      } catch (e) {
        const result = { file: rel, status: "write-failed", applied: 0, error: e.message };
        results.push(result);
        if (!quiet) console.error(`[RF-BRAND] ✗ ${rel} — ${e.message}`);
        continue;
      }
    }

    const status = applied ? "branded" : missing.length ? "anchor-missing" : "already";
    const result = { file: rel, status, applied, missing };
    results.push(result);
    if (!quiet) {
      const tag = status === "branded" ? "✓" : status === "already" ? "•" : "✗";
      log(`[RF-BRAND] ${tag} ${rel} — ${status}${applied ? ` (${applied})` : ""}`);
      for (const m of missing) log(`[RF-BRAND]   anchor not found: ${JSON.stringify(m)}`);
    }
  }

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = applyBranding();
  const broken = results.filter((r) => r.status === "anchor-missing" || r.status === "write-failed");
  if (broken.length) console.warn(`[RF-BRAND] ${broken.length} file(s) need attention; boot continues.`);
}
