#!/usr/bin/env bash
# Install Outpost on a Debian/Ubuntu VPS as a systemd service.
#
#   sudo OUTPOST_DOMAIN=apps.example.com bash deploy/install.sh          # with Caddy + TLS
#   sudo bash deploy/install.sh                                           # API on 127.0.0.1:7070 only (use an SSH tunnel)
#
# Options (env): OUTPOST_DOMAIN (enables Caddy: api.<domain> → API, *.<domain> → services), OUTPOST_DRIVER=local|docker,
# INSTALL_DOCKER=1 (install docker.io for the docker driver / databases), OUTPOST_SRC (default: this checkout).
# DNS: point <domain> and *.<domain> (A/AAAA) at this box before running with a domain.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "run as root (sudo)"; exit 1; }
SRC="${OUTPOST_SRC:-$(cd "$(dirname "$0")/.." && pwd)}"
DOMAIN="${OUTPOST_DOMAIN:-}"
DRIVER="${OUTPOST_DRIVER:-local}"
STATE=/var/lib/outpost
APP=/opt/outpost
ENVFILE=/etc/outpost.env

echo "==> packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl unzip git tar gzip sqlite3 openssl
if [ "${INSTALL_DOCKER:-0}" = 1 ] || [ "$DRIVER" = docker ]; then
  apt-get install -y --no-install-recommends docker.io
  systemctl enable --now docker
fi

echo "==> bun"
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
fi
BUN="$(command -v bun || echo /usr/local/bin/bun)"
[ "$BUN" = /usr/local/bin/bun ] || ln -sf "$BUN" /usr/local/bin/bun

echo "==> outpost into $APP"
mkdir -p "$APP" "$STATE"
if [ "$SRC" != "$APP" ]; then
  rm -rf "$APP/src"
  cp -r "$SRC/src" "$SRC/package.json" "$APP/"
  [ -f "$SRC/README.md" ] && cp "$SRC/README.md" "$APP/"
fi
(cd "$APP" && /usr/local/bin/bun install --production)
cat > /usr/local/bin/outpost <<EOF
#!/bin/sh
exec /usr/local/bin/bun run $APP/src/cli.ts "\$@"
EOF
chmod +x /usr/local/bin/outpost

echo "==> $ENVFILE"
if [ ! -f "$ENVFILE" ]; then
  TOKEN="$(openssl rand -hex 24)"
  {
    echo "OUTPOST_HOME=$STATE"
    echo "OUTPOST_TOKEN=$TOKEN"
    echo "OUTPOST_API_HOST=127.0.0.1"
    echo "OUTPOST_API_PORT=7070"
    echo "OUTPOST_PROXY_PORT=8080"
    echo "OUTPOST_DRIVER=$DRIVER"
    echo "OUTPOST_TOOL_PREFIX=outpost"
    if [ -n "$DOMAIN" ]; then
      echo "OUTPOST_DOMAIN=$DOMAIN"
      echo "OUTPOST_PUBLIC_BASE=https://$DOMAIN"
      echo "OUTPOST_API_BASE=https://api.$DOMAIN"
    fi
    echo "# RESEND_API_KEY=re_... for real email sends"
  } > "$ENVFILE"
  chmod 600 "$ENVFILE"
else
  echo "    keeping existing $ENVFILE"
fi
TOKEN="$(grep '^OUTPOST_TOKEN=' "$ENVFILE" | cut -d= -f2- | cut -d, -f1)"

echo "==> systemd"
cp "$SRC/deploy/outpost.service" /etc/systemd/system/outpost.service
systemctl daemon-reload
systemctl enable outpost
systemctl restart outpost

API_URL="http://127.0.0.1:7070"
if [ -n "$DOMAIN" ]; then
  echo "==> caddy"
  if ! command -v caddy >/dev/null 2>&1; then
    apt-get install -y --no-install-recommends debian-keyring debian-archive-keyring apt-transport-https gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  fi
  cp "$SRC/deploy/Caddyfile" /etc/caddy/Caddyfile
  mkdir -p /etc/systemd/system/caddy.service.d
  printf '[Service]\nEnvironment=OUTPOST_DOMAIN=%s\n' "$DOMAIN" > /etc/systemd/system/caddy.service.d/outpost.conf
  systemctl daemon-reload
  systemctl enable caddy
  systemctl restart caddy
  API_URL="https://api.$DOMAIN"
fi

echo "==> waiting for the daemon"
for _ in $(seq 1 30); do
  curl -fsS http://127.0.0.1:7070/healthz >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:7070/healthz >/dev/null || { echo "daemon did not come up: journalctl -u outpost -n 50"; exit 1; }

cat <<EOF

Outpost is running.
  API:    $API_URL   (token in $ENVFILE)
  Logs:   journalctl -u outpost -f
  CLI:    OUTPOST_URL=$API_URL OUTPOST_TOKEN=$TOKEN outpost info

Connect Claude Code (HTTP):
  claude mcp add --transport http outpost $API_URL/mcp --header "Authorization: Bearer $TOKEN"

Or via stdio from a checkout of outpost on your laptop:
  claude mcp add outpost -e OUTPOST_TOKEN=$TOKEN -- bun /path/to/outpost/src/mcp-stdio.ts --remote $API_URL

MCP JSON config:
  {"mcpServers":{"outpost":{"type":"http","url":"$API_URL/mcp","headers":{"Authorization":"Bearer $TOKEN"}}}}
EOF
if [ -z "$DOMAIN" ]; then
  echo
  echo "No OUTPOST_DOMAIN: the API listens on 127.0.0.1 only. From your laptop: ssh -L 7070:127.0.0.1:7070 root@<this box>"
fi
