# Backups

Three layers, all automatic once `deploy/setup-server.sh` has run:

| When | What | Where |
|---|---|---|
| Every hour, at :05 | The database, and any new photos | The backup drive in the server (`/mnt/backup/levanto/hourly`, last 72) |
| Every night, 02:30 | Everything: database + all photos | The backup drive (`nightly`, last 14) **and** Google Drive (35 nights, plus one a month for a year) |
| When you choose | Everything in the database, as one file | Admin panel → Import & backup → Download full backup |

So: a mistake made this morning is undone from an hourly copy; a dead main
drive is rebuilt from the backup drive; a fire or theft is recovered from
Google Drive.

The log is `/var/log/levanto-backup.log`. Settings are in
`deploy/backup.env` (explained at the top of `deploy/backup.sh`).

## Connect Google Drive (once)

Until this is done, nightly copies stay on the backup drive only.

1. In Google Drive, create a **shared drive** called **Levanto Backups** (a
   shared drive, so the backups belong to the company, not one person).

2. On the server — with `sudo`, because the scheduled backup runs as root:

   ```bash
   sudo rclone config
   ```

   Choose: `n` (new remote) → name it `gdrive` → storage type `drive` → leave
   client id and secret empty → scope `drive` → no service account file → no
   advanced config. The server has no browser, so answer **No** to "use web
   browser"; rclone prints a command to run on your own PC, which opens
   Google sign-in and gives back a code to paste. Then answer **Yes** to
   "Configure this as a Shared Drive" and pick **Levanto Backups**.

3. Tell the backup to use it. In `/opt/levanto/deploy/backup.env` change the
   last line to:

   ```
   REMOTE=gdrive:
   ```

4. Run one by hand and look in the shared drive:

   ```bash
   sudo /opt/levanto/deploy/backup.sh nightly
   ```

## Restoring

Everything below is run in `/opt/levanto`.

**The database, from an hourly or nightly copy** (this replaces what is there now):

```bash
docker compose -f docker-compose.tunnel.yml stop app
docker compose -f docker-compose.tunnel.yml exec -T db pg_restore -U levanto -d levanto --clean --if-exists < /mnt/backup/levanto/hourly/levanto-db_YYYY-MM-DD_HHMM.dump
docker compose -f docker-compose.tunnel.yml start app
```

**The photos**, from a nightly copy:

```bash
docker compose -f docker-compose.tunnel.yml exec -T app tar -C /data -xzf - < /mnt/backup/levanto/nightly/YYYY-MM-DD_HHMM/levanto-media.tar.gz
docker compose -f docker-compose.tunnel.yml restart app
```

**A whole new machine**: follow `deploy/SERVER-SETUP.md`, then restore the
database and photos as above from the newest copy on Google Drive.

Do one trial restore before relying on this.

## Undoing an update

`go-live.sh` copies the database into `hourly/` before it swaps the new
version in, and refuses to update if that copy fails. If the new version does
not start, or has to be taken back:

1. Find out what changed in the database. Each change is one file in
   `server/migrations`, and the app runs any it has not run yet as it starts.
2. **If the update added no database change**, going back is only the code:
   `git checkout <the commit before>` and `./go-live.sh` (with
   `SKIP_BACKUP=1` if the app is down).
3. **If it did**, undo those changes first, newest first, one run per change.
   Every change has an undo file in `server/migrations/down`:

   ```bash
   docker compose -f docker-compose.tunnel.yml run --rm app node dist/cli/migrate-down.js
   ```

   It prints which one it undid. Then check out the earlier code and run
   `./go-live.sh`. An undo removes exactly what its change added (for the
   Store app: its tables and what is in them) and touches nothing else.
4. **If something went wrong with the data itself**, restore the copy taken
   just before the update (the newest file in `hourly/`), as under Restoring
   above, then start the earlier code.

## If a backup fails

The script stops and writes the reason to the log — including when the
backup drive has died or come unplugged ("the backup drive is not mounted").
To be told, put a command in `deploy/backup.env` that sends its argument
somewhere you will see it, for example
`ALERT_CMD=/opt/levanto/deploy/notify.sh`.
