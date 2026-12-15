#!/usr/bin/env bash
# Backups of the Levanto app.
#
#   backup.sh hourly    a copy of the database, and any new photos, onto the
#                       backup drive in this machine. Quick; nothing leaves
#                       the building.
#   backup.sh nightly   a complete copy (database + all photos) onto the
#                       backup drive AND to Google Drive, checked after
#                       upload. This is the default.
#
# Set up by deploy/setup-server.sh, which also schedules both. Settings live in
# deploy/backup.env (or the environment):
#   COMPOSE_FILE    which compose file the app runs from      (docker-compose.tunnel.yml)
#   BACKUP_DIR      where copies are kept on this machine     (<app folder>/backups)
#   REQUIRE_MOUNT   a folder that must be a mounted drive, or the backup is
#                   refused - so a dead backup drive is noticed instead of
#                   quietly filling the main one              (none)
#   REMOTE          rclone destination for the nightly copy   (gdrive:Levanto Backups)
#                   set REMOTE=none to keep nightly copies on this machine only
#   KEEP_HOURLY     hourly database copies to keep            (72 = three days)
#   KEEP_LOCAL      nightly copies to keep on this machine    (14)
#   KEEP_REMOTE     days of nightly copies to keep on Drive   (35)
#   ALERT_CMD       command run with one argument, the message, when a backup fails
set -euo pipefail

mode="${1:-nightly}"
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
# shellcheck disable=SC1091
[ -f deploy/backup.env ] && . deploy/backup.env

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.tunnel.yml}"
REMOTE="${REMOTE:-gdrive:Levanto Backups}"
KEEP_HOURLY="${KEEP_HOURLY:-72}"
KEEP_LOCAL="${KEEP_LOCAL:-14}"
KEEP_REMOTE="${KEEP_REMOTE:-35}"
dest="${BACKUP_DIR:-$here/backups}"
stamp="$(date +%Y-%m-%d_%H%M)"
work=""

fail() {
  echo "$(date '+%F %T') BACKUP FAILED ($mode): $1"
  if [ -n "${ALERT_CMD:-}" ]; then $ALERT_CMD "Levanto $mode backup FAILED on $(hostname): $1" || true; fi
  [ -n "$work" ] && rm -rf "$work"
  exit 1
}
trap 'fail "stopped at line $LINENO"' ERR

case "$mode" in hourly|nightly) ;; *) echo "Usage: backup.sh [hourly|nightly]"; exit 2 ;; esac

if [ -n "${REQUIRE_MOUNT:-}" ] && ! mountpoint -q "$REQUIRE_MOUNT"; then
  fail "the backup drive is not mounted at $REQUIRE_MOUNT - nothing was copied"
fi
mkdir -p "$dest/hourly" "$dest/nightly" "$dest/media"
# Refuse to start with under 2 GB free rather than fill the drive half-way through a copy.
free_kb="$(df -Pk "$dest" | awk 'NR==2 {print $4}')"
[ "${free_kb:-0}" -gt 2097152 ] || fail "less than 2 GB free on $(df -P "$dest" | awk 'NR==2 {print $6}')"

dc() { docker compose -f "$COMPOSE_FILE" "$@"; }

# The database, in Postgres' own format (restores with pg_restore), proved readable.
dump_db() {
  dc exec -T db pg_dump -U levanto -Fc levanto > "$1"
  [ "$(stat -c %s "$1")" -gt 10000 ] || fail "the database dump is suspiciously small"
  dc exec -T db pg_restore --list < "$1" > /dev/null || fail "the database dump does not read back"
}

if [ "$mode" = "hourly" ]; then
  # One process at a time: an hourly run must not overlap the nightly one.
  exec 9> "$dest/.lock"; flock -n 9 || { echo "$(date '+%F %T') hourly skipped: another backup is running"; exit 0; }
  work="$dest/hourly/.$stamp.part"
  dump_db "$work"
  mv "$work" "$dest/hourly/levanto-db_$stamp.dump"; work=""
  # New photos only: files are added to, never removed from, this mirror.
  dc exec -T app tar -C /data -cf - --newer-mtime="$(date -d '3 hours ago' '+%F %T')" . 2>/dev/null | tar -C "$dest/media" -xf - 2>/dev/null || true
  ls -1 "$dest"/hourly/levanto-db_*.dump 2>/dev/null | sort | head -n -"$KEEP_HOURLY" | xargs -r rm -f
  trap - ERR
  echo "$(date '+%F %T') hourly backup done: $(du -sh "$dest/hourly/levanto-db_$stamp.dump" | cut -f1)"
  exit 0
fi

exec 9> "$dest/.lock"; flock -w 600 9 || fail "another backup has been running for ten minutes"
work="$dest/nightly/$stamp"
mkdir -p "$work"
echo "$(date '+%F %T') nightly backup $stamp starting"

dump_db "$work/levanto-db.dump"
# Every uploaded photo and video, and the same again into the running mirror.
dc exec -T app tar -C /data -czf - . > "$work/levanto-media.tar.gz"
tar -C "$dest/media" -xzf "$work/levanto-media.tar.gz" 2>/dev/null || true
# The brand website's data too, when it runs on this machine (deploy/website).
site_copies="${WEBSITE_BACKUP_DIR:-$dest/website}"
if [ -x deploy/website/website.sh ] && [ -d "${WEBSITE_DATA:-/opt/genquartz-data}/pg" ]; then
  WEBSITE_BACKUP_DIR="$site_copies" deploy/website/website.sh backup || echo "$(date '+%F %T') website data was not copied this time"
  latest="$(ls -1 "$site_copies"/genquartz-data_*.tar.gz 2>/dev/null | sort | tail -n 1)"
  [ -n "$latest" ] && cp "$latest" "$work/genquartz-data.tar.gz"
fi
( cd "$work" && sha256sum levanto-db.dump levanto-media.tar.gz $([ -f genquartz-data.tar.gz ] && echo genquartz-data.tar.gz) > SHA256SUMS )

if [ "$REMOTE" != "none" ]; then
  # To Google Drive. The copy made on the 1st of the month is also kept under monthly/ for a year.
  rclone copy "$work" "$REMOTE/nightly/$stamp" --quiet || fail "upload to $REMOTE failed"
  rclone check "$work" "$REMOTE/nightly/$stamp" --one-way --quiet || fail "the uploaded copy does not match"
  if [ "$(date +%d)" = "01" ]; then
    rclone copy "$work" "$REMOTE/monthly/$stamp" --quiet || fail "monthly upload failed"
    rclone delete "$REMOTE/monthly" --min-age 370d --rmdirs --quiet || true
  fi
  rclone delete "$REMOTE/nightly" --min-age "${KEEP_REMOTE}d" --rmdirs --quiet || true
fi

ls -1d "$dest"/nightly/20* 2>/dev/null | sort | head -n -"$KEEP_LOCAL" | xargs -r rm -rf
done_dir="$work"; work=""
trap - ERR
echo "$(date '+%F %T') nightly backup $stamp done: $(du -sh "$done_dir" | cut -f1) -> $dest/nightly$([ "$REMOTE" != "none" ] && echo " and $REMOTE/nightly/$stamp")"
