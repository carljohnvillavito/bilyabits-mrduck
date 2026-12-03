#!/data/data/com.termux/files/usr/bin/sh
# Termux:Boot entry point.
#
# Termux has no init, so nothing restarts a tmux session after a reboot unless
# something asks for it. The Termux:Boot app runs every executable file in
# ~/.termux/boot/ at boot, as the Termux user, before any terminal is opened.
#
#   mkdir -p ~/.termux/boot && cp scripts/boot-uptime.sh ~/.termux/boot/99-uptime
#   chmod +x ~/.termux/boot/99-uptime
#
# Without Termux:Boot installed this file simply never runs; the supervisor then
# starts whenever `scripts/uptime-tmux.sh` is called by hand.

set -eu

REPO=/data/data/com.termux/files/home/duck-web-api
ENV_FILE="$HOME/.config/duck-web-api/uptime.env"

# The device may still be bringing up its network at boot. Wait for DNS before
# the first pass, otherwise the loop's first cycle fails and it backs off.
i=0
while [ "$i" -lt 60 ]; do
  if ping -c1 -W2 api.instabox.sh >/dev/null 2>&1; then break; fi
  i=$((i + 1))
  sleep 5
done

[ -f "$ENV_FILE" ] || exit 0

cd "$REPO"
exec ./scripts/uptime-tmux.sh >> "$HOME/.config/duck-web-api/boot.log" 2>&1
