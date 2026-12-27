/* The phone shell: one "Apps" button in the header of every Levanto screen
   (forms, dashboard, marketing, admin panel). It looks the same and sits in
   the same corner everywhere, and opens the same list of apps, so moving
   between them is two taps from anywhere and costs no screen height.

   Phones only (screens up to 820px wide). Shown only to people who may open
   more than one app. The apps' own files are not changed: this is served as
   /lev-shell.js and added to each page as it goes out. */
(function () {
  'use strict';
  var me = document.currentScript, here = (me && me.getAttribute('data-app')) || '';
  var MAXW = 820;

  /* ---- installable: every screen says it belongs to the one "Levanto" app ---- */
  (function () {
    var head = document.head || document.documentElement;
    var add = function (tag, attrs, unless) {
      if (unless && document.querySelector(unless)) return;
      var el = document.createElement(tag);
      for (var k in attrs) el.setAttribute(k, attrs[k]);
      head.appendChild(el);
    };
    add('link', { rel: 'manifest', href: '/manifest.webmanifest' }, 'link[rel=manifest]');
    add('link', { rel: 'apple-touch-icon', href: '/icons/apple-180.png' }, 'link[rel=apple-touch-icon]');
    add('link', { rel: 'icon', type: 'image/png', href: '/icons/icon-192.png' }, 'link[rel~=icon]');
    add('meta', { name: 'theme-color', content: '#121110' }, 'meta[name=theme-color]');
    add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' }, 'meta[name=apple-mobile-web-app-capable]');
    add('meta', { name: 'mobile-web-app-capable', content: 'yes' }, 'meta[name=mobile-web-app-capable]');
    add('meta', { name: 'apple-mobile-web-app-title', content: 'Levanto' }, 'meta[name=apple-mobile-web-app-title]');
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      try { navigator.serviceWorker.register('/sw.js').catch(function () {}); } catch (e) {}
    }
  })();
  /* ---- riding out an update ----
     When the app is updated the server is away for a few seconds. A call made
     in that gap is simply made again until the server answers, so the person
     sees a short "one moment" instead of an error and loses nothing. Only
     calls that can safely be repeated word for word are retried, and only
     when the server said it was not there (not when it gave an answer). */
  (function () {
    var real = window.fetch;
    if (!real || real.__lev) return;
    var waiting = 0, pill = null;
    function show() {
      if (pill || !document.body) return;
      pill = document.createElement('div');
      pill.setAttribute('role', 'status');
      pill.style.cssText = 'position:fixed;left:50%;top:calc(10px + env(safe-area-inset-top));transform:translateX(-50%);z-index:100002;background:#232220;color:#F2C14E;' +
        'font:600 13px/1.2 Inter,system-ui,sans-serif;padding:9px 16px;border-radius:999px;box-shadow:0 6px 24px rgba(0,0,0,.3);pointer-events:none';
      pill.textContent = 'Updating — one moment…';
      document.body.appendChild(pill);
    }
    function hide() { if (pill && !waiting) { if (pill.parentNode) pill.parentNode.removeChild(pill); pill = null; } }
    var wrapped = function (input, init) {
      var self = this, args = arguments;
      var url = typeof input === 'string' ? input : '';
      var same = url.charAt(0) === '/' && url.charAt(1) !== '/' || url.indexOf(location.origin + '/') === 0;
      var again = same && (!init || init.body === undefined || init.body === null || typeof init.body === 'string') && !(init && init.signal);
      if (!again) return real.apply(self, args);
      var tries = 0, mine = false;
      function pause() {
        tries++;
        if (!mine) { mine = true; waiting++; }
        show();
        return new Promise(function (res) { setTimeout(res, tries < 3 ? 1000 : 2000); });
      }
      function done() { if (mine) { mine = false; waiting--; } hide(); }
      function go() {
        return real.call(self, input, init).then(function (r) {
          if ((r.status === 502 || r.status === 503 || r.status === 504) && tries < 12) return pause().then(go);
          done(); return r;
        }, function (e) {
          if (tries < 12 && navigator.onLine !== false) return pause().then(go);
          done(); throw e;
        });
      }
      return go();
    };
    wrapped.__lev = true;
    window.fetch = wrapped;
  })();

  var installEvent = null;
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installEvent = e; });
  window.addEventListener('appinstalled', function () { installEvent = null; });
  var APPS = {
    forms: { url: '/', label: 'Forms', hint: 'Enter production data', icon: '<path d="M5 4h14v16H5z"/><path d="M9 9h6M9 13h6M9 17h4"/>' },
    dash:  { url: '/dashboard', label: 'Dashboard', hint: 'Production overview and reports', icon: '<path d="M5 20V10M11 20V4M17 20v-7M21 20H3"/>' },
    mkt:   { url: '/marketing', label: 'Marketing', hint: 'Visits, customers and orders', icon: '<path d="M12 21s7-6.2 7-11a7 7 0 0 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>' },
    trk:   { url: '/tracker', label: 'Containers', hint: 'Export containers, booking to gate-in', icon: '<rect x="3" y="7" width="18" height="11" rx="1.5"/><path d="M7 7v11M11 7v11M15 7v11M19 7v11"/>' },
    store: { url: '/store', label: 'Store', hint: 'Indents, stock, purchase and gate', icon: '<path d="M3 8l9-5 9 5v8l-9 5-9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>' },
    disp:  { url: '/dispatch', label: 'Dispatch', hint: 'Scan slabs out, verify stock, repolish', icon: '<path d="M4 6v12M7 6v12M11 6v12M14 6v12M17 6v12M20 6v12"/>' },
    admin: { url: '/admin/', label: 'Admin panel', hint: 'Users, raw data and backups', icon: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>' }
  };
  var ORDER = ['forms', 'dash', 'mkt', 'trk', 'store', 'disp', 'admin'];
  var GRID = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/></svg>';

  /* Where the button goes in each app's own header: always its right-hand end. */
  var PLACE = {
    forms: function (b) { var m = document.getElementById('menuBtn'); if (m && m.parentNode) { m.parentNode.insertBefore(b, m); return true; } },
    dash:  function (b) { var a = document.querySelector('.topbar > .topbar-actions'); if (a && a.parentNode) { a.parentNode.insertBefore(b, a); return true; } },
    mkt:   function (b) { var m = document.getElementById('mMe'); if (m && m.parentNode) { m.parentNode.insertBefore(b, m); return true; } },
    trk:   function (b) { var m = document.getElementById('mMe'); if (m && m.parentNode) { m.parentNode.insertBefore(b, m); return true; } },
    store: function (b) { var m = document.getElementById('stApps'); if (m) { m.appendChild(b); return true; } },
    disp:  function (b) { var m = document.getElementById('dpApps'); if (m) { m.appendChild(b); return true; } },
    admin: function (b) { var f = document.querySelector('.side .foot'); if (f) { f.insertBefore(b, f.firstChild); return true; } }
  };

  var css = '#levApps{display:none}' +
    '@media (max-width:' + MAXW + 'px){' +
    '#levApps{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:42px;height:42px;border-radius:13px;border:0;padding:0;margin:0;cursor:pointer;' +
      '-webkit-tap-highlight-color:transparent;-webkit-appearance:none;appearance:none}' +
    '#levApps svg{width:21px;height:21px;fill:currentColor}' +
    /* on the dark headers (forms, admin) and on the light ones (dashboard, Marketing) */
    '#levApps.forms,#levApps.admin{background:rgba(255,255,255,.1);color:#F2C14E}#levApps.forms{margin-right:6px}#levApps.admin{margin-right:4px}' +
    '#levApps.dash,#levApps.mkt,#levApps.trk,#levApps.store,#levApps.disp{background:#232220;color:#F2C14E}#levApps.dash{margin-left:auto}#levApps.mkt,#levApps.trk,#levApps.store,#levApps.disp{margin-left:auto;margin-right:8px}' +
    '#levApps:active{transform:scale(.94)}' +
    /* The same links inside each app's own menu are now redundant on a phone. */
    'html.lev-apps [data-lev-switch],html.lev-apps .lev-applink{display:none!important}' +
    '}' +
    '#levScrim{position:fixed;inset:0;background:rgba(18,17,16,.5);z-index:100000;opacity:0;transition:opacity .2s;-webkit-tap-highlight-color:transparent}' +
    '#levScrim.on{opacity:1}' +
    '#levSheet{position:fixed;left:0;right:0;bottom:0;z-index:100001;background:#FBFAF6;border-radius:22px 22px 0 0;padding:10px 14px calc(16px + env(safe-area-inset-bottom));' +
      'box-shadow:0 -12px 40px rgba(0,0,0,.25);transform:translateY(105%);transition:transform .24s cubic-bezier(.2,.8,.2,1);' +
      'font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1B1A17;max-height:86vh;overflow-y:auto}' +
    '#levSheet.on{transform:none}' +
    '#levSheet .grip{width:42px;height:4px;border-radius:4px;background:#D9D4C6;margin:0 auto 12px}' +
    '#levSheet h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#8F8A7C;font-weight:700;margin:0 6px 8px}' +
    '#levSheet a{display:flex;align-items:center;gap:14px;padding:12px 10px;border-radius:14px;text-decoration:none;color:inherit;-webkit-tap-highlight-color:transparent}' +
    '#levSheet a:active{background:#F1EDE2}' +
    '#levSheet a .ic{flex:0 0 auto;width:46px;height:46px;border-radius:13px;background:#232220;color:#F2C14E;display:flex;align-items:center;justify-content:center}' +
    '#levSheet a .ic svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}' +
    '#levSheet a b{display:block;font-size:16px;font-weight:700;line-height:1.25}#levSheet a i{display:block;font-style:normal;font-size:13px;color:#6B675C;margin-top:1px}' +
    '#levSheet a.inst{margin-top:6px;border-top:1px solid #E6E2D8;border-radius:0 0 14px 14px;padding-top:14px}#levSheet a.inst .ic{background:#EFECE3;color:#232220}' +
    '#levSheet a.on{background:#FBF1D3}#levSheet a.on .ic{background:#F2C14E;color:#232220}' +
    '#levSheet a .now{margin-left:auto;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#9A6A00;white-space:nowrap}';
  var style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);

  function get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  function creds() {
    var d = get('slabworksKey');
    return { token: get('sw_tok') || get('levanto.admin.token') || '', key: (d && d.key) || '', mkt: get('dm_token') || '', trk: get('ct_token') || '', st: get('st_tok') || '' };
  }
  function mine() {
    return here === 'forms' || here === 'disp' ? get('sw_tok') : here === 'admin' ? get('levanto.admin.token') : here === 'dash' ? (get('slabworksKey') || {}).key : here === 'trk' ? get('ct_token') : here === 'store' ? get('st_tok') : get('dm_token');
  }
  function remember(apps) { try { sessionStorage.setItem('lev.apps', JSON.stringify(apps)); } catch (e) {} }
  function recall() { try { return JSON.parse(sessionStorage.getItem('lev.apps') || 'null'); } catch (e) { return null; } }

  /* ------------------------------------------------------------ the list */
  var open = null;
  function close() {
    if (!open) return;
    var o = open; open = null;
    o.scrim.classList.remove('on'); o.sheet.classList.remove('on');
    setTimeout(function () { if (o.scrim.parentNode) o.scrim.parentNode.removeChild(o.scrim); if (o.sheet.parentNode) o.sheet.parentNode.removeChild(o.sheet); }, 260);
  }
  function show() {
    if (open || list.length < 2) return;
    var scrim = document.createElement('div'); scrim.id = 'levScrim';
    var sheet = document.createElement('div'); sheet.id = 'levSheet'; sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-label', 'Switch app');
    var h = '<div class="grip"></div><h2>Switch app</h2>';
    list.forEach(function (a) {
      var x = APPS[a], on = a === here;
      h += '<a href="' + x.url + '"' + (on ? ' class="on" aria-current="page"' : '') + '><span class="ic"><svg viewBox="0 0 24 24" aria-hidden="true">' + x.icon + '</svg></span>' +
        '<span><b>' + x.label + '</b><i>' + x.hint + '</i></span>' + (on ? '<span class="now">You are here</span>' : '') + '</a>';
    });
    if (installEvent) h += '<a href="#" class="inst"><span class="ic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg></span><span><b>Install app</b><i>Put Levanto on this device, like any other app</i></span></a>';
    sheet.innerHTML = h;
    scrim.addEventListener('click', close);
    sheet.addEventListener('click', function (e) {
      var a = e.target.closest ? e.target.closest('a') : null;
      if (a && a.classList.contains('inst')) {
        e.preventDefault(); close();
        if (installEvent) { var ev = installEvent; installEvent = null; try { ev.prompt(); } catch (err) {} }
        return;
      }
      if (a && a.classList.contains('on')) { e.preventDefault(); close(); }
    });
    document.body.appendChild(scrim); document.body.appendChild(sheet);
    open = { scrim: scrim, sheet: sheet };
    requestAnimationFrame(function () { scrim.classList.add('on'); sheet.classList.add('on'); });
  }
  window.addEventListener('keydown', function (e) { if (open && e.key === 'Escape') { e.stopPropagation(); close(); } }, true);
  /* Coming back with the phone's Back button must not find the list still open. */
  window.addEventListener('pageshow', close);

  /* ---------------------------------------------------------- the button */
  var list = [];
  function ensure() {
    var btn = document.getElementById('levApps');
    if (list.length < 2) {
      if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
      document.documentElement.classList.remove('lev-apps');
      close();
      return;
    }
    document.documentElement.classList.add('lev-apps');
    if (btn && btn.isConnected) return;
    btn = document.createElement('button');
    btn.id = 'levApps'; btn.type = 'button'; btn.className = here;
    btn.setAttribute('aria-label', 'Switch app'); btn.title = 'Switch app';
    btn.innerHTML = GRID;
    btn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); show(); });
    if (!(PLACE[here] && PLACE[here](btn))) return;          // its header is not on the page yet; tried again shortly
  }
  function setApps(apps) {
    list = ORDER.filter(function (a) { return apps && apps.indexOf(a) !== -1; });
    if (list.indexOf(here) === -1) list = [];                 // this screen is showing its sign-in
    ensure();
  }

  var last = null;
  function check() {
    if (!mine()) { last = null; setApps([]); return; }
    try { if (localStorage.getItem('lev.last') !== here) localStorage.setItem('lev.last', here); } catch (e) {}   // where the installed app opens next time
    ensure();                                                // the app may have redrawn its header
    var c = creds(), sig = c.token + '|' + c.key + '|' + c.mkt + '|' + c.trk + '|' + c.st;
    if (sig === last) return;
    last = sig;
    var x = new XMLHttpRequest();
    x.open('POST', '/api/apps', true);
    x.setRequestHeader('Content-Type', 'application/json');
    x.onload = function () {
      try { var r = JSON.parse(x.responseText || '{}'), apps = r && r.ok ? r.apps : []; remember(apps); setApps(apps); } catch (e) { setApps([]); }
    };
    x.onerror = function () { last = null; };
    x.send(JSON.stringify(c));
  }
  function start() {
    if (mine()) setApps(recall() || []);                     // at once, from what the last page knew; then confirmed
    check();
    setInterval(check, 1000);
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
