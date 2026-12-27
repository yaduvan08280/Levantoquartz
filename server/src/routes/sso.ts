/**
 * One sign-in for the three screens.
 *
 * The forms app, the dashboard and the admin panel each keep their own
 * sign-in in the browser, as the two Apps Script apps always did. Someone who
 * has signed in to one of them is the same person in the others, so a page
 * that finds itself signed out asks here to be signed in from a sign-in the
 * browser already holds. Every rule still applies: the dashboard stays
 * admins-and-supervisors only, the admin panel admins only, and the forms app
 * shows each person their own forms.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { rt, wb, run, runApp, commit } from '../app.js';
import { screensOf } from '../dispatch/access.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { prepare, settle, passwordOk } from '../passwords.js';
import { SIDES } from '../people.js';
import { dashKeyRevoked } from './dashboard.js';
import { issueSession, sessionWho, storeAccess } from '../stock/core.js';

/** Runs before the page's own scripts. `want` is the sign-in this page uses. */
export function ssoSnippet(want: 'forms' | 'dash' | 'admin' | 'mkt' | 'trk'): string {
  /* The apps' own sign-in screens are never used now: there is one sign-in page. */
  return `<style>.login{display:none!important}</style><script>
(function () {
  var K = { forms: 'sw_tok', admin: 'levanto.admin.token', dash: 'slabworksKey', mkt: 'dm_token', trk: 'ct_token' }, want = ${JSON.stringify(want)};
  function get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  /* Signing out of one screen signs out of all three, or the next page would
     quietly sign straight back in. */
  try {
    var remove = Storage.prototype.removeItem;
    /* Was "sign out" what the person just pressed? */
    var pressedOut = 0;
    document.addEventListener('click', function (e) {
      for (var n = e.target, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentNode, i++) {
        var txt = (n.children && n.children.length > 3) ? '' : String(n.textContent || '').slice(0, 40);
        if (/log.?out|sign.?out/i.test((n.id || '') + ' ' + (n.getAttribute('data-act') || '') + ' ' + (n.getAttribute('title') || '') + ' ' + txt)) { pressedOut = Date.now(); return; }
      }
    }, true);
    var leaving = false;
    Storage.prototype.removeItem = function (k) {
      var mine = this === window.localStorage && (k === K.forms || k === K.admin || k === K.dash || k === K.mkt || k === K.trk);
      if (!mine) { remove.call(this, k); return; }
      if (leaving) { remove.call(this, k); return; }
      leaving = true;
      try { document.documentElement.style.visibility = 'hidden'; } catch (e) {}
      remove.call(this, k);
      /* The app dropped its sign-in by itself (it ran out, or was replaced):
         the person is still signed in elsewhere in this browser, so this
         screen is simply signed in again and carries on. */
      /* ...but never round and round: three tries in half a minute and the
         person is asked to sign in instead. */
      var tries = [];
      try { tries = JSON.parse(sessionStorage.getItem('lev.renew') || '[]').filter(function (t) { return Date.now() - t < 30000; }); } catch (e) {}
      if (Date.now() - pressedOut > 6000 && tries.length < 3) {
        try {
          tries.push(Date.now()); sessionStorage.setItem('lev.renew', JSON.stringify(tries));
          var c = { want: want, token: '', key: '', mkt: '', trk: '', st: get('st_tok') || '' }, d = get(K.dash);
          if (k !== K.forms && k !== K.admin) c.token = get(K.forms) || get(K.admin) || '';
          if (k !== K.dash) c.key = (d && d.key) || '';
          if (k !== K.mkt) c.mkt = get(K.mkt) || '';
          if (k !== K.trk) c.trk = get(K.trk) || '';
          if (c.token || c.key || c.mkt || c.trk || c.st) {
            var x = new XMLHttpRequest();
            x.open('POST', '/api/sso', false);
            x.setRequestHeader('Content-Type', 'application/json');
            x.send(JSON.stringify(c));
            var r = JSON.parse(x.responseText || '{}');
            if (r && r.ok && r.value) {
              localStorage.setItem(K[want], JSON.stringify(r.value));
              location.reload();
              return;
            }
          }
        } catch (e) {}
      }
      /* Signed out: of everything, and back to the one sign-in page. A
         moment is left for the app to tell the server. */
      remove.call(this, K.forms); remove.call(this, K.admin); remove.call(this, K.dash); remove.call(this, K.mkt); remove.call(this, K.trk); remove.call(this, 'st_tok');
      setTimeout(function () { location.replace('/login' + (Date.now() - pressedOut > 6000 ? '?next=' + encodeURIComponent(location.pathname + location.search) : '')); }, 250);
    };
  } catch (e) {}
  /* An iPhone zooms the whole page in when a field with small text is
     tapped, and leaves it zoomed. This stops that; pinch-zoom still works. */
  try {
    if (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      document.addEventListener('DOMContentLoaded', function () {
        var m = document.querySelector('meta[name=viewport]');
        if (m && !/maximum-scale/.test(m.content)) m.content += ', maximum-scale=1';
      });
    }
  } catch (e) {}
  /* Not signed in to this screen and nothing to sign in from: the one sign-in
     page, which brings the person back here. Signed in, but not allowed this
     screen: their own apps instead. */
  function away(signedIn) {
    try { document.documentElement.style.visibility = 'hidden'; } catch (e) {}
    var here = location.pathname + location.search;
    location.replace(!signedIn ? '/login?next=' + encodeURIComponent(here) : want === 'forms' ? '/start' : '/start?choose&denied=' + want);
  }
  try {
    var own = get(K[want]);
    if (want === 'dash' ? own && own.key : own) return;
    var forms = get(K.forms) || get(K.admin), dash = get(K.dash), mkt = get(K.mkt), trk = get(K.trk), st = get('st_tok');
    if (!forms && !(dash && dash.key) && !mkt && !trk && !st) { away(false); return; }
    var x = new XMLHttpRequest();
    x.open('POST', '/api/sso', false);
    x.setRequestHeader('Content-Type', 'application/json');
    x.send(JSON.stringify({ want: want, token: forms || '', key: (dash && dash.key) || '', mkt: mkt || '', trk: trk || '', st: st || '' }));
    var r = JSON.parse(x.responseText || '{}');
    if (r && r.ok && r.value) {
      /* Marketing keeps a snapshot of the last person's data; a new sign-in must not start from it. */
      if (want === 'mkt') localStorage.removeItem('dm_snap');
      if (want === 'trk') localStorage.removeItem('ct_snap');
      localStorage.setItem(K[want], JSON.stringify(r.value));
    } else away(true);
  } catch (e) {}
})();
</script>`;
}

/**
 * Links between the screens, added to the forms app and the dashboard as
 * they are served (their files are untouched). Each person sees only the
 * screens their role may open, and a link opens in the same tab, so the
 * browser's Back button goes back to where they were.
 */
export function switcherSnippet(here: 'forms' | 'dash' | 'mkt' | 'trk'): string {
  return `<script src="/lev-shell.js" data-app="${here}"></script><script>
(function () {
  var here = ${JSON.stringify(here)}, last = null;
  var APPS = {
    forms: { url: '/', label: 'Forms app', hint: 'Enter production data', chip: 'FM', ic: '✎' },
    dash:  { url: '/dashboard', label: 'Dashboard', hint: 'Production overview and reports', chip: 'DB', ic: '▦' },
    mkt:   { url: '/marketing', label: 'Marketing', hint: 'Field sales: visits, customers, orders', chip: 'MK', ic: '◈' },
    trk:   { url: '/tracker', label: 'Containers', hint: 'Export containers, booking to gate-in', chip: 'CT', ic: '▤' },
    store: { url: '/store', label: 'Store', hint: 'Indents, stock, purchase and gate', chip: 'ST', ic: '▣' },
    disp:  { url: '/dispatch', label: 'Dispatch', hint: 'Scan slabs out, verify stock, repolish', chip: 'DP', ic: '⇥' },
    admin: { url: '/admin/', label: 'Admin panel', hint: 'Users, raw data and backups', chip: 'AD', ic: '⚙' }
  };
  function get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  function creds() {
    var d = get('slabworksKey');
    return { token: get('sw_tok') || get('levanto.admin.token') || '', key: (d && d.key) || '', mkt: get('dm_token') || '', trk: get('ct_token') || '', st: get('st_tok') || '' };
  }
  function clear() {
    var old = document.querySelectorAll('[data-lev-switch]');
    for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
  }
  function go(url) { return function (e) { e.preventDefault(); e.stopPropagation(); location.href = url; }; }
  function make(tag, cls, html, url) {
    var n = document.createElement(tag);
    n.className = cls; n.setAttribute('data-lev-switch', '1'); n.innerHTML = html;
    if (url) { n.type = 'button'; n.addEventListener('click', go(url), true); }
    return n;
  }
  /* The links fold away behind one line, to leave room for the app's own menu. The choice is kept, and is the same in every app. */
  var shown = [];
  function hidden() { try { return localStorage.getItem('lev.apps.hidden') === '1'; } catch (e) { return false; } }
  var BTN = 'flex:0 0 auto;width:26px;height:26px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:none;color:#C9C5B7;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;margin:0';
  var ARROW = { down: 'M6 9l6 6 6-6', up: 'M6 15l6-6 6 6' };
  /* The button beside the person's name, as the admin panel has it: it folds the links to the other apps away and brings them back. */
  function fold(css) {
    var off = hidden();
    var n = document.createElement('button');
    n.type = 'button'; n.setAttribute('data-lev-switch', '1'); n.setAttribute('aria-expanded', off ? 'false' : 'true');
    n.title = off ? 'Show the other apps' : 'Hide the other apps'; n.setAttribute('aria-label', n.title);
    n.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="' + (off ? ARROW.up : ARROW.down) + '"/></svg>';
    n.style.cssText = BTN + (css || '');
    n.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      try { localStorage.setItem('lev.apps.hidden', off ? '0' : '1'); } catch (x) {}
      render(shown);
    }, true);
    return n;
  }
  function render(apps) {
    clear();
    shown = apps;
    var list = apps.filter(function (a) { return a !== here && APPS[a]; });
    if (!list.length) return;
    var off = hidden();
    if (here === 'forms') {
      var foot = document.querySelector('.sidebar .foot'), before = document.getElementById('notifyBtnD');
      var sheet = document.querySelector('#menuSheet .sheet-body'), out = document.getElementById('mLogout');
      /* beside the name: the name's own block is made to hold it at its right */
      var who = foot && foot.querySelector('.who');
      if (who) { who.style.position = 'relative'; who.appendChild(fold(';position:absolute;right:8px;top:50%;transform:translateY(-50%)')); }
      list.forEach(function (a) {
        var x = APPS[a];
        if (foot && !off) foot.insertBefore(make('button', 'navitem', '<span class="chip">' + x.chip + '</span>' + x.label, x.url), before);
        if (sheet) sheet.insertBefore(make('button', 'menurow', '<b>' + x.label + '</b><i>' + x.hint + '</i>', x.url), out);
      });
    } else if (here === 'mkt' || here === 'trk') {
      var mfoot = document.querySelector('.side-foot'), pill = mfoot && mfoot.querySelector('.src-pill');
      if (!mfoot) return;
      /* beside the name: the name's block is put in a row of its own, once, with the button at its right */
      var meBox = document.getElementById('meBox'), row = document.getElementById('levMeRow');
      if (meBox && !row) {
        row = document.createElement('div'); row.id = 'levMeRow'; row.style.cssText = 'display:flex;align-items:center;gap:8px';
        meBox.parentNode.insertBefore(row, meBox); row.appendChild(meBox); meBox.style.flex = '1'; meBox.style.minWidth = '0';
      }
      if (row) row.appendChild(fold());
      if (off) return;
      list.forEach(function (a) {
        var x = APPS[a];
        var b = make('button', '', '<span style="width:18px;text-align:center;opacity:.8">' + x.ic + '</span> ' + x.label, x.url);
        b.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;background:none;border:0;color:#C9C5B7;font:inherit;font-size:13px;padding:8px 4px;cursor:pointer;text-align:left';
        mfoot.insertBefore(b, pill);
      });
    } else {
      /* Under the person's name at the foot of the menu, where the forms
         app and the admin panel have them. */
      var dfoot = document.querySelector('.side-foot'), user = document.getElementById('sideUser');
      if (!dfoot) return;
      var after = user && user.parentNode === dfoot ? user.nextSibling : dfoot.firstChild;
      /* beside the name, before Log out */
      var lo = document.getElementById('logoutBtn');
      if (lo) lo.style.whiteSpace = 'nowrap';                      // "Log out" stays on one line beside the new button
      if (user && !user.hidden) user.insertBefore(fold(';margin-left:auto;margin-right:2px'), lo);
      else dfoot.insertBefore(fold(';margin:0 0 6px 6px'), after);
      if (off) return;
      list.forEach(function (a) {
        var x = APPS[a];
        dfoot.insertBefore(make('button', 'nav-item', '<span class="ic">' + x.ic + '</span> ' + x.label, x.url), after);
      });
    }
  }
  var nameShown = null;
  function check() {
    var c = creds(), sig = c.token + '|' + c.key + '|' + c.mkt + '|' + c.trk + '|' + c.st;
    /* The Dashboard shows the person's name a moment after it opens; the button moves beside it then. */
    var u = document.getElementById('sideUser'), named = !!(u && !u.hidden);
    if (sig === last) { if (named !== nameShown) { nameShown = named; render(shown); } return; }
    nameShown = named;
    last = sig;
    if (!c.token && !c.key && !c.mkt && !c.trk && !c.st) { clear(); return; }
    var x = new XMLHttpRequest();
    x.open('POST', '/api/apps', true);
    x.setRequestHeader('Content-Type', 'application/json');
    x.onload = function () {
      try { var r = JSON.parse(x.responseText || '{}'); render(r && r.ok ? r.apps : []); } catch (e) { clear(); }
    };
    x.send(JSON.stringify(c));
  }
  document.addEventListener('DOMContentLoaded', function () { check(); setInterval(check, 1500); });
})();
</script>`;
}

/**
 * Whose browser is this? A forms/admin session, a dashboard key, or the
 * marketing sign-in of a LINKED account (see people.ts) — an unlinked
 * marketing account says nothing about who someone is on the production side.
 */
type Creds = { token?: string; key?: string; mkt?: string; trk?: string; st?: string };

/* A sign-in lasts as long as it is being used: each time a screen opens, it
   is good for another SESSION_DAYS (30 unless set). Only a device left
   unused that long, or a sign-out, ends it. */
const SESSION_DAYS = Math.max(1, Number(process.env.SESSION_DAYS) || 30);

/** A forms sign-in for someone already known to be who they say: the forms' own login refuses a person with no forms. */
function openSession(u: any): Promise<string> {
  return commit(() => {
    const t = rt.call('fToken_', []) as string;
    const hours = Number(rt.global('FORMS_CFG').SESSION_HOURS) || 12;
    rt.call('fSaveSession_', [t, {
      username: u.username, display: u.display, role: u.role, forms: rt.call('fAssigned_', [u.assigned]), exp: Date.now() + hours * 3600 * 1000
    }]);
    return t;
  });
}

async function identify(b: Creds): Promise<string> {
  if (b.token) {
    try {
      const sess: any = await run('fRequireSession_', [String(b.token)]);
      const until = Date.now() + SESSION_DAYS * 864e5;
      if (sess && sess.username && !(Number(sess.exp) > until - 3600 * 1000)) {
        await commit(() => rt.call('fSaveSession_', [String(b.token), { ...sess, exp: until }]));
      }
      return String((sess && sess.username) || '');
    } catch { /* expired */ }
  }
  if (b.key && rt.has('dashCheck_') && !dashKeyRevoked(b.key)) {
    const who: any = rt.call('dashCheck_', [String(b.key)]);
    if (who && who.ok) return who.user.username;
  }
  for (const side of SIDES) {
    const tok = b[side.key];
    if (!tok) continue;
    const m = side.who(String(tok));
    if (m && m.active && m.linked) return m.username;
  }
  /* A Store sign-in: the only one a person with no production forms holds. */
  if (b.st) {
    try { const w = await sessionWho(String(b.st)); if (w) return w.username; } catch { /* the store module is not there yet */ }
  }
  return '';
}

const TOKEN_KEY: Record<string, string> = { mkt: 'dm_token', trk: 'ct_token' };

/** What the dashboard keeps as its sign-in, for someone allowed to open it; else null. */
function dashValue(username: string): { key: string; user: unknown; hide: unknown; names: unknown } | null {
  if (!rt.has('dashUser_') || !rt.has('doGet')) return null;
  const du: any = rt.call('dashUser_', [username]);
  const roles: string[] = (rt.global('DASH_AUTH') || {}).ROLES || [];
  if (!du || !du.active || roles.indexOf(du.role) === -1) return null;
  const who: any = rt.call('dashWho_', [du]);
  return { key: rt.call('dashMakeKey_', [du.username]) as string, user: who.user, hide: who.hide, names: who.names };
}

let shellText: string | null = null;

export async function ssoRoutes(app: FastifyInstance): Promise<void> {
  /* The strip of app tabs every screen shows on a phone (server/extras/shell.js). */
  /* ---- the site as an installable app (Android, Windows, iPhone) ---- */
  const extra = (name: string) => fs.readFileSync(path.join(config.root, 'extras', name));
  app.get('/manifest.webmanifest', async (_req, reply) => reply.header('Cache-Control', 'no-cache').type('application/manifest+json; charset=utf-8').send(JSON.stringify({
    name: 'Levanto', short_name: 'Levanto', description: 'Levanto Quartz — production forms, dashboard, marketing, container tracking, store and dispatch',
    id: '/start', start_url: '/start', scope: '/', display: 'standalone', orientation: 'any',
    background_color: '#121110', theme_color: '#121110', lang: 'en',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ],
    shortcuts: [
      { name: 'Forms', url: '/' }, { name: 'Dashboard', url: '/dashboard' },
      { name: 'Marketing', url: '/marketing' }, { name: 'Containers', url: '/tracker' }, { name: 'Store', url: '/store' },
      { name: 'Dispatch', url: '/dispatch' }
    ]
  })));
  app.get('/icons/:name', async (req, reply) => {
    const name = String((req.params as any).name || '');
    if (!/^[\w-]+\.png$/.test(name) || !fs.existsSync(path.join(config.root, 'extras', 'icons', name))) return reply.status(404).send({ ok: false });
    return reply.header('Cache-Control', 'public, max-age=604800').type('image/png').send(extra(path.join('icons', name)));
  });
  /* Must be served from the top of the site to cover every app. Never cached, so an update reaches everyone. */
  app.get('/sw.js', async (_req, reply) => reply.header('Cache-Control', 'no-cache').header('Service-Worker-Allowed', '/')
    .type('application/javascript; charset=utf-8').send(extra('sw.js')));
  /* Where the installed app opens: the person's last app, or a list to choose from. */
  app.get('/start', async (_req, reply) => reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(extra('start.html')));

  app.get('/lev-shell.js', async (_req, reply) => {
    if (shellText === null || process.env.NODE_ENV !== 'production') {
      try { shellText = fs.readFileSync(path.join(config.root, 'extras', 'shell.js'), 'utf8'); } catch { shellText = ''; }
    }
    return reply.header('Cache-Control', 'no-cache').type('application/javascript; charset=utf-8').send(shellText);
  });

  /** Which screens this person's role may open. */
  app.post('/api/apps', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = (req.body || {}) as Creds;
    const username = await identify(b);
    const u: any = username ? rt.call('fFindUser_', [username]) : null;
    if (!u || !u.active) {
      /* A marketing-only person: that one app is all there is. */
      const only = SIDES.filter((side) => side.who(String(b[side.key] || ''))).map((side) => side.key as string);
      return only.length ? { ok: true, apps: only } : { ok: false, apps: [] };
    }
    const apps: string[] = [];
    if ((rt.call('fAssigned_', [u.assigned]) as string[]).length) apps.push('forms');
    const dashRoles: string[] = (rt.global('DASH_AUTH') || {}).ROLES || [];
    if (rt.has('doGet') && dashRoles.indexOf(u.role) !== -1) apps.push('dash');
    for (const side of SIDES) {
      const m = side.user(u.username);
      if (m && m.active && m.linked) apps.push(side.key);
    }
    try { if (await storeAccess(u.username)) apps.push('store'); } catch { /* the store module is not there yet */ }
    if (screensOf(wb, u.username, u.role).length) apps.push('disp');
    if (u.role === 'admin') apps.push('admin');
    return { ok: true, role: u.role, apps };
  });

  /* ------------------------------------------------ one sign-in page -- */
  app.get('/login', async (_req, reply) => reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(extra('login.html')));

  /**
   * The one sign-in. A username and password are tried against the person's
   * main account and against any account of their own they have in the other
   * apps; the answer holds a sign-in for every screen they may open, under
   * the names each screen keeps its own in.
   */
  app.post('/api/login', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = (req.body || {}) as { username?: string; password?: string };
    const username = String(b.username || '').trim().toLowerCase().slice(0, 64);
    const password = String(b.password === undefined || b.password === null ? '' : b.password);
    if (!username || !password) return reply.status(400).send({ ok: false, error: 'Type your username and password.' });
    const attempt = new Attempt(req.ip, username);
    if (attempt.blocked) return reply.status(429).send({ ok: false, error: TOO_MANY });
    await new Promise((r) => setTimeout(r, 250));

    const store: Record<string, unknown> = {};
    const apps: string[] = [];
    let name = '';

    /* The main account: forms, dashboard, admin panel, and every app joined to it. */
    const pass = await prepare(username, password);
    const u: any = rt.call('fFindUser_', [username]);
    if (u && u.active && passwordOk(username, password)) {
      name = u.display || u.username;
      let token = '';
      const res: any = await run('api_login', [username, pass]);
      if (res && res.ok) token = String(res.token);
      /* The Dispatch app uses the forms' own sign-in, also for someone with no forms. */
      const screens = screensOf(wb, u.username, u.role).length > 0;
      if (!token && screens) token = await openSession(u);
      await settle(username, password, pass);
      if (token) await identify({ token });           // good for SESSION_DAYS from the start
      if (token && (rt.call('fAssigned_', [u.assigned]) as string[]).length) { store.sw_tok = token; apps.push('forms'); }
      if (token && screens) { store.sw_tok = token; apps.push('disp'); }
      const dash = dashValue(u.username);
      if (dash) { store.slabworksKey = dash; apps.push('dash'); }
      for (const side of SIDES) {
        /* One app being unable to sign someone in must never keep them out of the rest. */
        let t: string | null = null;
        try { t = side.tokenFor(u.username); } catch (e) { req.log.error({ err: e, app: side.key }, 'could not sign in to this app'); }
        if (t) { store[TOKEN_KEY[side.key]] = t; apps.push(side.key); }
      }
      await commit(() => undefined);                  // a secret drawn just now is kept
      /* The Store app: anyone with a store role, forms or no forms. */
      try { const st = await issueSession(u.username); if (st) { store.st_tok = st; apps.push('store'); } }
      catch (e) { req.log.error({ err: e, app: 'store' }, 'could not sign in to this app'); }
      /* An administrator with no forms of their own still reaches the admin panel. */
      if (u.role === 'admin' && token) { store['levanto.admin.token'] = token; apps.push('admin'); }
    }

    /* An account of its own in one of the other apps, with its own password. */
    for (const side of SIDES) {
      if (store[TOKEN_KEY[side.key]]) continue;
      const m = side.user(username);
      if (!m || !m.active || m.linked) continue;
      try {
        const r: any = await runApp(side.rt, 'login', [username, password]);
        if (r && r.token) { store[TOKEN_KEY[side.key]] = String(r.token); apps.push(side.key); if (!name) name = m.name || m.username; }
      } catch { /* not this account's password */ }
    }

    if (!apps.length) {
      const known = !!u && u.active && passwordOk(username, password);
      return reply.status(401).send({ ok: false, error: known ? 'Your account has no app assigned yet. Ask your administrator.' : 'Wrong username or password.' });
    }
    attempt.succeeded();
    const order = ['forms', 'dash', 'mkt', 'trk', 'store', 'disp', 'admin'];
    return { ok: true, name, apps: order.filter((a) => apps.indexOf(a) !== -1), store };
  });

  app.post('/api/sso', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = (req.body || {}) as Creds & { want?: string };
    let token = '';
    if (b.token) {
      try { await run('fRequireSession_', [String(b.token)]); token = String(b.token); } catch { /* expired */ }
    }
    const username = await identify(b);
    if (!username) return { ok: false };
    const wanted = SIDES.find((side) => side.key === b.want);
    if (wanted) {
      let t: string | null = null;
      try { t = wanted.tokenFor(username); } catch (e) { req.log.error({ err: e, app: wanted.key }, 'could not sign in to this app'); }
      await commit(() => undefined);
      return t ? { ok: true, value: t } : { ok: false };
    }
    const u: any = rt.call('fFindUser_', [username]);
    if (!u || !u.active) return { ok: false };

    if (b.want === 'store') {
      const st = await issueSession(u.username);
      return st ? { ok: true, value: st } : { ok: false };
    }
    if (b.want === 'dash') {
      const value = dashValue(u.username);
      return value ? { ok: true, value } : { ok: false };
    }

    if (b.want === 'admin' && u.role !== 'admin') return { ok: false };
    if (token) return { ok: true, value: token };

    /* Came in on a dashboard key: open a forms session for the same person. */
    const forms: string[] = rt.call('fAssigned_', [u.assigned]) as string[];
    if (!forms.length && !screensOf(wb, u.username, u.role).length) return { ok: false };
    const fresh = await openSession(u);
    return { ok: true, value: fresh };
  });
}
