/* The phone shell: one strip of app tabs across the top of every Levanto
   screen (forms, dashboard, marketing, admin panel), the same everywhere, so
   moving between the apps is one tap and always in the same place.

   Phones only (screens up to 820px wide). Shown only to people who may open
   more than one app. The apps' own files are not changed: this is served as
   /lev-shell.js and added to each page as it goes out. */
(function () {
  'use strict';
  var me = document.currentScript, here = (me && me.getAttribute('data-app')) || '';
  var H = 46, MAXW = 820;
  var APPS = {
    forms: { url: '/', label: 'Forms', icon: '<path d="M4 4h16v16H4z"/><path d="M8 9h8M8 13h8M8 17h5"/>' },
    dash:  { url: '/dashboard', label: 'Dashboard', icon: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>' },
    mkt:   { url: '/marketing', label: 'Marketing', icon: '<path d="M12 21s7-6.2 7-11a7 7 0 0 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/>' },
    admin: { url: '/admin/', label: 'Admin', icon: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.6 3.1-6 7-6s7 2.4 7 6"/>' }
  };
  var ORDER = ['forms', 'dash', 'mkt', 'admin'];

  /* What must move down to make room, per app (each keeps its own header). */
  var SHIFT = {
    forms: 'html.lev-strip body{padding-top:var(--lev)}html.lev-strip .appbar{top:var(--lev)}' +
      'html.lev-strip #alertDock{top:calc(var(--bar) + env(safe-area-inset-top) + var(--lev))}' +
      'html.lev-strip #ovenDock{top:calc(var(--bar) + env(safe-area-inset-top) + var(--alert, 0px) + var(--lev))}',
    dash: 'html.lev-strip body{padding-top:var(--lev)}',
    mkt: 'html.lev-strip body{padding-top:var(--lev)}html.lev-strip .topbar{top:var(--lev)}',
    admin: 'html.lev-strip .shell{padding-top:var(--lev)}'
  };
  /* Kept under each app's own pop-up panels, above its page. */
  var Z = { forms: 49, dash: 39, mkt: 34, admin: 15 };

  var css = '@media (max-width:' + MAXW + 'px){' +
    'html.lev-strip{--lev:calc(' + H + 'px + env(safe-area-inset-top))}' +
    '#levStrip{position:fixed;top:0;left:0;right:0;height:var(--lev);padding-top:env(safe-area-inset-top);box-sizing:border-box;z-index:' + (Z[here] || 30) + ';' +
      'display:flex;align-items:stretch;background:#121110;border-bottom:1px solid #2A2621;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;' +
      '-webkit-user-select:none;user-select:none}' +
    '#levStrip a{flex:1 1 0;min-width:0;display:flex;align-items:center;justify-content:center;gap:6px;color:#B9B4A6;text-decoration:none;font-size:12.5px;font-weight:600;' +
      'letter-spacing:.01em;position:relative;-webkit-tap-highlight-color:transparent;padding:0 4px}' +
    '#levStrip a svg{width:16px;height:16px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}' +
    '#levStrip a span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#levStrip a.on{color:#F2C14E}#levStrip a.on:after{content:"";position:absolute;left:14%;right:14%;bottom:0;height:3px;border-radius:3px 3px 0 0;background:#F2C14E}' +
    '#levStrip a:active{background:rgba(255,255,255,.06)}' +
    /* The same links inside each app's own menu are now redundant on a phone. */
    'html.lev-strip [data-lev-switch],html.lev-strip .lev-applink{display:none!important}' +
    (SHIFT[here] || '') + '}' +
    '@media (max-width:359px){#levStrip a svg{display:none}#levStrip a{font-size:12px}}' +
    '@media (min-width:' + (MAXW + 1) + 'px){#levStrip{display:none}}';
  var style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);

  function get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }
  function creds() {
    var d = get('slabworksKey');
    return { token: get('sw_tok') || get('levanto.admin.token') || '', key: (d && d.key) || '', mkt: get('dm_token') || '' };
  }
  function remember(apps) { try { sessionStorage.setItem('lev.apps', JSON.stringify(apps)); } catch (e) {} }
  function recall() { try { return JSON.parse(sessionStorage.getItem('lev.apps') || 'null'); } catch (e) { return null; } }

  var shown = '';
  function render(apps) {
    var list = ORDER.filter(function (a) { return apps && apps.indexOf(a) !== -1; });
    if (list.indexOf(here) === -1) list = [];                 // not signed in to this one (its sign-in screen is showing)
    var sig = list.join(',');
    if (sig === shown) return;
    shown = sig;
    var old = document.getElementById('levStrip');
    if (old) old.parentNode.removeChild(old);
    if (list.length < 2 || !document.body) { document.documentElement.classList.remove('lev-strip'); shown = list.length < 2 ? sig : ''; return; }
    var bar = document.createElement('nav');
    bar.id = 'levStrip'; bar.setAttribute('aria-label', 'Apps');
    list.forEach(function (a) {
      var x = APPS[a], el = document.createElement('a');
      el.href = x.url; el.className = a === here ? 'on' : '';
      if (a === here) { el.setAttribute('aria-current', 'page'); el.addEventListener('click', function (e) { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }); }); }
      el.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + x.icon + '</svg><span>' + x.label + '</span>';
      bar.appendChild(el);
    });
    document.body.appendChild(bar);
    document.documentElement.classList.add('lev-strip');
  }

  var last = null;
  function check() {
    var c = creds(), sig = c.token + '|' + c.key + '|' + c.mkt;
    /* Signed in to this very screen? (Each keeps its own sign-in.) */
    var mine = here === 'forms' ? get('sw_tok') : here === 'admin' ? get('levanto.admin.token') : here === 'dash' ? (get('slabworksKey') || {}).key : get('dm_token');
    if (!mine) { last = null; render([]); return; }
    if (sig === last) return;
    last = sig;
    var x = new XMLHttpRequest();
    x.open('POST', '/api/apps', true);
    x.setRequestHeader('Content-Type', 'application/json');
    x.onload = function () {
      try { var r = JSON.parse(x.responseText || '{}'), apps = r && r.ok ? r.apps : []; remember(apps); render(apps); } catch (e) { render([]); }
    };
    x.onerror = function () { last = null; };
    x.send(JSON.stringify(c));
  }
  function start() {
    /* Drawn at once from what the last page knew, then confirmed. */
    var mine = here === 'forms' ? get('sw_tok') : here === 'admin' ? get('levanto.admin.token') : here === 'dash' ? (get('slabworksKey') || {}).key : get('dm_token');
    if (mine) render(recall() || []);
    check();
    setInterval(check, 1500);
  }
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
