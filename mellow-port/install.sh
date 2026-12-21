#!/usr/bin/env bash
# RED FLAG one-line installer for any Linux machine you can SSH into
# (Instabox, a VPS, Termux-less Linux…). Run it with:
#
#   bash <(curl -fsSL https://github.com/Nakahara-alpha/RED-FLAG-V2/raw/claude/repo-exploration-g1191y/mellow-port/install.sh)
#
# It installs what the bot needs (Node 22, yarn, git, ffmpeg, unzip), puts the
# launcher + the RED FLAG pack in ~/redflag, asks for your number once, starts
# the bot in the background (it keeps running after you close the terminal),
# and shows the WhatsApp pairing code. Running it again updates the pack and
# restarts the bot; your session and settings are kept.
set -euo pipefail

DIR="$HOME/redflag"
RAW="https://github.com/Nakahara-alpha/RED-FLAG-V2/raw/claude/repo-exploration-g1191y/mellow-port"
SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi
say() { printf '\n\033[1;31m🚩 %s\033[0m\n' "$*"; }
missing() { ! command -v "$1" >/dev/null 2>&1; }
ask() { local v; read -r -p "$1" v < /dev/tty || true; printf '%s' "$v"; }

say "RED FLAG installer"

if missing git || missing ffmpeg || missing unzip || missing curl || missing nano; then
  say "Installing git, ffmpeg, unzip, nano…"
  $SUDO apt-get update -qq
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git ffmpeg unzip curl nano ca-certificates >/dev/null
fi

NODE_MAJOR="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
if [ "${NODE_MAJOR:-0}" -lt 22 ] 2>/dev/null; then
  say "Installing Node.js 22…"
  if [ -n "$SUDO" ]; then curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null
  else curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null; fi
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null
fi
if missing yarn; then $SUDO npm install -g yarn >/dev/null 2>&1 || $SUDO corepack enable; fi
echo "node $(node -v), yarn $(yarn -v), $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"

mkdir -p "$DIR/mellow-md"
cd "$DIR"

say "Downloading the launcher and the RED FLAG pack…"
curl -fsSL "$RAW/container-index.js" -o index.js
curl -fsSL "$RAW/nexus-powerpack.zip" -o /tmp/rf-pack.zip
unzip -oq /tmp/rf-pack.zip -d mellow-md
rm -f /tmp/rf-pack.zip

CFG="$DIR/mellow-md/config.env"
if [ ! -s "$CFG" ]; then
  say "First-time setup (press Enter to skip anything optional)"
  NUM="$(ask 'Your WhatsApp number, with country code, no + (e.g. 2348012345678): ' | tr -cd '0-9')"
  SID="$(ask 'SESSION_ID (optional — leave empty to link with a pairing code): ')"
  GEM="$(ask 'GEMINI_API_KEY (optional): ')"
  GRQ="$(ask 'GROQ_API_KEY (optional): ')"
  ANT="$(ask 'ANTHROPIC_API_KEY (optional): ')"
  umask 077
  {
    echo "SESSION_ID=$SID"
    echo "PAIRING_NUMBER=$NUM"
    echo "OWNER_NUMBER=$NUM"
    echo "PLATFORM = 'VPS'"
    [ -n "$GEM" ] && echo "GEMINI_API_KEY=$GEM"
    [ -n "$GRQ" ] && echo "GROQ_API_KEY=$GRQ"
    [ -n "$ANT" ] && echo "ANTHROPIC_API_KEY=$ANT"
    true
  } > "$CFG"
  umask 022
else
  say "Keeping your existing config.env and session"
fi

# Stop a previous run (launcher + its PM2 daemon) before starting fresh.
pkill -f "node $DIR/index.js" 2>/dev/null || true
[ -x mellow-md/node_modules/.bin/pm2 ] && (cd mellow-md && ./node_modules/.bin/pm2 kill >/dev/null 2>&1 || true)

cat > "$DIR/start.sh" <<EOF
#!/usr/bin/env bash
cd "$DIR" && nohup node "$DIR/index.js" >> "$DIR/bot.log" 2>&1 &
EOF
chmod +x "$DIR/start.sh"

# Start again by itself if the machine reboots.
if command -v crontab >/dev/null 2>&1; then
  ( crontab -l 2>/dev/null | grep -v 'redflag/start.sh' ; echo "@reboot $DIR/start.sh" ) | crontab - 2>/dev/null || true
fi

: > "$DIR/bot.log"
"$DIR/start.sh"
say "Bot starting in the background (first start installs Mellow: 3–8 minutes)."
echo "Live log any time:  tail -f ~/redflag/bot.log      Restart:  bash ~/redflag/start.sh"

# Wait for either the pairing code or "connected", then hand the terminal back.
for _ in $(seq 1 180); do
  if grep -q "PAIRING CODE" "$DIR/bot.log" 2>/dev/null; then
    say "$(grep 'PAIRING CODE' "$DIR/bot.log" | tail -1 | sed 's/.*PAIRING CODE/PAIRING CODE/')"
    echo "On your phone: WhatsApp → Linked devices → Link a device → Link with phone number instead."
    echo "Expired? A new code appears in:  grep 'PAIRING CODE' ~/redflag/bot.log | tail -1"
    exit 0
  fi
  if grep -qiE "SESSION VALIDATED|using the saved session|connected" "$DIR/bot.log" 2>/dev/null; then
    say "Connected with your saved session — the bot is up. Try .ping"
    exit 0
  fi
  sleep 5
done
say "Still installing. Watch it with:  tail -f ~/redflag/bot.log"
