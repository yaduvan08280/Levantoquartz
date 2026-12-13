# Setting up the Linux server

For the dedicated box: Ubuntu Server on the SSD, the hard disk as the backup
drive. Allow two to three hours; the site is offline from step 2 until step 6.

> **Starting fresh?** If nothing real has been entered in the app yet, skip
> the full backup and the photos in step 1 (keep only `.env`), and in step 6
> import the three Google Sheets downloads instead of restoring a backup:
> Import & backup → New Base, then Domestic Marketing, then Container
> Tracker.

## 1. On the old Windows setup, before anything is erased

In PowerShell, in the project folder:

1. **Full backup**: open the admin panel → Import & backup → **Download full
   backup**. Keep the `.lvbak` file on your laptop.
2. **Photos**: copy them out of the running app:

   ```
   docker compose -f docker-compose.tunnel.yml cp app:/data ./levanto-photos
   ```

   Copy the `levanto-photos` folder to your laptop or a USB stick.
3. **Settings**: copy the `.env` file to the same place.
4. Stop the app so the tunnel is free for the new machine:

   ```
   docker compose -f docker-compose.tunnel.yml down
   ```

Check that all three (the `.lvbak` file, `levanto-photos`, `.env`) are
somewhere other than this PC. Its drives are about to be erased.

## 2. Install Ubuntu Server

1. On another computer, download the current **Ubuntu Server LTS** (24.04 or 26.04) and write it to
   a USB stick with **Rufus**.
2. In the server's BIOS (usually `Del` or `F2` at power-on): set **Restore on
   AC power loss → Power On**, and boot from the USB stick.
3. In the installer, accept the defaults except:
   - **Storage**: "Use an entire disk" → choose the **SSD** (not the hard
     disk). Leave "Set up this disk as an LVM group" ticked.
   - **Profile**: your name, server name `levanto`, a username and a
     password you will remember. Write the password down.
   - **SSH**: tick **Install OpenSSH server**.
   - **Featured snaps**: tick nothing (Docker is installed properly later).
4. When it says "Install complete", remove the USB stick and reboot.

## 3. Run the setup script

Sign in at the server with the username and password from step 2, then:

```bash
curl -fsSL https://raw.githubusercontent.com/yaduvan08280/Levantoquartz/main/deploy/setup-server.sh -o setup-server.sh
sudo bash setup-server.sh
```

It lists the drives and asks which one to erase for backups: type the name
shown next to **hard disk** (for example `sda`). It will not offer the drive
Linux is on.

When it finishes, sign out and in again:

```bash
exit
```

## 4. Bring the settings and photos across

The easiest way is from your laptop, over the network. Find the server's
address with `hostname -I` on the server, then on the laptop (PowerShell, in
the folder holding the files):

```
scp .env USERNAME@SERVER-ADDRESS:/opt/levanto/.env
scp -r levanto-photos USERNAME@SERVER-ADDRESS:/opt/levanto/
```

## 5. Start the app

On the server:

```bash
cd /opt/levanto
./go-live.sh
```

The first start takes several minutes. Then put the photos back:

```bash
docker compose -f docker-compose.tunnel.yml cp ./levanto-photos/. app:/data
docker compose -f docker-compose.tunnel.yml restart app
```

## 6. Restore the data

Open your domain, sign in as `admin` with the `ADMIN_PASSWORD` from `.env`
(the database is new and empty), go to **Import & backup → Restore a full
backup**, and choose the `.lvbak` file from step 1. Everyone then signs in
with their usual passwords.

## 7. Backups

The hourly and nightly backups to the hard disk are already scheduled.
Connect Google Drive for the nightly copy: `deploy/BACKUP.md`.

Check after an hour:

```bash
tail /var/log/levanto-backup.log
ls /mnt/backup/levanto/hourly
```

## Updating the app

```bash
cd /opt/levanto && ./go-live.sh
```

The new version is built while the old one keeps running, then swapped in.
The swap takes a few seconds. Anyone using the app in that moment sees
"Updating — one moment…" and carries on: a save made in the gap is sent again
by itself once the server answers, and a page opened in the gap opens by
itself. Requests already in progress are finished before the old version
stops. It can be run as often as needed, at any time of day.

If an update turns out bad, go back to the previous version:

```bash
cd /opt/levanto && git log --oneline -5        # find the last good one
git checkout <its code> && docker compose -f docker-compose.tunnel.yml up --build -d
```

and return to the latest later with `git checkout main && ./go-live.sh`.

## After a power cut

Nothing to do. The BIOS setting from step 2 switches the machine on when
power returns, Ubuntu starts without anyone signing in, and the database, the
app and the tunnel start with it. Allow a minute or two. Whatever was saved
before the cut is intact; an entry being saved at that exact instant has to
be entered again.

## Day to day

- **Update the app**: `cd /opt/levanto && ./go-live.sh`
- **Is it running?** `docker compose -f docker-compose.tunnel.yml ps`
- **After a power cut** it starts by itself (BIOS setting in step 2; the app
  is set to restart with the machine).
- **Remote control from your laptop**: `ssh USERNAME@SERVER-ADDRESS` on the
  same network.
