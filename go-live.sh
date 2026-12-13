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

# The new version is built while the old one keeps running; only then is the
# app swapped, which takes a few seconds. People using it see "Updating - one
# moment" and carry on; nothing they were entering is lost.
echo "=== Building the new version (the site stays up) ==="
docker compose -f docker-compose.tunnel.yml build app

echo "=== Swapping it in ==="
t0=$(date +%s)
docker compose -f docker-compose.tunnel.yml up -d
for i in $(seq 1 60); do
  if docker compose -f docker-compose.tunnel.yml exec -T app node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" > /dev/null 2>&1; then
    echo "    answering again after $(( $(date +%s) - t0 )) seconds"; break
  fi
  sleep 1
done

echo "=== Status ==="
docker compose -f docker-compose.tunnel.yml ps
echo
echo "Done. Give it a minute, then open your domain in a browser."
echo "If it does not open:  docker compose -f docker-compose.tunnel.yml logs tunnel --tail 30"
