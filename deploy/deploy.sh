#!/usr/bin/env bash
# Deploys the working tree to the VPS: uploads the source, installs and builds
# it there in a new release directory, then switches `current` and restarts.
# The environment file (/etc/askpump-launch.env) is never touched.
#
#   bash deploy/deploy.sh
#
# The server to deploy to (for example root@203.0.113.10) comes from the
# DEPLOY_HOST environment variable, or from the first line of deploy/.host
# (not committed).
#
# Roll back: point /opt/askpump-launch/current at the previous release and
# `systemctl restart askpump-launch`.
set -euo pipefail

APP=/opt/askpump-launch
RELEASE="$APP/releases/$(date -u +%Y%m%d-%H%M%S)"

cd "$(dirname "$0")/.."
HOST="${DEPLOY_HOST:-$(head -n 1 deploy/.host 2>/dev/null | tr -d '[:space:]' || true)}"
[ -n "$HOST" ] || { echo "Set DEPLOY_HOST or put user@server in deploy/.host"; exit 1; }
echo "Uploading to $HOST:$RELEASE"
tar czf - \
  --exclude=./node_modules --exclude=./.next --exclude=./.git \
  --exclude='./.env*.local' --exclude=./tsconfig.tsbuildinfo --exclude=./deploy/.host . |
  ssh -o BatchMode=yes "$HOST" "mkdir -p '$RELEASE' && tar xzf - -C '$RELEASE'"

ssh -o BatchMode=yes "$HOST" bash -s -- "$APP" "$RELEASE" <<'REMOTE'
set -euo pipefail
APP="$1"; RELEASE="$2"
export PATH=/opt/node22/bin:$PATH
cd "$RELEASE"
npm ci --no-audit --no-fund
npm run build
chown -R root:root "$RELEASE"
chmod -R a+rX "$RELEASE"
ln -sfn "$RELEASE" "$APP/current"
systemctl restart askpump-launch
sleep 3
systemctl is-active askpump-launch
curl -fsS -o /dev/null -w "local check: HTTP %{http_code}\n" http://127.0.0.1:3427/
# Keep the five newest releases.
ls -1d "$APP"/releases/* | sort | head -n -5 | xargs -r rm -rf
REMOTE
echo "Deployed."
