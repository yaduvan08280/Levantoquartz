#!/usr/bin/env bash
# The GenQuartz website on this server.
#
#   website.sh install   first time: fetch the code, make the settings file, start it
#   website.sh update    fetch the latest code, rebuild, swap (a few seconds away)
#   website.sh status    is it running, and does it answer
#   website.sh logs      the last lines it wrote
#   website.sh backup    copy its data to the backup drive (run hourly by cron)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO="${WEBSITE_REPO:-https://github.com/yaduvan08280/genquartzwebsite.git}"
export WEBSITE_DIR="${WEBSITE_DIR:-/opt/genquartz}"
export WEBSITE_DATA="${WEBSITE_DATA:-/opt/genquartz-data}"
# Where copies go: beside the app's own backups (deploy/backup.env), unless told otherwise.
# shellcheck disable=SC1091
[ -f "$here/../backup.env" ] && . "$here/../backup.env"
BACKUP_DIR="${WEBSITE_BACKUP_DIR:-${BACKUP_DIR:-$here/../../backups}/website}"
dc() { docker compose -f "$here/docker-compose.yml" "$@"; }
answers() { dc exec -T website node -e "fetch('http://localhost:3000/api/health').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(e=>{console.log(String(e));process.exit(1)})"; }

case "${1:-}" in
  install)
    if [ ! -d "$WEBSITE_DIR/.git" ]; then git clone "$REPO" "$WEBSITE_DIR"; else git -C "$WEBSITE_DIR" pull --ff-only; fi
    mkdir -p "$WEBSITE_DATA"
    if [ ! -f "$WEBSITE_DIR/.env" ]; then
      umask 077
      pw="$(head -c 9 /dev/urandom | base64 | tr -d '/+=' | cut -c1-12)"
      { echo "ADMIN_PASSWORD=$pw"; echo "SESSION_SECRET=$(head -c 48 /dev/urandom | base64 | tr -d '/+=\n')"; } > "$WEBSITE_DIR/.env"
      echo "Made $WEBSITE_DIR/.env with a new dashboard password. Read it with:  cat $WEBSITE_DIR/.env"
    fi
    dc build
    dc up -d
    sleep 6; answers && echo "The website is running. The tunnel reaches it as http://website:3000"
    ;;
  update)
    git -C "$WEBSITE_DIR" pull --ff-only
    dc build                      # the old copy keeps serving while this runs
    dc up -d
    sleep 6; answers && echo "Updated."
    ;;
  status) dc ps; answers ;;
  logs)   dc logs --tail "${2:-60}" website ;;
  backup)
    [ -d "$WEBSITE_DATA/pg" ] || { echo "$(date '+%F %T') website backup: no data yet"; exit 0; }
    if [ -n "${REQUIRE_MOUNT:-}" ] && ! mountpoint -q "$REQUIRE_MOUNT"; then echo "$(date '+%F %T') WEBSITE BACKUP FAILED: backup drive not mounted"; exit 1; fi
    mkdir -p "$BACKUP_DIR"
    mark="$BACKUP_DIR/.last"
    # Nothing written since the last copy: nothing to do, and no pause for visitors.
    if [ -f "$mark" ] && [ -z "$(find "$WEBSITE_DATA" -newer "$mark" -print -quit)" ]; then exit 0; fi
    out="$BACKUP_DIR/genquartz-data_$(date +%Y-%m-%d_%H%M).tar.gz"
    # The database is plain files; they are only safe to copy while it is stopped (about two seconds).
    dc stop -t 10 website > /dev/null 2>&1
    tar -C "$WEBSITE_DATA" -czf "$out.part" . && ok=1 || ok=0
    dc start website > /dev/null 2>&1
    [ "$ok" = 1 ] || { rm -f "$out.part"; echo "$(date '+%F %T') WEBSITE BACKUP FAILED"; exit 1; }
    mv "$out.part" "$out"
    sleep 8; touch "$mark"        # after its own start-up writing, so only visitors' changes count next time
    ls -1 "$BACKUP_DIR"/genquartz-data_*.tar.gz | sort | head -n -"${KEEP:-60}" | xargs -r rm -f
    echo "$(date '+%F %T') website backup done: $(du -sh "$out" | cut -f1)"
    ;;
  *) echo "Usage: website.sh install | update | status | logs | backup"; exit 2 ;;
esac
