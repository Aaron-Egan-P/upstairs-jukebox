#!/usr/bin/env bash
# Upstairs Jukebox: Raspberry Pi 4 installer
# Needs Raspberry Pi OS Lite 64-bit (Bookworm or newer), already on the guest Wi-Fi.
#
# Usage:
#   sudo ./install.sh https://upstairs-jukebox.<you>.workers.dev <PLAYER_TOKEN>
set -euo pipefail

if [[ $EUID -ne 0 ]]; then echo "Run with sudo."; exit 1; fi
if [[ $# -lt 2 ]]; then
  echo "Usage: sudo ./install.sh <worker url> <player token>"; exit 1
fi
JUKEBOX_URL="${1%/}"
PLAYER_TOKEN="$2"
RUN_USER="${SUDO_USER:-pi}"
HERE="$(cd "$(dirname "$0")" && pwd)"

if [[ "$(uname -m)" != "aarch64" ]]; then
  echo "This needs the 64-bit OS (uname -m says $(uname -m)). Reflash with Raspberry Pi OS Lite (64-bit)."; exit 1
fi

echo "==> Packages"
apt-get update
apt-get install -y mpv python3-venv unzip curl alsa-utils ffmpeg

echo "==> yt-dlp (in its own venv so it can update itself)"
mkdir -p /opt/jukebox
python3 -m venv /opt/jukebox/venv
/opt/jukebox/venv/bin/pip install -q -U pip "yt-dlp[default]"

echo "==> Deno (yt-dlp needs a JavaScript runtime for YouTube)"
tmp="$(mktemp -d)"
curl -fsSL -o "$tmp/deno.zip" https://github.com/denoland/deno/releases/latest/download/deno-aarch64-unknown-linux-gnu.zip
unzip -o -q "$tmp/deno.zip" -d /usr/local/bin
chmod 755 /usr/local/bin/deno
rm -rf "$tmp"

echo "==> Player"
install -m 755 "$HERE/jukebox_player.py" /opt/jukebox/jukebox_player.py
chown -R "$RUN_USER":"$RUN_USER" /opt/jukebox
usermod -aG audio "$RUN_USER"

if [[ ! -f /etc/jukebox.env ]]; then
  cat > /etc/jukebox.env <<EOF
JUKEBOX_URL=$JUKEBOX_URL
PLAYER_TOKEN=$PLAYER_TOKEN
# 3.5 mm headphone jack on the Pi 4. For USB speakers/DAC run:
#   mpv --audio-device=help
# and paste the alsa/... name of your device here.
AUDIO_DEVICE=alsa/plughw:CARD=Headphones,DEV=0
POLL_SECONDS=3
EOF
  chmod 600 /etc/jukebox.env
  chown "$RUN_USER":"$RUN_USER" /etc/jukebox.env
else
  echo "   /etc/jukebox.env already exists, leaving it alone"
fi

echo "==> Analogue output at full level (volume is controlled from the web page)"
amixer -c Headphones sset PCM 100% unmute >/dev/null 2>&1 || true

echo "==> Service"
sed "s/__USER__/$RUN_USER/" "$HERE/jukebox.service" > /etc/systemd/system/jukebox.service
systemctl daemon-reload
systemctl enable --now jukebox.service

# Restart at 5:30am daily: picks up the newest yt-dlp (YouTube changes often).
echo "30 5 * * * root systemctl restart jukebox.service" > /etc/cron.d/jukebox-refresh

echo
echo "Done. Watch it with:  journalctl -u jukebox -f"
