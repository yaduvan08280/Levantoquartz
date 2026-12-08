/**
 * The apps that came as Apps Script projects of their own, each served at
 * its own address with its page and logic unchanged, run by
 * gas/appRuntime.ts against its own workbook in the database:
 *
 *   /marketing   Domestic Marketing — field sales (visits, customers, orders)
 *   /tracker     Container Tracker — export containers, booking to gate-in
 *
 * Each keeps its own accounts tab; who has one, and with what role, is
 * decided in the admin panel (people.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { runApp, commit } from '../app.js';
import { ssoSnippet, switcherSnippet } from './sso.js';
import { PHONE_CSS } from './phone.js';
import { mkt, trk, SIDES, type Side, prodPasswordOk, prodActive } from '../people.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { revokeAll } from '../revoke.js';
import { setPassword, settle } from '../passwords.js';

const bridgeScript = (BASE: string) => `<script>
/* google.script.run, over HTTP. Same calling convention, same callbacks. */
(function () {
  function runner(ok, fail) {
    return new Proxy({}, {
      get: function (_t, name) {
        if (name === 'withSuccessHandler') return function (f) { return runner(f, fail); };
        if (name === 'withFailureHandler') return function (f) { return runner(ok, f); };
        if (name === 'withUserObject') return function () { return runner(ok, fail); };
        return function () {
          var args = [].slice.call(arguments);
          fetch('${BASE}/api/run/' + encodeURIComponent(String(name)), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args)
          }).then(function (r) {
            return r.json().catch(function () { throw new Error('The server gave an unreadable answer (HTTP ' + r.status + ').'); });
          }).then(function (j) {
            if (j && j.ok) { if (ok) ok(j.result === undefined ? null : j.result); }
            else if (fail) fail(new Error((j && j.error) || 'The server could not be reached.'));
          }).catch(function (e) { if (fail) fail(e instanceof Error ? e : new Error(String(e))); });
        };
      }
    });
  }
  window.google = { script: { run: runner(null, null) } };
})();
</script>`;

/* The app's script keeps everything to itself (it is one closed function).
   This line is slipped in at its very end as the page is served, and hands
   out the few things the additions below need: its data, and its two
   helpers for showing a file. The file on disk is not changed. */
const INSIDE = `
;try { window.__levApp = {
  S: S,
  thumbUrl: function (u, w) { return thumbUrl(u, w); },
  wrapThumb: function (f) { var o = thumbUrl; thumbUrl = function (u, w) { return f(u, w, o); }; },
  wrapLightbox: function (f) { var o = lightbox; lightbox = function (u, k, c) { return f(u, k, c, o); }; }
}; } catch (e) {}
`;

/* Container Tracker draws a file's thumbnail from its Google Drive id. A
   file kept on this server is shown from here instead (pictures only). */
const INSIDE_TRK = `
;try { window.__levApp = { S: S };
  (function () { var o = thumb; thumb = function (url) {
    var u = String(url || '');
    if (/\\/files\\/d\\/[\\w-]{20,}\\//.test(u) && u.indexOf('drive.google') < 0) {
      return /\\.(jpe?g|png|gif|webp)(\\?|$)/i.test(u) ? '<img data-th="1" loading="lazy" src="' + esc(u) + '" alt="">' : '<span class="fi">📄</span>';
    }
    return o(url);
  }; })();
} catch (e) {}
`;

/* The page builds Google Drive thumbnail and preview links from a file's id.
   Files uploaded here are not on Drive, so for those (and only those) the
   same three helpers answer with this server's addresses. Older records that
   point at Drive keep working exactly as before. */
const MEDIA = `<script>
(function () {
  var mine = function (url) { return /\\/files\\/d\\/[\\w-]{20,}\\//.test(String(url || '')) && String(url).indexOf('drive.google') < 0; };
  var isImg = function (url) { return /\\.(jpe?g|png|gif|webp|heic)(\\?|$)/i.test(String(url)); };
  var isVid = function (url) { return /\\.(mp4|mov|webm|m4v|3gp)(\\?|$)/i.test(String(url)); };
  var app = window.__levApp;
  if (!app) return;
  app.wrapThumb(function (url, w, thumb0) {
    if (!mine(url)) return thumb0(url, w);
    return isImg(url) ? url : '';
  });
  app.wrapLightbox(function (url, kind, cap, light0) {
    if (!mine(url)) return light0(url, kind, cap);
    var lb = document.getElementById('lightbox'), safe = String(url).replace(/"/g, '&quot;');
    var body = kind === 'photo' || isImg(url) ? '<img src="' + safe + '" alt="">'
      : isVid(url) ? '<video src="' + safe + '" controls autoplay playsinline style="max-width:100%;max-height:80vh"></video>'
      : /\\.pdf(\\?|$)/i.test(String(url)) ? '<iframe src="' + safe + '"></iframe>'
      : '<div style="background:#fff;color:#1b1a17;border-radius:12px;padding:22px 26px;font-size:15px">This file cannot be previewed here.<br><a href="' + safe + '" style="font-weight:600">Download it</a></div>';
    var c = document.createElement('div'); c.textContent = cap || '';
    lb.innerHTML = body + '<div class="lbc">' + c.innerHTML + ' · <a href="' + safe + '" target="_blank" rel="noopener">Open file ↗</a> · tap outside to close</div>';
    lb.classList.add('on');
  });
})();
</script>`;

/* Additions to the screen that are ours, not the original app's: the map's
   full view and customer photos in lists (server/extras/marketing.html). */
let extrasText: string | null = null;
function extras(): string {
  if (extrasText === null || process.env.NODE_ENV !== 'production') {
    try { extrasText = fs.readFileSync(path.join(config.root, 'extras', 'marketing.html'), 'utf8'); } catch { extrasText = ''; }
  }
  return extrasText;
}

export async function marketingRoutes(app: FastifyInstance): Promise<void> {
  /* Uploaded files of every app that keeps its own (photos, videos, slips). */
  app.get('/files/d/:id/:name', async (req, reply) => {
    const { id } = req.params as { id: string; name: string };
    if (!/^[\w-]{20,40}$/.test(id)) return reply.status(404).send({ ok: false });
    for (const sub of ['marketing', 'tracker']) {
      const dir = path.join(config.dataDir, 'media', sub, id);
      if (!fs.existsSync(dir)) continue;
      const names = fs.readdirSync(dir);
      const name = names.filter((n) => !n.startsWith('.'))[0];
      if (!name) break;
      let ext = path.extname(name).toLowerCase();
      /* Only a page the app made itself (a printable slip) opens as a page. */
      if (ext === '.html' && names.indexOf('.generated') === -1) ext = '.download';
      const types: Record<string, string> = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
        '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.pdf': 'application/pdf',
        '.html': 'text/html; charset=utf-8'
      };
      reply.header('Cache-Control', 'private, max-age=86400').type(types[ext] || 'application/octet-stream');
      /* Only the app's own generated documents may run as pages; anything a
         user uploaded is sent as a download unless it is a plain image or video. */
      if (!types[ext]) reply.header('Content-Disposition', 'attachment').header('Content-Security-Policy', "sandbox; default-src 'none'");
      /* Boxed in: it may print itself, but it is not this site as far as the browser is concerned. */
      if (ext === '.html') reply.header('Content-Security-Policy', "sandbox allow-scripts allow-modals; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:");
      return reply.send(fs.createReadStream(path.join(dir, name)));
    }
    return reply.status(404).send({ ok: false });
  });

  await mount(app, {
    side: mkt, base: '/marketing', dir: config.marketingDir, inside: INSIDE, extra: () => MEDIA + extras(),
    blurb: 'Its data has not been imported. A super admin can do that in the admin panel: <b>Import &amp; backup</b> → choose <b>Domestic Marketing</b> → pick the Google Sheets export.'
  });
  await mount(app, {
    side: trk, base: '/tracker', dir: config.trackerDir, inside: INSIDE_TRK, extra: () => '',
    blurb: 'Its data has not been imported. A super admin can do that in the admin panel: <b>Import &amp; backup</b> → choose <b>Container Tracker</b> → pick the Google Sheets export.'
  });
}

interface Mount { side: Side; base: string; dir: string; inside: string; extra: () => string; blurb: string }

async function mount(app: FastifyInstance, o: Mount): Promise<void> {
  const side = o.side, rtApp = side.rt, BASE = o.base, title = rtApp.opts.title;
  if (!rtApp.installed) return;


  /* What the page calls, read from the page itself, so nothing else is reachable. */
  const pageSrc = fs.readFileSync(path.join(o.dir, 'App.html'), 'utf8');
  const allowed = new Set<string>();
  for (const m of pageSrc.matchAll(/\bapi\(\s*'([A-Za-z_]\w*)'/g)) if (rtApp.has(m[1]) && !m[1].endsWith('_')) allowed.add(m[1]);

  /* Until its workbook has been imported there is nothing to show — and the
     app's own first run would create accounts with published default
     passwords, which must not happen on a public address. */
  const ready = () => side.ready();
  const NOT_READY = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + '</title><body style="font:16px/1.5 system-ui,sans-serif;background:#f4f1e9;color:#1b1a17;display:grid;place-items:center;min-height:100vh;margin:0">' +
    '<div style="max-width:440px;padding:28px"><h1 style="font-size:22px;margin:0 0 8px">' + title + ' is not set up yet</h1>' +
    '<p>' + o.blurb + '</p>' +
    '<p><a href="/admin/" style="color:#b9860b;font-weight:600">Open the admin panel</a></p></div></body>';

  const page = async (req: any, reply: any) => {
    if (!ready()) return reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(NOT_READY);
    /* Links in alerts open one record: ...?c=<id>. */
    const q = (req.query || {}) as Record<string, string>;
    const parameter: Record<string, string> = {};
    for (const k of Object.keys(q)) if (/^\w{1,20}$/.test(k)) parameter[k] = String(q[k]).slice(0, 200);
    const out: any = await runApp(rtApp, 'doGet', [{ parameter }]);
    let html = String(out._content);
    const end = html.lastIndexOf('})();');
    if (end !== -1) html = html.slice(0, end) + o.inside + html.slice(end);
    const meta = (out._meta || []).map((m: string[]) => '<meta name="' + m[0] + '" content="' + m[1] + '">').join('');
    const titleTag = out._title ? '<title>' + String(out._title).replace(/</g, '&lt;') + '</title>' : '';
    html = html.replace(/<head([^>]*)>/i, (m) => m + titleTag + meta + ssoSnippet(side.key) + bridgeScript(BASE));
    html = html.replace(/<\/body>/i, () => PHONE_CSS[side.key] + o.extra() + switcherSnippet(side.key) + '</body>');
    return reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(html);
  };
  app.get(BASE, page);
  app.get(BASE + '/', page);

  app.post(BASE + '/api/run/:fn', { bodyLimit: config.maxBodyBytes }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const fn = String((req.params as any).fn || '');
    if (!allowed.has(fn) || !ready()) return { ok: false, error: 'Unknown call.' };
    const args = Array.isArray(req.body) ? (req.body as unknown[]) : [];
    /* The first argument is the sign-in (or, for login, the username). The
       app reads it as text whatever was sent, so the checks here must too. */
    if (args.length && typeof args[0] !== 'string') args[0] = args[0] === null || args[0] === undefined ? '' : String(args[0]);
    let attempt: Attempt | null = null;
    if (fn === 'login') {
      attempt = new Attempt(req.ip, args[0]);
      if (attempt.blocked) return { ok: false, error: TOO_MANY };
      await new Promise((r) => setTimeout(r, 250));
    }
    try {
      /* Accounts are created and changed in the admin panel, for every app. */
      if (fn === 'saveUserAdmin') {
        return { ok: false, error: 'Users are managed in the Levanto admin panel now (Users). Ask an administrator.' };
      }
      /* A linked person has one password — the production one — everywhere. */
      if (fn === 'login') {
        const u = side.user(String(args[0] || ''));
        if (u && u.linked) {
          if (!u.active || !prodPasswordOk(u.username, String(args[1] || ''))) return { ok: false, error: 'Invalid username or password.' };
          const token = side.tokenFor(u.username)!;
          attempt!.succeeded();
          await settle(u.username, args[1], String(args[1] || ''));
          return { ok: true, result: { token, boot: await runApp(rtApp, 'boot', [token]) } };
        }
      }
      /* A linked person whose main account was switched off or removed is out here too. */
      if (fn !== 'login' && typeof args[0] === 'string' && args[0]) {
        const who = side.who(args[0]);
        if (who && who.linked && !prodActive(who.username)) return { ok: false, error: 'AUTH' };
      }
      if (fn === 'changePassword') {
        const u = side.who(String(args[0] || ''));
        if (u && u.linked) {
          if (!prodPasswordOk(u.username, String(args[1] || ''))) return { ok: false, error: 'Current password is wrong.' };
          if (String(args[2] || '').length < 6) return { ok: false, error: 'New password must be at least 6 characters.' };
          await commit(() => setPassword(u.username, String(args[2])));
          /* A new password ends every sign-in made with the old one, here and on the dashboard. */
          await commit(() => revokeAll(u.username));
          for (const other of SIDES) await other.signOut(u.username);
          return { ok: true, result: { token: side.tokenFor(u.username) } };
        }
      }
      const result = await runApp(rtApp, fn, args);
      if (attempt) attempt.succeeded();
      return { ok: true, result: result === undefined ? null : result };
    } catch (e: any) {
      const msg = String((e && e.message) || e);
      if (msg !== 'AUTH' && !/Invalid username|not allowed/i.test(msg)) req.log.warn({ app: rtApp.id, fn, err: msg }, 'app call failed');
      return { ok: false, error: msg };
    }
  });
}
