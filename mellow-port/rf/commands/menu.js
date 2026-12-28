// Menu + per-command help. Single source of truth: SECTIONS below drives both
// the !menu listing and !help <command> details. Banner: img.jpg in the bot
// root or rf/data (legacy menu-banner.jpg still works); text-only if missing.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { reply, PREFIX, fmtDuration } from '../lib/helpers.js';
import { rows as menuRows } from '../lib/menu-style.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Root img.jpg wins so the owner can swap the panel image without rebuilding
// the zip; rf/data/img.jpg is the packaged default.
const BANNER_CANDIDATES = [
  path.join(process.cwd(), 'img.jpg'),
  path.join(process.cwd(), '..', 'img.jpg'),
  // Absolute fallbacks that work even if PM2 starts with an unexpected cwd:
  // __dirname is <bot>/rf/commands, so ../../ is <bot>/ and ../../../ is the
  // container root (/home/container).
  path.join(__dirname, '../../img.jpg'),
  path.join(__dirname, '../../../img.jpg'),
  path.join(__dirname, '../data/img.jpg'),
  path.join(__dirname, '../data/menu-banner.jpg'),
  path.join(process.cwd(), 'data/menu-banner.jpg'),
];
function findBanner() {
  for (const file of BANNER_CANDIDATES) {
    try { if (fs.statSync(file).isFile()) return file; } catch {}
  }
  return null;
}
// The owner's reference menu is ONE message: banner image + the complete menu
// caption. Do not split the header from the sections.

// [name, usage, description, example, aliases?]
const SECTIONS = [
  ['🛡️', 'PROTECTION', [
    ['antidelete', 'antidelete on/off · all <number>', 'Deleted msgs → your DM (per chat) or all → one number', 'antidelete all 2348012345678'],
    ['antiword', 'antiword add/remove/list/on/off', 'Banned-word filter for this group', 'antiword add spoiler'],
    ['antilink', 'antilink on/off · whitelist add <pat>', 'Delete links, warn → kick repeaters', 'antilink whitelist add youtube.com'],
    ['vv', 'vv [me] (reply to view-once)', 'Re-open a view-once (photo/video/voice/text)', 'reply → vv me'],
    ['vo', 'vo <text> · (reply) · to <number> <text>', 'Send a view-once TEXT', 'vo the wifi password is 1234', ['votext', 'once']],
    ['antivo', 'antivo on/off · global on/off · mode all/text · to me|here|<number>', 'Auto-save view-once msgs to your DM, or any chat/number you pick', 'antivo to 2348012345678', ['antiviewonce', 'avo']],
    ['callblock', 'callblock [@user|reply|number] · group · list · off <n> · all on|off · msg <text>', "Auto-end calls from chosen people/groups, or all calls (do-not-disturb)", 'callblock @user', ['blockcall', 'blockcalls', 'anticall', 'nocall']],
  ]],
  ['💾', 'SAVE & CAPTURE', [
    ['pin', 'pin [tag] (reply) · pin get <id>', 'Save a replied msg (text or media)', 'reply → pin recipes'],
    ['pins', 'pins [tag] [page]', 'List saved pins', 'pins recipes'],
    ['findpin', 'findpin <keyword>', 'Search pin text', 'findpin wifi password'],
    ['unpin', 'unpin <id>', 'Remove a pin (deletes its media)', 'unpin 3'],
    ['idea', 'idea <text> · idea del <id>', 'Zero-friction thought dump', 'idea app that rates jollof'],
    ['ideas', 'ideas [page|keyword]', 'List/search captures', 'ideas jollof'],
    ['later', 'later <url> [note] (or reply)', 'Stash a link to read later', 'later https://x.yz must read'],
    ['readlist', 'readlist [unread] [page]', 'Your read-later stash', 'readlist unread'],
    ['read', 'read <id>', 'Re-send a stashed link', 'read 2'],
    ['readdone', 'readdone <id>', 'Mark a stashed link read', 'readdone 2'],
    ['readdel', 'readdel <id>', 'Delete from the stash', 'readdel 2'],
    ['note', 'note <tag> <text>', 'Save a tagged note', 'note ideas buy whiteboard'],
    ['notes', 'notes [tag] · notes del <id>', 'Browse notes by tag', 'notes ideas'],
  ]],
  ['✅', 'PRODUCTIVITY', [
    ['todo', 'todo add [!high] <task> · done/del/clear', 'Personal task list', 'todo add !high submit CSC201', ['todos']],
    ['pomo', 'pomo [work] [break] [cycles] · stop/status', 'Pomodoro timer, DMs each phase', 'pomo 50 10 4', ['pomodoro']],
    ['every', 'every 1h|day 9pm|monday 8am <text>', 'Recurring reminder (WAT)', 'every monday 8am gym'],
    ['recurring', 'recurring', 'List recurring reminders', 'recurring'],
    ['task', 'task daily 9am <command> · task monday 8am … · task every 2h … · task at 18:30 … · task daily 8am ask <instruction> · task list · task stop <id>', 'Schedule any command (or NEXUS) here, once or on repeat', 'task daily 9am airing', ['tasks', 'cron']],
    ['remind', 'remind <duration> <text>', 'One-shot reminder', 'remind 2h call mum'],
    ['remindme', 'remindme <duration> (reply)', 'Resend a replied msg later', 'reply → remindme 3h'],
    ['schedule', 'schedule <when> | <message>', 'Send a msg to THIS chat later', 'schedule 18:30 | standup!'],
    ['scheduled', 'scheduled', 'List pending scheduled msgs', 'scheduled'],
    ['unschedule', 'unschedule <id>', 'Cancel a scheduled msg', 'unschedule 3'],
  ]],
  ['🎓', 'UNI', [
    ['tt', 'tt add <day> <start-end> <course> [@ loc]', 'Weekly timetable', 'tt add mon 08:00-10:00 MTH202 @ LT1', ['timetable']],
    ['today', 'today', "Today's classes", 'today'],
    ['next', 'next', 'Next class + countdown', 'next'],
    ['due', 'due add <course> | <task> | <when>', 'Deadlines, auto 24h/2h reminders', 'due add CSC201 | hw2 | 10/07 18:00'],
    ['gpa', 'gpa <units> <grade> ... [save <sem>]', '5.0-scale GPA + CGPA history', 'gpa 3 A 2 B save 2025-1', ['cgpa']],
    ['exam', 'exam add <course> <date>', 'Store exam dates', 'exam add CSC201 2026-07-20 09:00'],
    ['countdown', 'countdown', 'Days until each exam', 'countdown'],
    ['pq', 'pq <course> [year] · pq setdir <path>', 'Send past-question PDFs', 'pq csc201 2023'],
  ]],
  ['🤖', 'AI', [
    ['transcribe', 'transcribe (reply to voice note)', 'Voice note → text', 'reply → transcribe', ['vn']],
    ['ai', 'ai <prompt>', 'Ask the AI anything', 'ai explain OSI layers briefly', ['ask', 'gpt']],
    ['aimodel', 'aimodel [status|list|provider ...] · aimodel sonnet|haiku|opus', 'Owner-only: switch AI provider and Claude model', 'aimodel use claude sonnet', ['model', 'setmodel', 'aiprovider', 'provider']],
    ['backfill', 'backfill <count> · status', 'Pull older WhatsApp messages into the cache (DMs only)', 'backfill 100', ['history']],
  ]],
  ['🎨', 'MEDIA', [
    ['sticker', 'sticker (reply to image/video)', 'Make a sticker', 'reply → sticker', ['s']],
    ['nsticker', 'nsticker · n sticker (reply to image/video)', 'No-crop sticker (keeps the whole frame)', 'reply → nsticker', ['nstick', 'stickerfull', 'sfull', 'nocrop', 'n']],
    ['p', 'p <query> [count] [from <start>] · p sticker <query> [count] [from <start>]', 'Pinterest images or stickers, random unless you give a start', 'p sticker jjba 20 from 51', ['pinterest', 'pint']],
    ['gif', 'gif <query> [count] [from <start>] · gif sticker <query> [count] [from <start>]', 'Giphy GIFs or stickers, random unless you give a start', 'gif sticker cat 5 from 21', ['giphy']],
    ['asticker', 'asticker (reply to video) · (reply to voice note, then sticker/image) · crop [bottom left|right|2x|30% 80%] · 1:05 · video 0:12 · sound 1:05 · 8s · on a sound sticker: audio [mp3] · mute · grab', 'Sound stickers — make, extract the sound, or mute', 'reply → asticker crop right video 0:12 sound 1:05 6s', ['astick', 'astik', 'soundsticker', 'ssticker']],
    ['cut', 'cut 0:30 1:15 · cut 0:30 · cut first/last 20s · cut out 0:30 0:45 (reply to audio/video)', 'Cut a voice note, song or video sound', 'reply → cut 0:30 1:15 fade', ['trim']],
    ['audio', 'audio slowed · super slowed · daycore · sped up · nightcore · lofi · vaporwave · phonk · reverb · stadium · cave · underwater · next room · 8d · phone · radio · megaphone · 8bit · chipmunk · deep · demon · robot · alien · whisper · karaoke · reverse · flanger · tremolo · speed 1.5 · pitch -3 · bass 1-3 · louder · quieter · volume 150% · fade [in|out] (reply to audio/video)', 'Audio versions: nightcore, slowed, lofi, demon…', 'reply → audio slowed reverb', ['aedit']],
    ['join', 'join (reply to the first audio, then to the second) · join cancel', 'Join two audios into one', 'reply → join', ['merge']],
    ['toimg', 'toimg (reply to sticker)', 'Sticker → image', 'reply → toimg'],
    ['qr', 'qr <text>', 'Generate a QR code', 'qr https://mysite.com'],
  ]],
  ['⬇️', 'DOWNLOADS', [
    ['play', 'play <song or link>', 'Search & send a song as audio', 'play burna boy last last', ['song', 'music']],
    ['ytv', 'ytv <song/video name or YouTube link>', 'Search & send a YouTube video', 'ytv あぶく', ['video', 'ytvideo']],
    ['tiktok', 'tiktok <link | words> · tiktok search <words> · tiktok <n>', 'TikTok by link or search, no watermark', 'tiktok burna boy last last dance', ['ttdl', 'tt-dl']],
    ['ig', 'ig <link>', 'Instagram post/reel', 'ig https://instagram.com/…', ['insta']],
  ]],
  ['🔔', 'TRACKERS & DAILY', [
    ['bday', 'bday add <name> <DD-MM[-YYYY]> · bday <name>', 'Birthday reminders (morning-of + day-before)', 'bday add Tobi 14-09-2005', ['birthday', 'bdays']],
    ['monitor', 'monitor add <url> [name] · check/del', 'Uptime watch, DM on up/down', 'monitor add https://mysite.com', ['monitors']],
    ['digest', 'digest on/off · time HH:MM · now', 'Morning digest (classes/deadlines/weather/anime)', 'digest time 07:00'],
    ['spent', 'spent <amount> <category>', 'Log an expense', 'spent 1500 food'],
    ['expenses', 'expenses [day|week|month]', 'Spending summary', 'expenses month'],
    ['habit', 'habit add <interval> <text>', 'Recurring nudges', 'habit add 2h drink water', ['habits']],
    ['airing', 'airing [all] · airing daily 9am [all] · airing daily off', "Today's anime schedule — or drop it in this chat daily", 'airing daily 9am'],
    ['anime', 'anime <title>', 'Airing dates & info for any anime', 'anime dandadan', ['airdate']],
    ['track', 'track add <title>', 'Follow an anime → DM on every episode', 'track add one piece', ['follow']],
    ['news', 'news [topic]', 'Top headlines, or a topic search', 'news nigeria economy', ['headlines']],
  ]],
  ['👥', 'GROUP ADMIN', [
    ['everyone', 'everyone [message]', 'Mention all members', 'everyone meeting 8pm', ['tagall']],
    ['tag', 'tag <message>', 'Ping everyone, hidden mentions (no @tags shown)', 'tag pls check the pinned', ['hidetag']],
    ['tagnotadmin', 'tagnotadmin [message]', 'Mention only non-admins', 'tagnotadmin dues o!', ['tagmembers']],
    ['warn', 'warn @user [reason]', `Warn (kick at limit)`, 'warn @user spam'],
    ['warns', 'warns @user', 'Check warnings', 'warns @user'],
    ['resetwarn', 'resetwarn @user', 'Clear warnings', 'resetwarn @user'],
    ['welcome', 'welcome on/off · set <text>', 'Join messages ({user}/{group})', 'welcome set Welcome {user}!'],
    ['goodbye', 'goodbye set <text>', 'Leave messages ({user}/{group})', 'goodbye set Bye {user} 👋'],
    ['stats', 'stats', 'Most active members + peak hour', 'stats'],
    ['poll', 'poll <q> | <opt1> | <opt2>', 'Native poll', 'poll lunch? | rice | beans'],
  ]],
  ['🎮', 'GAMES', [
    ['ttt', 'ttt @someone · ttt open · ttt ai [easy|medium|hard|impossible] · add 4/5 for big boards', 'Tic-tac-toe vs friends or NEXUS — send the square number to move', 'ttt ai hard', ['tictactoe', 'xo']],
  ]],
  ['⚙️', 'SYSTEM', [
    ['ping', 'ping', 'Latency + uptime', 'ping'],
    ['session', 'session · backup · id · repair · relink', 'Session health, backups, your own RF~ session ID; repair or re-link by code if the bot stops seeing your messages', 'session', ['sessionid', 'sid']],
    ['clean', 'clean · clean deep', 'Free disk space now + see what uses it (auto every 30 min)', 'clean', ['cleanup', 'storage']],
    ['health', 'health', 'Memory now + why the server stopped the last few times', 'health', ['crashes']],
    ['update', 'update', 'Pull the latest code from GitHub & restart', 'update', ['upgrade']],
    ['nexus', 'nexus <anything> · memory · reset · auto on|off|now|freedom watch|free|full|every 2h|quiet 23-8|orders add <text>', 'Your AI brain — talk naturally; it acts with its tools, remembers, schedules, and on autopilot checks in on you with free will', 'nexus auto on', ['nx']],
    ['menu', 'menu · help <command>', 'This menu / per-command help', 'help pomo', ['help', 'rf']],
  ]],
];

// Commands that still work (and still answer .help) but are intentionally left
// off the owner's menu so the visible list stays exactly the agreed frame.
const HIDDEN_FROM_MENU = new Set([
  'p', 'gif', 'nsticker', 'backfill', 'news', 'update', 'aimodel',
  'play', 'tag', 'anime',
]);
// Exported for the build rig: every visible row must resolve to a real plugin.
export { SECTIONS, HIDDEN_FROM_MENU };
// Menu-only wording where the help text needs to stay more descriptive.
const MENU_DESC = new Map([
  ['antidelete', 'Resend deleted msgs to your DM (per chat)'],
  ['airing', "Today's anime list · airing daily 9am = every day here"],
  ['everyone', 'Mention all members'],
  ['track', 'Flag an anime in airing/digest'],
  ['nexus', 'Your AI assistant — talk to it · nexus auto = autopilot with free will'],
]);

// name/alias → help entry
const HELP = new Map();
for (const [, , items] of SECTIONS) {
  for (const [name, usage, desc, example, aliases = []] of items) {
    const entry = { name, usage, desc, example, aliases };
    HELP.set(name, entry);
    for (const a of aliases) HELP.set(a, entry);
  }
}

// ── Mellow's built-ins, explained ────────────────────────────────────────────
// Every stock command gets a real one-liner and a home in the menu's own
// sections (no tacked-on name list). Anything installed later that isn't here
// is placed by its plugin category with its own description, tidied.
const TOOLS = 'TOOLS & FUN', OWNER = 'OWNER';
export const LIVE_INFO = new Map(Object.entries({
  // downloads
  yta: ['DOWNLOADS', 'YouTube link → MP3 audio'],
  fb: ['DOWNLOADS', 'Facebook video downloader'],
  insta: ['DOWNLOADS', 'Instagram reel / post downloader'],
  twitter: ['DOWNLOADS', 'X (Twitter) video downloader'],
  tiktok2: ['DOWNLOADS', 'Backup TikTok downloader'],
  // media
  take: ['MEDIA', 'Rename a sticker\'s pack & author (reply)'],
  mp3: ['MEDIA', 'Turn a video or voice note into MP3'],
  mp4: ['MEDIA', 'Convert a replied video to MP4'],
  vnote: ['MEDIA', 'Turn audio/video into a voice note'],
  reverse: ['MEDIA', 'Play a video or audio backwards'],
  lyrics: ['MEDIA', 'Full lyrics for any song'],
  // group admin
  kick: ['GROUP ADMIN', 'Remove someone (reply / @mention)'],
  add: ['GROUP ADMIN', 'Add a number to the group'],
  promote: ['GROUP ADMIN', 'Make someone an admin'],
  demote: ['GROUP ADMIN', 'Take away someone\'s admin'],
  mute: ['GROUP ADMIN', 'Only admins can send messages'],
  unmute: ['GROUP ADMIN', 'Everyone can send messages again'],
  gcname: ['GROUP ADMIN', 'Rename the group'],
  gcdesc: ['GROUP ADMIN', 'Change the group description'],
  gpp: ['GROUP ADMIN', 'Set the group photo (reply to an image)'],
  gclabel: ['GROUP ADMIN', 'Give the group a label'],
  ginfo: ['GROUP ADMIN', 'Group details: members, admins, created'],
  invite: ['GROUP ADMIN', 'Get the group invite link'],
  revoke: ['GROUP ADMIN', 'Reset the invite link (old one stops working)'],
  leave: ['GROUP ADMIN', 'Make the bot leave this group'],
  getwarn: ['GROUP ADMIN', 'See how many warnings someone has'],
  warnreset: ['GROUP ADMIN', 'Clear someone\'s warnings'],
  antigstatus: ['GROUP ADMIN', 'Stop group status mentions'],
  enable: ['GROUP ADMIN', 'Turn a command on for this group'],
  disable: ['GROUP ADMIN', 'Turn a command off for this group'],
  // tools & fun
  morse: [TOOLS, 'Text → Morse code'],
  demorse: [TOOLS, 'Morse code → text'],
  time: [TOOLS, 'Current date & time'],
  uptime: [TOOLS, 'How long the bot has been running'],
  delete: [TOOLS, 'Delete the replied message'],
  edit: [TOOLS, 'Edit a message the bot sent (reply)'],
  jid: [TOOLS, 'Show the WhatsApp ID of a chat / person'],
  lid: [TOOLS, 'Show someone\'s LID (hidden WhatsApp ID)'],
  // owner
  block: [OWNER, 'Block someone (reply / @mention / number)'],
  unblock: [OWNER, 'Unblock someone'],
  setsudo: [OWNER, 'Give someone helper access'],
  delsudo: [OWNER, 'Remove helper access'],
  getsudo: [OWNER, 'List your helpers'],
  prefix: [OWNER, 'Change the command prefix'],
  setvar: [OWNER, 'Set a config value (config.env)'],
  getvar: [OWNER, 'Show a config value'],
  delvar: [OWNER, 'Delete a config value'],
  allvars: [OWNER, 'Show every config value'],
  addpp: [OWNER, 'Set the bot\'s profile photo (reply)'],
  rmpp: [OWNER, 'Remove the bot\'s profile photo'],
  autostatus: [OWNER, 'Auto-view & react to statuses'],
  aza: [OWNER, 'Send your bank details'],
  ytcookie: [OWNER, 'Set the YouTube cookie (fixes downloads)'],
  plugin: [OWNER, 'Install a plugin from a link'],
  delplugin: [OWNER, 'Uninstall a plugin'],
  restart: [OWNER, 'Restart the bot'],
  version: [OWNER, 'Bot version'],
  repo: [OWNER, 'About this build'],
  help: [null, ''], // the menu itself covers it
}));
const CATEGORY_SECTION = [
  [/download/i, 'DOWNLOADS'], [/media|sticker|audio|video|music/i, 'MEDIA'], [/group|admin/i, 'GROUP ADMIN'],
  [/game/i, 'GAMES'], [/owner|bot|vars?|sudo|config|dev/i, OWNER], [/util|tool|fun|general|misc/i, TOOLS], [/ai|nexus/i, 'AI'],
];
const tidy = (d) => {
  const t = String(d || '').replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '');
  if (!t) return 'Bot command';
  const c = t[0].toUpperCase() + t.slice(1);
  return c.length > 52 ? `${c.slice(0, 51).replace(/\s+\S*$/, '')}…` : c;
};

// ── live registry ────────────────────────────────────────────────────────────
// SECTIONS is the curated frame, but Mellow's own plugins (ytv, yta, fb, insta,
// tiktok2, …) and anything added later live only in Mellow's command registry.
// Mirror the registry here so the menu, help and NEXUS see EVERY real command.
let REGISTRY = [];          // [{ name, desc, usage, example, aliases, category }]
let registryAt = 0;
const REGISTRY_TTL_MS = 5 * 60 * 1000;

function cleanUsage(usage, name) {
  const u = String(usage || '').replace(/\s+/g, ' ').trim().replace(/^[.!#/]/, '');
  return u || name;
}
/** Pure: turn registry command objects into help entries not already curated. */
export function registryExtras(list, curated = HELP) {
  const out = new Map();
  for (const c of list || []) {
    const name = String(c?.name || '').toLowerCase().trim();
    if (!name || curated.has(name) || out.has(name)) continue;
    const aliases = (Array.isArray(c.aliases) ? c.aliases : []).map(a => String(a).toLowerCase()).filter(Boolean);
    if (aliases.some(a => curated.get(a)?.name === name)) continue;
    const usage = cleanUsage(c.usage, name);
    const category = String(c.category || 'Other').trim() || 'Other';
    const known = LIVE_INFO.get(name);
    const section = known ? known[0] : (CATEGORY_SECTION.find(([re]) => re.test(category))?.[1] || 'MORE');
    out.set(name, {
      name, usage, aliases, category, section,
      desc: known?.[1] || tidy(c.description),
      example: usage,
      live: true,
    });
  }
  return [...out.values()];
}
/** Refresh the registry mirror (cheap; cached for 5 min unless forced). */
export async function refreshRegistry(force = false) {
  if (!force && REGISTRY.length && Date.now() - registryAt < REGISTRY_TTL_MS) return REGISTRY;
  try {
    const { commandHandler } = await import('../../lib/command.js');
    // Read the Map directly: Mellow's getCommands() uses iterator .map(),
    // which only exists on Node 22+.
    const list = [...(commandHandler?.commands?.values() || [])].map(v => v?.command || v);
    REGISTRY = registryExtras(list);
    registryAt = Date.now();
  } catch { /* not running inside Mellow (tests) — curated list only */ }
  return REGISTRY;
}
// Warm up after Mellow has finished its async plugin loading (and our 5s overrides).
setTimeout(() => { void refreshRegistry(true); }, 8000)?.unref?.();

function findHelp(name) {
  return HELP.get(name) || REGISTRY.find(e => e.name === name || e.aliases.includes(name)) || null;
}

// Expose the command catalogue so NEXUS can look up / explain real commands
// instead of guessing. Dedupe (HELP holds aliases too), optional keyword filter.
// Includes live registry commands (Mellow built-ins) after the curated ones.
export function searchCommands(query = '') {
  const seen = new Set();
  const all = [];
  for (const e of [...HELP.values(), ...REGISTRY]) {
    if (seen.has(e.name)) continue;
    seen.add(e.name);
    all.push(e);
  }
  const s = String(query).trim().toLowerCase();
  if (!s) return all;
  return all.filter(e =>
    e.name.includes(s) ||
    (e.aliases || []).some(a => a.includes(s)) ||
    (e.desc || '').toLowerCase().includes(s) ||
    (e.usage || '').toLowerCase().includes(s));
}

const EXTRA_SECTIONS = [['🧰', TOOLS], ['👑', OWNER], ['📦', 'MORE']];

/** Rows to add per section title: registry commands not in the curated frame. */
export function extraRows(extras = REGISTRY) {
  const rows = new Map();
  for (const e of extras) {
    if (HIDDEN_FROM_MENU.has(e.name) || !e.section) continue;
    if (!rows.has(e.section)) rows.set(e.section, []);
    rows.get(e.section).push([e.name, e.desc]);
  }
  for (const list of rows.values()) list.sort((a, b) => a[0].localeCompare(b[0]));
  return rows;
}

export function buildMenuParts(extras = REGISTRY) {
  const p = PREFIX();
  const header = `╭━━〔 🚩 *𝐵𝑌 𝑅𝛯𝐷 𝐹𝐿𝛥𝐺 V2* 〕━━╮\n┃ up ${fmtDuration(process.uptime() * 1000)} · prefix *${p}*`;
  const add = extraRows(extras);
  const known = new Set(SECTIONS.map(([, title]) => title));
  const sections = [];
  for (const [emoji, title, items] of SECTIONS) {
    if (title === 'SYSTEM') {
      // New homes for the extras go just before SYSTEM.
      for (const [e, t] of EXTRA_SECTIONS) if (add.get(t)?.length && !known.has(t)) sections.push([e, t, []]);
    }
    sections.push([emoji, title, items]);
  }
  for (const [e, t] of EXTRA_SECTIONS) {
    if (add.get(t)?.length && !sections.some(([, title]) => title === t)) sections.push([e, t, []]);
  }
  const lines = [];
  for (const [emoji, title, items] of sections) {
    const rows = [
      ...items.filter(([name]) => !HIDDEN_FROM_MENU.has(name)).map(([name, , desc]) => [name, MENU_DESC.get(name) || desc]),
      ...(add.get(title) || []),
    ];
    if (!rows.length) continue;
    lines.push('', `${emoji} *${title}*`);
    rows.forEach(([name, desc], i) => {
      const bar = i === rows.length - 1 ? '┗' : '┣';
      lines.push(`${bar} \`${p}${name}\` — ${desc}`);
    });
  }
  lines.push('', '╰━━━━━━━━━━━━━━━━━━╯', `💡 *${p}help <command>* for usage + example`);
  const body = lines.join('\n');
  return { header, body, text: `${header}\n${body}` };
}

async function sendMenu(sock, msg, parts) {
  const bannerPath = findBanner();
  if (!bannerPath) {
    console.warn('[RF] menu banner not found; checked img.jpg in bot/container root and rf/data');
    return reply(sock, msg, parts.text);
  }
  console.log(`[RF] menu banner: ${bannerPath}`);

  let banner;
  try { banner = fs.readFileSync(bannerPath); } catch { return reply(sock, msg, parts.text); }

  // One message, exactly like the reference: banner image + the complete menu
  // as its caption. If the image+caption send is rejected (WhatsApp sometimes
  // caps media captions), still deliver the banner, then the full menu text.
  const sent = await reply(sock, msg, { image: banner, caption: parts.text });
  if (sent) return;
  console.warn('[RF] menu image+caption rejected; sending banner + text separately');
  await reply(sock, msg, { image: banner, caption: parts.header });
  await reply(sock, msg, parts.text);
}

/** Commands with a menu of their own: .help shows that instead of a one-liner. */
async function fullMenu(name) {
  try {
    if (name === 'cut') return (await import('./audio-edit.js')).cutHelp(PREFIX());
    if (name === 'audio') return (await import('./audio-edit.js')).audioHelp(PREFIX());
    if (name === 'asticker') return (await import('./asticker.js')).stickerHelp(PREFIX());
  } catch { /* fall back to the short help */ }
  return null;
}

export async function handleMenu(sock, msg, args) {
  // !help <command> → detailed help from the same source of truth
  const query = (args[0] || '').toLowerCase().replace(new RegExp(`^\\${PREFIX()}`), '');
  await refreshRegistry();
  if (query) {
    const h = findHelp(query);
    if (!h) return reply(sock, msg, `❓ No command called *${query}*. See *${PREFIX()}menu*.`);
    const full = await fullMenu(h.name);
    if (full) return reply(sock, msg, full);
    // Several ways to use it → one per line instead of a long dotted row.
    const ways = h.usage.split(/\s+·\s+/);
    const usage = ways.length > 1 ? `\n${menuRows(ways.map((u, i) => [i ? u : PREFIX() + u])).join('\n')}` : ` \`${PREFIX()}${h.usage}\``;
    return reply(sock, msg,
      `📖 *${PREFIX()}${h.name}*\n${h.desc}\n\n` +
      `*Usage:*${usage}` +
      (h.live ? '' : `\n*Example:* \`${h.example.startsWith('reply') ? h.example : PREFIX() + h.example}\``) +
      (h.aliases.length ? `\n*Aliases:* ${h.aliases.map(a => PREFIX() + a).join(', ')}` : ''));
  }

  await sendMenu(sock, msg, buildMenuParts());
}

export const commands = [
  { name: 'menu', aliases: ['help', 'rf'], execute: handleMenu },
];
