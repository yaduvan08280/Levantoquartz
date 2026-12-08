/* Levanto — what makes the site installable as an app.
   Nothing is stored for offline use: every page and every save still goes to
   the server, so nobody ever works on stale data. The only thing this does is
   show a plain message, instead of the browser's error page, when a screen is
   opened with no connection. */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
var OFFLINE = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Levanto</title>' +
  '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#121110;color:#EFEBDF;font:16px/1.5 system-ui,sans-serif;text-align:center">' +
  '<div style="padding:28px;max-width:360px"><div style="font-size:22px;font-weight:700;margin-bottom:8px">No connection</div>' +
  '<p style="color:#A8A294;margin:0 0 20px">Levanto needs the internet to open. Check the connection and try again.</p>' +
  '<button onclick="location.reload()" style="padding:12px 22px;border-radius:12px;border:0;background:#F2C14E;color:#121110;font:700 15px inherit">Try again</button></div></body>';
self.addEventListener('fetch', function (e) {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(function () {
    return new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  }));
});
