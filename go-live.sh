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

# An update can change the database (the app does that by itself as it
# starts). A copy taken now is what makes the update undoable: see
# "Undoing an update" in deploy/BACKUP.md. SKIP_BACKUP=1 updates without one.
if [ "${SKIP_BACKUP:-}" != "1" ] && [ -x deploy/backup.sh ] && docker compose -f docker-compose.tunnel.yml ps --status running db 2>/dev/null | grep -q db; then
  echo "=== Copying the database first ==="
  if ! COMPOSE_FILE=docker-compose.tunnel.yml deploy/backup.sh hourly; then
    echo "The database could not be copied, so the update was NOT started and the old version is still running."
    echo "Fix the backup (deploy/BACKUP.md), or run:  SKIP_BACKUP=1 ./go-live.sh  to update without a copy."
    exit 1
  fi
fi

echo "=== Swapping it in ==="
t0=$(date +%s)
up=0
docker compose -f docker-compose.tunnel.yml up -d
for i in $(seq 1 60); do
  if docker compose -f docker-compose.tunnel.yml exec -T app node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" > /dev/null 2>&1; then
    echo "    answering again after $(( $(date +%s) - t0 )) seconds"; up=1; break
  fi
  sleep 1
done
if [ "$up" != "1" ]; then
  echo
  echo "THE APP IS NOT ANSWERING after a minute. Look at why:"
  echo "    docker compose -f docker-compose.tunnel.yml logs app --tail 60"
  echo "To go back to the version before this update, see \"Undoing an update\" in deploy/BACKUP.md."
  exit 1
fi

echo "=== Status ==="
docker compose -f docker-compose.tunnel.yml ps
echo
echo "Done. Give it a minute, then open your domain in a browser."
echo "If it does not open:  docker compose -f docker-compose.tunnel.yml logs tunnel --tail 30"
