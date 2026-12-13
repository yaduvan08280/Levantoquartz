@echo off
rem Run (or update) the LIVE app on this computer, on your domain, through the
rem Cloudflare Tunnel. Needs a filled-in .env file here - see deploy\GO-LIVE.md.
cd /d "%~dp0"

if not exist .env (
  echo There is no .env file yet. Copy .env.example to .env and fill it in.
  echo The steps are in deploy\GO-LIVE.md
  goto end
)

echo.
echo === Getting the latest code ===
git pull
if errorlevel 1 goto failed

echo.
echo === Building the new version (the site stays up) ===
docker compose -f docker-compose.tunnel.yml build app
if errorlevel 1 goto failed

echo.
echo === Swapping it in (a few seconds) ===
docker compose -f docker-compose.tunnel.yml up -d
if errorlevel 1 goto failed

echo.
echo === Status ===
docker compose -f docker-compose.tunnel.yml ps
echo.
echo Done. Give it a minute, then open your domain in a browser.
echo If it does not open:  docker compose -f docker-compose.tunnel.yml logs tunnel --tail 30
goto end

:failed
echo.
echo Something went wrong - the message above says what.

:end
echo.
pause
