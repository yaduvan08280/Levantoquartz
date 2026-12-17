/*
 * Stickers & Scanning — the page's core: sign-in, the calls to the server,
 * the home list, and the Print Stickers screens. The scanner, repolish and
 * stock-check screens add themselves in scan.js, repolish.js and stock.js.
 */
(function () {
  'use strict';
  var S = { me: null, view: null, leave: null };
  var views = {};

  /* ------------------------------------------------------- helpers -- */
  function token() { try { return JSON.parse(localStorage.getItem('sw_tok') || 'null') || ''; } catch (e) { return ''; } }

  /** Build an element: h('div.card', {onclick: f}, [children or text]). */
  function h(spec, attrs, kids) {
    var parts = String(spec).split('.'), el = document.createElement(parts[0] || 'div');
    if (parts.length > 1) el.className = parts.slice(1).join(' ');
    if (attrs && (typeof attrs !== 'object' || Array.isArray(attrs) || attrs.nodeType)) { kids = attrs; attrs = null; }
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    });
    add(el, kids);
    return el;
  }
  function add(el, kids) {
    if (kids === null || kids === undefined || kids === false) return el;
    if (!Array.isArray(kids)) kids = [kids];
    kids.forEach(function (k) {
      if (k === null || k === undefined || k === false) return;
      if (Array.isArray(k)) { add(el, k); return; }
      el.appendChild(k.nodeType ? k : document.createTextNode(String(k)));
    });
    return el;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

  var toastT = 0;
  function toast(msg, kind) {
    var t = document.getElementById('toast');
    t.textContent = msg; t.className = 'on ' + (kind || '');
    clearTimeout(toastT);
    toastT = setTimeout(function () { t.className = ''; }, kind === 'bad' ? 6000 : 3200);
  }

  /** A call to the server. Rejects with an Error carrying .status and .data. */
  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || (opts.json ? 'POST' : 'GET'), headers: { Authorization: 'Bearer ' + token() }, signal: opts.signal };
    if (opts.json !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.json); }
    return fetch('/api/slabs' + path, init).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: 'The server gave an unreadable answer (HTTP ' + res.status + ').' }; }).then(function (data) {
        if (res.status === 401) {
          /* The sign-in ran out: dropping it sends the person to sign in and back here. */
          try { localStorage.removeItem('sw_tok'); } catch (e) {}
        }
        if (!res.ok || !data || data.ok === false) {
          var err = new Error((data && data.error) || 'The server answered HTTP ' + res.status + '.');
          err.status = res.status; err.data = data || {};
          throw err;
        }
        return data;
      });
    });
  }

  function when(ms) {
    if (!ms) return '';
    var d = new Date(ms), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function has(key) { return !!S.me && S.me.keys.indexOf(key) !== -1; }
  function tag(slab) { return h('span.tag.' + slab.status, slab.statusText); }
  function cleanSlab(v) { return String(v || '').replace(/\s+/g, '').toUpperCase(); }

  /** A sheet over the page. Returns { el, close }. */
  function modal(title, body, onClose) {
    var sheet = h('div.sheet', [h('h2', title), body]);
    var wrap = h('div.modal', { onclick: function (e) { if (e.target === wrap) close(); } }, sheet);
    function close() { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); if (onClose) onClose(); }
    document.body.appendChild(wrap);
    return { el: sheet, close: close };
  }

  /** Ask before something that matters. Resolves true or false. */
  function confirmBox(title, text, yes, kind) {
    return new Promise(function (resolve) {
      var m = modal(title, [
        h('p', { style: 'margin-bottom:14px' }, text),
        h('div.row.end', [
          h('button.btn', { type: 'button', onclick: function () { m.close(); resolve(false); } }, 'Cancel'),
          h('button.btn.' + (kind || 'primary'), { type: 'button', onclick: function () { m.close(); resolve(true); } }, yes || 'Yes')
        ])
      ]);
    });
  }

  /* ---------------------------------------------------------- labels -- */
  function preview(label) {
    var box = h('div.preview', { html: SlabLabels.labelSvg(label) });
    setTimeout(function () { SlabLabels.fitText(box); }, 0);
    return box;
  }

  /**
   * Print a slab's set of labels. The server is told first (it records the
   * print and says what grade goes on the label); the print dialog follows.
   */
  function printSet(slab, source, extra) {
    var win = SlabLabels.reserveWindow();
    var body = { slab: slab, source: source, copies: 3 };
    Object.keys(extra || {}).forEach(function (k) { body[k] = extra[k]; });
    return api('/print', { json: body }).then(function (r) {
      return SlabLabels.print([r.label], win).then(function () { return r; });
    }).catch(function (e) {
      if (win) { try { win.close(); } catch (x) {} }
      throw e;
    });
  }

  /* ------------------------------------------------------------ home -- */
  var ROUTES = {
    stickers: { hash: '#/stickers', ic: 'PS' },
    scanner: { hash: '#/station', ic: 'SC' },
    reserve: { hash: '#/reserve', ic: 'RV' },
    dispatchScan: { hash: '#/session/dispatch', ic: 'DS' },
    repolishIn: { hash: '#/session/repolish', ic: 'RI' },
    repolishQc: { hash: '#/repolish-qc', ic: 'RQ' },
    stockCheck: { hash: '#/stock', ic: 'ST' }
  };

  views.home = function (root) {
    setTitle('Stickers & Scanning', false);
    if (!S.me.screens.length) {
      add(root, h('div.card', [
        h('h2', 'Nothing here for you yet'),
        h('p.muted', 'None of the sticker, scanning, repolish or stock-check screens has been given to you. An administrator can tick them for you in the admin panel, under Users.'),
        h('p', { style: 'margin-top:12px' }, h('a.btn', { href: '/start?choose' }, 'Back to my apps'))
      ]));
      return;
    }
    add(root, h('div.grid', S.me.screens.map(function (s) {
      var r = ROUTES[s.key] || { hash: '#/', ic: '?' };
      return h('a.tile', { href: r.hash }, [h('span.ic', r.ic), h('span', [h('b', s.title), h('i', s.hint)])]);
    })));
    if (S.me.testCopy) {
      add(root, h('p.note', { style: 'margin-top:14px' },
        'This is a test copy, not the live app. Telegram is switched off here: nothing is sent and the bot is not listened to.'));
    }
  };

  /* -------------------------------------------------- Print Stickers -- */
  views.stickers = function (root) {
    setTitle('Print Stickers', true);
    if (!has('stickers')) { denied(root); return; }
    var picked = null, seq = 0;
    var input = h('input.in.code', { type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false',
      placeholder: 'Type or scan a slab number', 'aria-label': 'Slab number' });
    var results = h('ul.list'), detail = h('div'), recent = h('div');
    add(root, [
      h('div.card', [h('label.f', 'Slab number'), input, results]),
      detail,
      h('div.card', [h('div.row', [h('h2.grow', 'Latest prints'),
        h('a.btn.sm', { href: '#/label-test' }, 'QR / Code 128 test page')]), recent])
    ]);

    function search() {
      var q = cleanSlab(input.value), mine = ++seq;
      api('/search?limit=25&q=' + encodeURIComponent(q)).then(function (r) {
        if (mine !== seq) return;
        clear(results);
        if (!r.slabs.length) { add(results, h('li.muted', q ? 'No slab number contains "' + q + '".' : 'No slabs yet.')); return; }
        r.slabs.forEach(function (s) {
          add(results, h('li.pick', { onclick: function () { choose(s); } }, [
            h('span.num', s.slab), h('span.g', s.grade || '–'), tag(s),
            h('span.sub.grow', [s.design, s.size].filter(Boolean).join(' · '))
          ]));
        });
        if (r.more) add(results, h('li.muted.small', 'Type more of the number to narrow the list.'));
      }).catch(function (e) { if (mine === seq) { clear(results); add(results, h('li.muted', e.message)); } });
    }

    function choose(s) {
      picked = s;
      input.value = s.slab;
      clear(results);
      draw();
      detail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function draw() {
      clear(detail);
      if (!picked) return;
      var s = picked, notes = [];
      if (s.status === 'dispatched') {
        notes.push(h('div.note.bad', [h('b', 'Already dispatched'), ' — ' + (s.dispatched.ref ? 'in ' + s.dispatched.ref : 'no container recorded') +
          (s.dispatched.at ? ' on ' + when(s.dispatched.at) : '') + '. Print only if you are sure this slab is still here.']));
      }
      if (s.status === 'ungraded') notes.push(h('div.note.warn', 'Not graded yet: the label will carry the slab number and no grade.'));
      if (s.reservedFor) notes.push(h('div.note', 'Reserved for ' + s.reservedFor + '.'));
      if (s.status === 'repolish') notes.push(h('div.note.warn', 'This slab is in repolish. It gets new labels after Repolish QC; a label printed now may carry a grade that is about to change.'));
      var btn = h('button.btn.primary.big', { type: 'button', onclick: go }, 'Print 3 labels');
      add(detail, h('div.card', [
        h('div.slabhead', [h('span.num', s.slab), s.grade ? h('span.grade', s.grade) : null, tag(s)]),
        h('p.muted.small', { style: 'margin-bottom:10px' }, [[s.design, s.size, s.thickness ? s.thickness + ' mm' : ''].filter(Boolean).join(' · '),
          s.rounds ? ' · graded again after repolish (' + s.rounds + ')' : '']),
        notes,
        preview({ slab: s.slab, grade: s.grade }),
        h('div', { style: 'margin-top:12px' }, btn)
      ]));

      function go() {
        var ask = s.status === 'dispatched'
          ? confirmBox('Already dispatched', s.slab + ' is recorded as dispatched' + (s.dispatched.ref ? ' in ' + s.dispatched.ref : '') + '. Print its labels anyway?', 'Print anyway', 'bad')
          : Promise.resolve(true);
        ask.then(function (yes) {
          if (!yes) return;
          btn.disabled = true; btn.textContent = 'Sending to the printer…';
          return printSet(s.slab, 'form', s.status === 'dispatched' ? { evenIfDispatched: true } : null).then(function () {
            toast('3 labels for ' + s.slab + ' sent to the print window.', 'good');
            loadRecent();
          });
        }).catch(function (e) { toast(e.message, 'bad'); }).then(function () { btn.disabled = false; btn.textContent = 'Print 3 labels'; });
      }
    }

    function loadRecent() {
      api('/prints').then(function (r) {
        clear(recent);
        if (!r.prints.length) { add(recent, h('p.muted', 'Nothing printed yet.')); return; }
        add(recent, h('div.scrollx', h('table.t', [
          h('thead', h('tr', [h('th', 'When'), h('th', 'Slab'), h('th', 'Grade'), h('th.n', 'Labels'), h('th', 'By'), h('th', 'From')])),
          h('tbody', r.prints.map(function (p) {
            return h('tr', [h('td', when(p.at)), h('td', h('b', p.slab)), h('td', p.grade || '–'), h('td.n', String(p.copies)), h('td', p.user),
              h('td', p.from + (p.note ? ' (' + p.note + ')' : ''))]);
          }))
        ])));
      }).catch(function (e) { clear(recent); add(recent, h('p.muted', e.message)); });
    }

    var typeT = 0;
    input.addEventListener('input', function () { picked = null; clear(detail); clearTimeout(typeT); typeT = setTimeout(search, 180); });
    /* A scanner types the number and presses Enter: go straight to that slab. */
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var q = cleanSlab(input.value);
      if (!q) return;
      api('/slab?s=' + encodeURIComponent(q)).then(function (r) {
        if (r.slab.status === 'unknown') { toast(q + ' is not a slab number in the system.', 'bad'); return; }
        choose(r.slab);
      }).catch(function (e2) { toast(e2.message, 'bad'); });
    });
    search(); loadRecent();
    /* During a stock check of one set: numbers for slabs found without a label (stock.js). */
    if (window.SlabApp.stickersExtra) window.SlabApp.stickersExtra(root, loadRecent);
    if (!SlabLabels.isPhone()) input.focus();
  };

  /* ------------------------------------------- QR / Code 128 test page -- */
  views['label-test'] = function (root) {
    setTitle('Label test: QR and Code 128', true, '#/stickers');
    if (!has('stickers')) { denied(root); return; }
    var slab = h('input.in.code', { type: 'text', value: 'A26L16001', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    var grade = h('select.in', S.me.grades.qc.map(function (g) { return h('option', { value: g }, g); }));
    var out = h('div.two'), note = h('p.muted.small');
    add(root, [
      h('div.card', [
        h('p.muted', { style: 'margin-bottom:12px' }, 'Prints the same slab number two ways so the two can be stuck on a slab edge and tried with the scanner and a phone. Nothing is recorded: these are test labels.'),
        h('div.two', [h('div.field', [h('label.f', 'Slab number to print'), slab]), h('div.field', [h('label.f', 'Grade to print'), grade])]),
        out, note,
        h('div.row', { style: 'margin-top:12px' }, [
          h('button.btn.primary', { type: 'button', onclick: function () { go(1); } }, 'Print one of each'),
          h('button.btn', { type: 'button', onclick: function () { go(3); } }, 'Print 3 of each')
        ])
      ]),
      h('div.card', [h('h2', 'Getting the print right'), h('ul.muted.small', { style: 'margin:0;padding-left:18px;line-height:1.6' }, [
        h('li', 'In the print window choose the Citizen printer, paper size 75 x 15 mm, margins None, scale 100%. Headers and footers off.'),
        h('li', 'One label is one page. If a label comes out blank or split in two, the paper size in the printer\'s own settings (Printing preferences) does not match 75 x 15 mm.'),
        h('li', 'The QR code is 11 mm. Each of its squares is 3 printer dots (0.375 mm) at 203 dpi.'),
        h('li', 'The Code 128 bars are 2 dots (0.25 mm) at their narrowest and 38 mm long, which leaves less room for the number and grade.')
      ])])
    ]);
    function labels() {
      var s = cleanSlab(slab.value) || 'A26L16001';
      return [{ slab: s, grade: grade.value, kind: 'qr' }, { slab: s, grade: grade.value, kind: 'code128' }];
    }
    function draw() {
      clear(out); note.textContent = '';
      try {
        var l = labels();
        add(out, [h('div', [h('label.f', 'QR layout (the label in use)'), preview(l[0])]), h('div', [h('label.f', 'Code 128 layout (for comparison)'), preview(l[1])])]);
      } catch (e) { note.textContent = e.message; }
    }
    function go(n) {
      var l;
      try { l = labels(); } catch (e) { toast(e.message, 'bad'); return; }
      var win = SlabLabels.reserveWindow();
      l.forEach(function (x) { x.copies = n; });
      SlabLabels.print(l, win).then(function () { toast('Test labels sent to the print window.', 'good'); })
        .catch(function (e) { if (win) { try { win.close(); } catch (x) {} } toast(e.message, 'bad'); });
    }
    slab.addEventListener('input', draw); grade.addEventListener('change', draw);
    draw();
  };

  /* ------------------------------------------------------- the frame -- */
  function denied(root) {
    add(root, h('div.card', [h('h2', 'Not given to you'), h('p.muted', 'An administrator can tick this screen for you in the admin panel, under Users.'),
      h('p', { style: 'margin-top:12px' }, h('a.btn', { href: '#/' }, 'Back'))]));
  }

  function setTitle(text, back, backTo) {
    document.getElementById('title').textContent = text;
    var b = document.getElementById('backBtn');
    b.hidden = !back; b.setAttribute('href', backTo || '#/');
    document.title = text + ' — Levanto';
  }

  function route() {
    var parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    var name = parts[0] || 'home';
    if (S.leave) { try { S.leave(); } catch (e) {} S.leave = null; }
    document.body.className = '';
    var root = clear(document.getElementById('view'));
    var v = views[name] || views.home;
    try { v(root, parts.slice(1)); }
    catch (e) { add(root, h('div.note.bad', 'This screen could not be drawn: ' + e.message)); }
    window.scrollTo(0, 0);
  }

  function account() {
    var m = modal(S.me.user.display, [
      h('p.muted', { style: 'margin-bottom:14px' }, '@' + S.me.user.username + ' · ' + S.me.user.role),
      h('div.row', [
        h('a.btn', { href: '/start?choose' }, 'My apps'),
        h('button.btn.bad', { type: 'button', 'data-act': 'logout', onclick: function () {
          var t = token();
          var done = function () { try { localStorage.removeItem('sw_tok'); } catch (e) {} };
          fetch('/api/run/api_logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([t]), keepalive: true })
            .then(done, done);
        } }, 'Sign out'),
        h('button.btn', { type: 'button', onclick: function () { m.close(); } }, 'Close')
      ])
    ]);
  }

  function start() {
    try { localStorage.setItem('lev.last', 'slabs'); } catch (e) {}
    api('/me').then(function (me) {
      S.me = me;
      document.getElementById('testBadge').hidden = !me.testCopy;
      var w = document.getElementById('whoBtn');
      w.textContent = (me.user.display || me.user.username).split(' ')[0];
      w.onclick = account;
      window.addEventListener('hashchange', route);
      route();
    }).catch(function (e) {
      if (e.status === 401) return;                 // on the way to the sign-in page
      add(clear(document.getElementById('view')), h('div.note.bad', e.message));
    });
  }

  window.SlabApp = {
    S: S, views: views, h: h, add: add, clear: clear, api: api, toast: toast, when: when, has: has, tag: tag, token: token,
    cleanSlab: cleanSlab, modal: modal, confirmBox: confirmBox, preview: preview, printSet: printSet, setTitle: setTitle, denied: denied,
    route: route, start: start, onLeave: function (f) { S.leave = f; }
  };
})();
