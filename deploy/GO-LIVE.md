# Going live on your domain

This puts the app on `https://<your domain>` through a **Cloudflare Tunnel**:
the computer running the app calls out to Cloudflare, and Cloudflare serves
your domain to the world over HTTPS. No static IP, no router changes, and it
works the same on your Windows PC today and on the Linux server later.

Allow about an hour the first time. Most of it is waiting for step 2.

## 1. Cloudflare account and your domain

1. Create a free account at cloudflare.com.
2. **Add a domain** → type your domain → choose the **Free** plan.
3. Cloudflare shows two **nameservers**. Log in where you bought the domain
   (GoDaddy, Namecheap, ...) and replace the domain's nameservers with those
   two.

## 2. Wait until Cloudflare says the domain is Active

Usually 10–30 minutes, sometimes a few hours. Cloudflare emails you. Nothing
below works before this.

## 3. Create the tunnel and copy its token

1. In Cloudflare: **Zero Trust** → **Networks** → **Tunnels** → **Create a
   tunnel** → type **Cloudflared** → name it `levanto`.
2. The next screen shows an install command that ends in a long string
   beginning `eyJ...`. **Copy only that long string** — it is the token.
   You do not run the command.
3. Continue to **Public hostname** and add one:
   - Subdomain: `app` (or leave empty to use the bare domain)
   - Domain: your domain
   - Service type: **HTTP**
   - URL: `app:8080`
4. Save.

## 4. Fill in `.env`

In the project folder, copy `.env.example` to `.env` and fill it in:

```
DOMAIN=app.yourdomain.com          <- exactly the hostname from step 3, no https://
POSTGRES_PASSWORD=<a long password you invent>
ADMIN_PASSWORD=<the first admin's password, 6+ characters>
SUPER_ADMINS=admin
TUNNEL_TOKEN=<the eyJ... string from step 3>
```

`.env` stays on this computer. Never send it to anyone or put it on GitHub
(git already ignores it).

## 5. Start it

- Windows: double-click **`go-live.bat`**
- Linux: `./go-live.sh`

After a minute, open `https://<your domain>/admin/` and sign in as `admin`
with the `ADMIN_PASSWORD` you chose.

The live copy is separate from the test copy on `localhost:8090`: its own
database, starting empty.

## 6. Put the data in

Admin panel → **Import & backup**:

1. Choose **New Base** → import the Excel download of the New Base sheet.
2. Choose **Domestic Marketing** → import the Excel download of that sheet.
3. Choose **Container Tracker** → import the Excel download of the "Container Tracker" sheet.

Importing New Base brings its user list, so sign in again with your usual
`admin` password afterwards. If you get locked out:

```
docker compose -f docker-compose.tunnel.yml exec app node dist/cli/set-password.js admin <new password>
docker compose -f docker-compose.tunnel.yml restart app
```

## 7. Check before telling anyone

- [ ] Forms, `/dashboard`, `/marketing`, `/admin/` all open on the domain
- [ ] On an Android phone and an iPhone: sign in, submit one form, log one
      Marketing visit with a photo and location
- [ ] Users → your row → Marketing → tick **This is the same person** (or
      change the Marketing `admin` password)
- [ ] Import & backup → **Download full backup** works

While you are testing, people are still entering data in Google Sheets, so
the live copy falls behind. That is expected: on cutover day you import both
sheets once more (step 6) and it is current again.

## 8. Cutover day

1. Tell everyone to stop entering data.
2. Download all three sheets as Excel and import them (step 6).
3. In every old Apps Script project: **Triggers** → delete every trigger
   (the Telegram one above all — two systems must not listen to the same bot),
   and stop sharing the old web-app links.
4. Give people the new address. Their usernames and passwords are the same.

## Moving to the Linux server later

The live copy can start on the Windows PC and move without losing anything:

1. On the old computer: admin panel → **Download full backup**.
2. On the Linux server: install Docker, `git clone` the project, copy the
   same `.env` across, run `./go-live.sh`.
3. On the old computer: `docker compose -f docker-compose.tunnel.yml down`
   (only one computer may run the tunnel at a time).
4. Open the domain → admin panel → **Restore a full backup**.
5. Copy uploaded photos if any were added:
   the `media` volume (ask before doing this; it is one command each side).
6. Set up the nightly backup: `deploy/BACKUP.md`, with
   `COMPOSE_FILE=docker-compose.tunnel.yml` in `deploy/backup.env`.

## Updating the live app

Run `go-live.bat` / `./go-live.sh` again. It gets the latest code, rebuilds
and restarts; people are interrupted for under a minute.

## If the domain does not open

```
docker compose -f docker-compose.tunnel.yml ps
docker compose -f docker-compose.tunnel.yml logs tunnel --tail 30
docker compose -f docker-compose.tunnel.yml logs app --tail 30
```

- `tunnel` restarting, "Unauthorized" → the token in `.env` is wrong or cut short.
- Cloudflare page "Bad gateway" → the public hostname's URL is not `app:8080`
  with type HTTP, or the app is still starting.
- Browser says the site cannot be found → the domain is not Active in
  Cloudflare yet (step 2), or `DOMAIN` in `.env` does not match step 3.
