#!/usr/bin/env bash
# Run (or update) the LIVE app on this server, on your domain, through the
# Cloudflare Tunnel. Needs a filled-in .env file here - see deploy/GO-LIVE.md.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "There is no .env file yet. Copy .env.example to .env and fill it in (deploy/GO-LIVE.md)."
  exit 1
fi

echo "=== Getting the latest code ==="
git pull

echo "=== Building and starting ==="
docker compose -f docker-compose.tunnel.yml up --build -d

echo "=== Status ==="
docker compose -f docker-compose.tunnel.yml ps
echo
echo "Done. Give it a minute, then open your domain in a browser."
echo "If it does not open:  docker compose -f docker-compose.tunnel.yml logs tunnel --tail 30"
