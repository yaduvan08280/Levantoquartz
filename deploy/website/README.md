# The GenQuartz website on the Levanto server

The brand site (`yaduvan08280/genquartzwebsite`) runs here as its own container,
published through the app's Cloudflare Tunnel. Nothing in the app changes.

| | |
| --- | --- |
| Code | `/opt/genquartz` (a clone of the website's repository) |
| Data | `/opt/genquartz-data` (players, coupons, enquiries) |
| Settings | `/opt/genquartz/.env` (`ADMIN_PASSWORD`, `SESSION_SECRET`) |
| Reached by the tunnel as | `http://website:3000` |

```
/opt/levanto/deploy/website/website.sh install   # first time
/opt/levanto/deploy/website/website.sh update    # after pushing changes to the website's repository
/opt/levanto/deploy/website/website.sh status
/opt/levanto/deploy/website/website.sh logs
```

**Backups.** `website.sh backup` copies the data folder to `<backup drive>/website/`,
keeping the last 60 copies. It runs only when something changed, and pauses the
site for about ten seconds while it copies. The nightly app backup runs it too
and adds the copy to what goes to Google Drive. For hourly copies add:

```
echo '35 * * * * root /opt/levanto/deploy/website/website.sh backup >> /var/log/levanto-backup.log 2>&1' | sudo tee /etc/cron.d/genquartz-backup
```

**Restore.** Stop the site, replace `/opt/genquartz-data` with the contents of a
copy, start it:

```
cd /opt/levanto/deploy/website && docker compose stop website
sudo rm -rf /opt/genquartz-data/pg && sudo tar -C /opt/genquartz-data -xzf /mnt/backup/levanto/website/<file>.tar.gz
docker compose start website
```
