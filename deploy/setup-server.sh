#!/usr/bin/env bash
# One-time setup of the Levanto server on a fresh Ubuntu Server (24.04 LTS or later).
#
#   sudo bash setup-server.sh
#
# What it does, in order, saying what it is about to do each time:
#   1. Clock to India time, security updates switched on, sleep switched off.
#   2. Installs Docker, git and the backup tools.
#   3. Gets the app's code into /opt/levanto.
#   4. Prepares the second drive (the hard disk) as the backup drive, mounted at
#      /mnt/backup. It is ERASED, and only after you type its name to confirm.
#   5. Schedules the backups: hourly onto that drive, nightly onto it and to
#      Google Drive.
# It is safe to run again: steps already done are skipped.
set -euo pipefail

REPO="${REPO:-https://github.com/yaduvan08280/Levantoquartz.git}"
BRANCH="${BRANCH:-main}"
APP=/opt/levanto
MOUNT=/mnt/backup
LABEL=LEVBACKUP

[ "$(id -u)" = "0" ] || { echo "Run this with sudo:  sudo bash $0"; exit 1; }
OWNER="${SUDO_USER:-root}"
say() { printf '\n\033[1;33m== %s\033[0m\n' "$1"; }

say "1/5  Clock, updates, no sleeping"
timedatectl set-timezone Asia/Kolkata
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git rclone unattended-upgrades smartmontools util-linux parted e2fsprogs > /dev/null
# Security updates install themselves; the machine never restarts on its own.
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
# A server must not go to sleep.
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target > /dev/null 2>&1 || true
echo "   time zone: $(timedatectl show -p Timezone --value)"

say "2/5  Docker"
if ! command -v docker > /dev/null 2>&1; then
  # Docker's own installer first; on an Ubuntu release it does not know yet,
  # Ubuntu's own Docker packages, which are the same thing a little older.
  if ! (curl -fsSL https://get.docker.com | sh > /dev/null 2>&1) || ! docker compose version > /dev/null 2>&1; then
    echo "   using Ubuntu's Docker packages"
    apt-get install -y -qq docker.io docker-compose-v2 docker-buildx > /dev/null
  fi
fi
docker compose version > /dev/null 2>&1 || { echo "Docker could not be installed. Send a photo of this screen."; exit 1; }
systemctl enable --now docker > /dev/null 2>&1
[ "$OWNER" != "root" ] && usermod -aG docker "$OWNER"
echo "   $(docker --version)"
echo "   $(docker compose version)"

say "3/5  The app's code in $APP"
if [ ! -d "$APP/.git" ]; then
  git clone --branch "$BRANCH" "$REPO" "$APP"
else
  echo "   already there"
fi
chown -R "$OWNER":"$OWNER" "$APP"

say "4/5  The backup drive"
if mountpoint -q "$MOUNT"; then
  echo "   already mounted at $MOUNT ($(df -h "$MOUNT" | awk 'NR==2 {print $2 " total, " $4 " free"}'))"
else
  # Only a drive with nothing of this system on it may be offered: any drive
  # that has something mounted from it (directly, or through LVM) is in use.
  # USB sticks - the installer - are left out too.
  in_use() { lsblk -nro MOUNTPOINTS "/dev/$1" 2>/dev/null | grep -q '[^[:space:]]'; }
  echo "   Drives in this machine:"
  others=()
  while read -r name type tran; do
    [ "$type" = "disk" ] || continue
    case "$name" in loop*|sr*|zram*|ram*) continue ;; esac
    size="$(lsblk -dno SIZE "/dev/$name" | tr -d ' ')"; model="$(lsblk -dno MODEL "/dev/$name" | sed 's/ *$//')"
    kind="SSD"; [ "$(lsblk -dno ROTA "/dev/$name" | tr -d ' ')" = "1" ] && kind="hard disk"
    if in_use "$name"; then note="Linux is on this one"
    elif [ "$tran" = "usb" ]; then note="USB - ignored"
    else note="free"; others+=("$name"); fi
    printf '     %-10s %-8s %-10s %-26s %s\n' "$name" "$size" "$kind" "$model" "$note"
  done < <(lsblk -dno NAME,TYPE,TRAN)
  if [ "${#others[@]}" -eq 0 ]; then
    echo "   No second drive was found. Backups will be kept on the main drive, in $APP/backups."
    echo "   Fit the hard disk and run this script again to move them onto it."
    MOUNT=""
  else
    echo
    echo "   The backup drive will be COMPLETELY ERASED. Everything on it now is lost."
    read -r -p "   Type the name of the drive to erase and use for backups (${others[*]}), or press Enter to skip: " pick
    ok=0; for d in "${others[@]}"; do [ "$pick" = "$d" ] && ok=1; done
    if [ "$ok" = "1" ]; then
      dev="/dev/$pick"
      echo "   erasing $dev ..."
      umount "${dev}"* > /dev/null 2>&1 || true
      wipefs -af "$dev" > /dev/null
      parted -s "$dev" mklabel gpt mkpart primary ext4 1MiB 100%
      partprobe "$dev"; sleep 2
      part="$(lsblk -lnpo NAME "$dev" | sed -n 2p)"
      mkfs.ext4 -q -F -L "$LABEL" "$part"
      mkdir -p "$MOUNT"
      # nofail: if this drive dies, the server still starts; the backup script then complains.
      grep -q "LABEL=$LABEL" /etc/fstab || echo "LABEL=$LABEL  $MOUNT  ext4  defaults,nofail,x-systemd.device-timeout=10  0  2" >> /etc/fstab
      systemctl daemon-reload
      mount "$MOUNT"
      echo "   ready: $(df -h "$MOUNT" | awk 'NR==2 {print $2 " total"}') at $MOUNT"
    else
      echo "   skipped. Backups will be kept on the main drive, in $APP/backups, until this is done."
      MOUNT=""
    fi
  fi
fi

say "5/5  Backup schedule"
if [ -n "$MOUNT" ]; then
  mkdir -p "$MOUNT/levanto"
  BK="$MOUNT/levanto"; REQ="$MOUNT"
else
  BK="$APP/backups"; REQ=""
fi
if [ ! -f "$APP/deploy/backup.env" ]; then
  cat > "$APP/deploy/backup.env" <<CONF
# Settings for deploy/backup.sh (see the top of that file).
COMPOSE_FILE=docker-compose.tunnel.yml
BACKUP_DIR=$BK
REQUIRE_MOUNT=$REQ
# Until Google Drive is connected (deploy/BACKUP.md), nightly copies stay on this machine.
REMOTE=none
CONF
  chown "$OWNER":"$OWNER" "$APP/deploy/backup.env"
else
  # Running again after fitting the drive: point the existing settings at it.
  sed -i "s#^BACKUP_DIR=.*#BACKUP_DIR=$BK#; s#^REQUIRE_MOUNT=.*#REQUIRE_MOUNT=$REQ#" "$APP/deploy/backup.env"
fi
cat > /etc/cron.d/levanto-backup <<CONF
# Levanto backups. Hourly: database + new photos onto the backup drive.
# Nightly at 02:30: everything, onto the backup drive and to Google Drive.
5 * * * *   root  $APP/deploy/backup.sh hourly  >> /var/log/levanto-backup.log 2>&1
30 2 * * *  root  $APP/deploy/backup.sh nightly >> /var/log/levanto-backup.log 2>&1
CONF
cat > /etc/logrotate.d/levanto-backup <<'CONF'
/var/log/levanto-backup.log { monthly rotate 6 compress missingok notifempty }
CONF
echo "   hourly at :05, nightly at 02:30, copies in $BK"

say "Done"
cat <<MSG
Next, as your own user (not root):

  1. Sign out and in again once (so Docker works without sudo):   exit
  2. Put your .env file in $APP   (the same one the Windows PC used)
  3. Start the app:                                                cd $APP && ./go-live.sh
  4. Open your domain, sign in, and restore your full backup:
     Admin panel > Import & backup > Restore a full backup
  5. Connect Google Drive for the nightly copy:                    see $APP/deploy/BACKUP.md

In the PC's BIOS, set "Restore on AC power loss" to "Power On", so the server
starts by itself after a power cut.
MSG
