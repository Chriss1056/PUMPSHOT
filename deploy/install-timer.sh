#!/bin/bash
# ============================================
# Weekly PUMPSHOT deploy on the server: a systemd timer runs
# `autoswitch.sh --production` every Sunday at 00:10 UTC, 10 minutes after GitHub's
# weekly CI run starts. If the server was off then, it runs once at the next boot.
# It only installs something when GitHub's production branch holds a newer release
# than the one running (see COMMANDS.md).
#
#   sudo bash deploy/install-timer.sh            install or update
#   sudo bash deploy/install-timer.sh --remove   uninstall
#
# Runs the deploy as the owner of the PUMPSHOT folder (override: DEPLOY_USER=name).
# ============================================
set -euo pipefail

UNIT="pumpshot-deploy"
UNIT_DIR="/etc/systemd/system"

fail() { echo "❌ $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || fail "Run with sudo: sudo bash deploy/install-timer.sh"
command -v systemctl >/dev/null 2>&1 || fail "systemd is required (no systemctl found)."

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now "$UNIT.timer" 2>/dev/null || true
  rm -f "$UNIT_DIR/$UNIT.timer" "$UNIT_DIR/$UNIT.service"
  systemctl daemon-reload
  echo "✅ Weekly deploy removed. Deploy by hand with ./autoswitch.sh --production"
  exit 0
fi

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ -f "$repo/autoswitch.sh" && -f "$repo/docker-compose.yml" ]] ||
  fail "Run this from the PUMPSHOT folder on the server ($repo doesn't look like it)."
run_as="${DEPLOY_USER:-$(stat -c %U "$repo")}"
id "$run_as" >/dev/null 2>&1 || fail "User '$run_as' does not exist."
if [[ "$run_as" != "root" ]] && ! id -nG "$run_as" | tr ' ' '\n' | grep -qx docker; then
  fail "User '$run_as' is not in the docker group, so it can't run docker. Add it or set DEPLOY_USER."
fi

cat >"$UNIT_DIR/$UNIT.service" <<UNIT_EOF
[Unit]
Description=PUMPSHOT deploy of the production branch
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
User=$run_as
WorkingDirectory=$repo
ExecStart=/bin/bash "$repo/autoswitch.sh" --production
# Image build + health check; well above what a normal deploy takes.
TimeoutStartSec=45min
UNIT_EOF

cat >"$UNIT_DIR/$UNIT.timer" <<UNIT_EOF
[Unit]
Description=Weekly PUMPSHOT deploy (Sunday 00:10 UTC)

[Timer]
OnCalendar=Sun *-*-* 00:10:00 UTC
# Catch up once after the server was off at that time.
Persistent=true

[Install]
WantedBy=timers.target
UNIT_EOF

systemctl daemon-reload
systemctl enable --now "$UNIT.timer"
echo "✅ Weekly deploy installed (runs as $run_as in $repo)."
echo ""
systemctl list-timers "$UNIT.timer" --no-pager
echo ""
echo "Deploy now:  sudo systemctl start $UNIT.service   (or ./autoswitch.sh --production)"
echo "Last runs:   journalctl -u $UNIT.service -n 100 --no-pager"
