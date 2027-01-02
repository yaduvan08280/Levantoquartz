/**
 * The files of the built apps (admin panel, Store, Dispatch), and copies of
 * their pages that are older than the app.
 *
 * Each app is one page that names its script and style by a name that
 * changes with every build (index-Ab12Cd34.js). A copy of the page kept from
 * before an update - by a browser, or by the network in front of the site -
 * asks for names that no longer exist. Left alone, that is a white screen:
 * the page loads and its script does not.
 *
 * So:
 *   - a page is never to be kept: not by the browser, not on the way;
 *   - a file that exists can be kept for good, its name says what it holds;
 *   - a script that no longer exists is answered with a few lines that fetch
 *     the page afresh, under an address nothing can have kept;
 *   - a style sheet that no longer exists is answered with an empty one.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply } from 'fastify';

/** A page of an app: fetched from the server every time. */
export function neverKept<T extends { header(k: string, v: string): T }>(reply: T): T {
  return reply.header('Cache-Control', 'no-store').header('CDN-Cache-Control', 'no-store').header('Cloudflare-CDN-Cache-Control', 'no-store');
}

/* What an out-of-date page gets in place of its script. Once in a quarter of a minute, so a page that is
   still old after that says so instead of going round and round. */
const afresh = (home: string) => `/* This page is older than the app: it is fetched again. */
(function () {
  var home = ${JSON.stringify(home)}, again = home + '?r=' + Date.now() + location.hash;
  try {
    var last = +sessionStorage.getItem('lev.afresh') || 0;
    if (Date.now() - last > 15000) { sessionStorage.setItem('lev.afresh', String(Date.now())); location.replace(again); return; }
  } catch (e) { location.replace(again); return; }
  var box = document.createElement('div');
  box.style.cssText = 'min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font:15px/1.5 system-ui,sans-serif;color:#1b1a17;background:#f4f1e8;text-align:center';
  box.innerHTML = '<div style="max-width:420px"><div style="font-size:19px;font-weight:700;margin-bottom:6px">This page is out of date</div>' +
    '<div style="color:#6b675c;margin-bottom:16px">The app was updated and this device kept the old page.</div>' +
    '<a style="display:inline-block;font-weight:600;padding:10px 18px;border-radius:10px;background:#1b1a17;color:#fff;text-decoration:none">Open the new one</a></div>';
  box.querySelector('a').href = again;
  (document.body || document.documentElement).appendChild(box);
})();
`;

/** One file from an app's assets folder, by the name the page asked for. `home` is the app's own address ("/admin/"). */
export function sendAsset(reply: FastifyReply, dir: string, name: string, home: string): FastifyReply {
  const file = path.join(dir, path.basename(name)), js = name.endsWith('.js'), css = name.endsWith('.css');
  if (/^[\w.-]+$/.test(name) && fs.existsSync(file)) {
    const type = js ? 'application/javascript; charset=utf-8' : css ? 'text/css; charset=utf-8' : name.endsWith('.svg') ? 'image/svg+xml' : name.endsWith('.png') ? 'image/png'
      : name.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';
    return reply.header('Cache-Control', 'public, max-age=31536000, immutable').type(type).send(fs.readFileSync(file));
  }
  if (js) return neverKept(reply).type('application/javascript; charset=utf-8').send(afresh(home));
  if (css) return neverKept(reply).type('text/css; charset=utf-8').send('/* a style sheet of an earlier version */');
  return neverKept(reply).status(404).send({ ok: false, error: 'not_found' });
}
