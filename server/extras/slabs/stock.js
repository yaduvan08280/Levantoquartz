/*
 * The monthly stock check.
 *
 *   #/stock              start a check (one set, or everything), open checks,
 *                        and the finished ones
 *   #/stock/<id>         a running check: totals, the table per design / size /
 *                        thickness / grade, extras, repolish, Done
 *   #/stock/done/<id>    a finished check as it was saved
 *
 * The counting is done on the server from the tabs as they are at that
 * moment, so a slab dispatched during the check stops being expected.
 */
(function () {
  'use strict';
  var A = window.SlabApp, h = A.h, add = A.add, clear = A.clear, api = A.api, toast = A.toast;

  /** "CALACATTA LAZA GOLD" for LQ-265; '' when the code has no agreed name. */
  function designName(code) { return (A.S.me && A.S.me.designNames && A.S.me.designNames[code]) || ''; }
  function setLine(x) { return [(x.design || '(no design)') + (designName(x.design) ? ' ' + designName(x.design) : ''), x.size, x.thickness ? x.thickness + ' mm' : '', 'grade ' + (x.grade || '–')].filter(Boolean).join(' · '); }
  function diffCell(d) { return h('td.n.' + (d < 0 ? 'neg' : d > 0 ? 'pos' : 'zero'), d > 0 ? '+' + d : String(d)); }
  function dayWords(day) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || ''); return m ? m[3] + '/' + m[2] + '/' + m[1] : ''; }
  function stat(cls, n, label) { return h('div.stat' + (cls ? '.' + cls : ''), [h('b', String(n)), h('span', label)]); }

  function groupTable(groups, onTap) {
    if (!groups.length) return h('div.empty', 'No stock recorded.');
    var sum = groups.reduce(function (a, g) { a.s += g.shouldBe; a.c += g.scanned; return a; }, { s: 0, c: 0 });
    return h('div.scrollx', h('table.t', [
      h('thead', h('tr', [h('th', 'Design'), h('th', 'Design name'), h('th', 'Size'), h('th.n', 'Thick.'), h('th', 'Grade'), h('th.n', 'Should be'), h('th.n', 'Scanned'), h('th.n', 'Difference')])),
      h('tbody', groups.map(function (g) {
        return h('tr' + (onTap ? '.tap' : ''), { onclick: onTap ? function () { onTap(g); } : null }, [
          h('td', h('b', g.design || '(none)')), h('td', designName(g.design) || '—'), h('td', g.size), h('td.n', g.thickness), h('td', h('b', g.grade)),
          h('td.n', String(g.shouldBe)), h('td.n', String(g.scanned)), diffCell(g.diff)
        ]);
      })),
      h('tfoot', h('tr', [h('td', { colspan: '5' }, h('b', 'Total')), h('td.n', h('b', String(sum.s))), h('td.n', h('b', String(sum.c))), diffCell(sum.c - sum.s)]))
    ]));
  }

  function slabList(rows, total, opts) {
    opts = opts || {};
    if (!rows.length) return h('p.muted', opts.none || 'None.');
    return [h('ul.list', rows.map(function (r) {
      return h('li', [
        opts.mark ? h('span.mark.' + (r.scanned ? 'yes' : 'no'), r.scanned ? '✓' : '—') : null,
        h('span.num', r.slab), h('span.g', r.grade || '–'),
        h('span.sub.grow', [r.why, opts.set ? '' : r.design, r.station ? r.station : '', r.at ? A.when(r.at) : ''].filter(Boolean).join(' · ')),
        opts.action && !r.scanned ? opts.action(r) : null
      ]);
    })), total > rows.length ? h('p.muted.small', 'Showing ' + rows.length + ' of ' + total + '.') : null];
  }

  A.views.stock = function (root, parts) {
    if (!A.has('stockCheck')) { A.setTitle('Stock check', true); A.denied(root); return; }
    if (parts[0] === 'done' && parts[1]) saved(root, parts[1]);
    else if (parts[0]) running(root, parts[0]);
    else home(root);
  };

  /* ---------------------------------------------------- start / list -- */
  function home(root) {
    A.setTitle('Stock check', true);
    var open = h('div'), picker = h('div'), picked = [], mode = 'set', sets = [], sel = { design: '', size: '', thickness: '', grade: '' };
    var seg = h('div.seg'), setBox = h('div'), history = h('div'), go = h('button.btn.primary.big', { type: 'button', onclick: start }, 'Activate');
    var fromBox = h('div.card');
    add(root, [open, fromBox, h('div.card', [
      h('h2', 'Start a stock check'),
      h('div.field', seg), setBox,
      h('div.field', [h('label.f', 'Scanners (one or more)'), picker]),
      go
    ]), h('div.card', [h('h2', 'Finished checks'), history])]);

    function drawSeg() {
      clear(seg);
      [['set', 'By set'], ['open', 'Open']].forEach(function (o) {
        add(seg, h('button' + (mode === o[0] ? '.on' : ''), { type: 'button', onclick: function () { mode = o[0]; drawSeg(); drawSet(); } }, o[1]));
      });
    }
    function uniq(list) { var seen = {}, out = []; list.forEach(function (v) { if (!seen[v]) { seen[v] = 1; out.push(v); } }); return out; }
    function drawSet() {
      clear(setBox);
      if (mode === 'open') {
        var n = sets.reduce(function (a, s) { return a + s.count; }, 0);
        add(setBox, h('p.note', 'Scan anything. Every slab in stock is expected: ' + n + ' slabs in ' + sets.length + ' sets right now.'));
        return;
      }
      if (!sets.length) { add(setBox, h('p.note.warn', 'No stock is recorded yet.')); return; }
      /* Each choice narrows the next; a choice with only one possibility is made for you. */
      var steps = [['design', 'Design'], ['size', 'Size'], ['thickness', 'Thickness'], ['grade', 'Grade']];
      var pool = sets.slice(), row = h('div.two');
      steps.forEach(function (st) {
        var options = uniq(pool.map(function (s) { return s[st[0]]; }));
        if (options.indexOf(sel[st[0]]) === -1) sel[st[0]] = options.length === 1 ? options[0] : '';
        var el = h('select.in', { onchange: function () { sel[st[0]] = el.value; drawSet(); } },
          [h('option', { value: '' }, 'Choose…')].concat(options.map(function (o) {
            return h('option', { value: o, selected: o === sel[st[0]] }, (o || '(none)') + (st[0] === 'design' && designName(o) ? ' — ' + designName(o) : ''));
          })));
        el.value = sel[st[0]];
        add(row, h('div.field', [h('label.f', st[1]), el]));
        if (sel[st[0]] !== '' || options.length === 1) pool = pool.filter(function (s) { return s[st[0]] === sel[st[0]]; });
      });
      add(setBox, row);
      var exact = chosen();
      if (exact) add(setBox, h('p.note.good', exact.count + ' slab' + (exact.count === 1 ? '' : 's') + ' should be there: ' + setLine(exact) + '.'));
    }
    function chosen() {
      return sets.filter(function (s) { return s.design === sel.design && s.size === sel.size && s.thickness === sel.thickness && s.grade === sel.grade; })[0] || null;
    }
    function start() {
      var body = { kind: 'stock', stations: picked.slice(), stock: { mode: mode } };
      if (mode === 'set') {
        var c = chosen();
        if (!c) { toast('Choose the design, size, thickness and grade.', 'bad'); return; }
        body.stock.set = { design: c.design, size: c.size, thickness: c.thickness, grade: c.grade };
      }
      go.disabled = true;
      api('/sessions', { json: body }).then(function (r) { location.hash = '#/stock/' + r.session.id; })
        .catch(function (e) { toast(e.message, 'bad'); go.disabled = false; });
    }
    /* The stock start date: what counts as stock at all. */
    function drawFrom(c) {
      clear(fromBox);
      var input = h('input.in', { type: 'date', value: c.fromDay || '', max: new Date().toISOString().slice(0, 10) });
      var n = function (v) { return Number(v).toLocaleString('en-IN'); };
      function save(day) {
        api('/stock/settings', { json: { day: day } }).then(function (r) { toast(day ? 'Stock is now counted from ' + dayWords(day) + '.' : 'Start date removed.', 'good'); drawFrom(r); loadSets(); })
          .catch(function (e) { toast(e.message, 'bad'); });
      }
      add(fromBox, [
        h('h2', 'Stock counted from'),
        h('p.muted.small', { style: 'margin-bottom:10px' }, 'A slab is expected in a stock check when it is graded, not dispatched, and its latest grading is on or after this date. Older slabs are never shown as missing; one that is scanned is listed as "older stock found".'),
        c.from ? h('p.note.good', 'Counting from ' + dayWords(c.fromDay) + ': ' + n(c.expected) + ' slabs expected, ' + n(c.older) + ' older slabs left out.')
          : h('p.note.warn', 'No start date: every slab ever graded and not dispatched is expected (' + n(c.expected) + ').'),
        h('div.row', [h('div.grow', input),
          h('button.btn.primary', { type: 'button', onclick: function () { if (!input.value) { toast('Choose a date.', 'bad'); return; } save(input.value); } }, 'Set date'),
          c.from ? h('button.btn', { type: 'button', onclick: function () { save(''); } }, 'Remove') : null]),
        h('p.muted.small', { style: 'margin-top:8px' }, 'A check already running keeps the date it started with.')
      ]);
    }
    function loadSets() {
      return api('/stock/sets').then(function (r) { sets = r.sets; drawSet(); drawFrom(r); }).catch(function (e) { clear(setBox); add(setBox, h('p.note.bad', e.message)); });
    }
    drawSeg();
    loadSets();
    api('/stock/history').then(function (r) {
      clear(history);
      if (!r.checks.length) { add(history, h('p.muted', 'No check has been finished yet.')); return; }
      add(history, h('div.scrollx', h('table.t', [
        h('thead', h('tr', [h('th', 'Finished'), h('th', 'Check'), h('th', 'What'), h('th.n', 'Should be'), h('th.n', 'Matched'), h('th.n', 'Missing'), h('th.n', 'Extra'), h('th.n', 'Repolish')])),
        h('tbody', r.checks.map(function (c) {
          return h('tr.tap', { onclick: function () { location.hash = '#/stock/done/' + c.id; } }, [
            h('td', A.when(c.finishedAt)), h('td', h('b', c.id)), h('td', c.mode === 'Open' ? 'Open — everything' : c.set),
            h('td.n', String(c.shouldBe)), h('td.n', String(c.matched)), h('td.n.' + (c.missing ? 'neg' : 'zero'), String(c.missing)),
            h('td.n.' + (c.extra ? 'pos' : 'zero'), String(c.extra)), h('td.n', String(c.repolish))
          ]);
        }))
      ])));
    }).catch(function (e) { clear(history); add(history, h('p.muted', e.message)); });

    var w = A.watch('/sessions?kind=stock', function (d) {
      clear(open);
      if (d.sessions.length) {
        add(open, h('div.card', [h('h2', 'Checks in progress'), h('ul.list', d.sessions.map(function (s) {
          return h('li.pick', { onclick: function () { location.hash = '#/stock/' + s.id; } }, [
            h('span.grow', [h('b', s.stock && s.stock.mode === 'set' ? setLine(s.stock.set) : 'Open — everything in stock'),
              h('div.sub', (s.stations.join(', ') || 'no scanner') + ' · started by ' + s.startedBy + ' at ' + A.when(s.startedAt))]),
            h('span.g', String(s.count)), h('span.muted', '›')
          ]);
        }))]));
      }
      var names = d.stations.map(function (x) { return x.name; });
      for (var i = picked.length - 1; i >= 0; i--) if (names.indexOf(picked[i]) === -1) picked.splice(i, 1);
      clear(picker); add(picker, A.stationPicker(d.stations, picked, true));
    }, function (e, soft) { if (!soft) { clear(open); add(open, h('div.note.bad', e.message)); } });
    A.onLeave(w.stop);
  }

  /* ------------------------------------------------- a running check -- */
  function assignAndPrint(id, slab, after) {
    A.confirmBox('Give this slab the number ' + slab + '?', 'Use this only for a slab that is in front of you with no label. ' + slab + ' is then counted as found and its 3 labels are printed.', 'Assign and print').then(function (yes) {
      if (!yes) return;
      var win = SlabLabels.reserveWindow();
      api('/sessions/' + id + '/assign', { json: { slab: slab } }).then(function (r) {
        return SlabLabels.print([r.label], win);
      }).then(function () { toast('Labels for ' + slab + ' sent to the print window.', 'good'); if (after) after(); })
        .catch(function (e) { if (win) { try { win.close(); } catch (x) {} } toast(e.message, 'bad'); if (after) after(); });
    });
  }

  function running(root, id) {
    A.setTitle('Stock check', true, '#/stock');
    var head = h('div.card'), warn = h('div'), tiles = h('div.tiles'), table = h('div.card'), should = h('div'), extra = h('div'), repolish = h('div'),
      last = h('div.card'), stationsBox = h('div.card'), foot = h('div.sticky-foot');
    add(root, [head, warn, tiles, table, should, extra, repolish, last, stationsBox, foot]);
    var closed = false, session = null, stations = [], editing = null;

    function groupSheet(g) {
      var body = h('div', h('p.muted', 'Loading…'));
      var m = A.modal(setLine(g), [body, h('div.row.end', { style: 'margin-top:12px' }, h('button.btn', { type: 'button', onclick: function () { m.close(); } }, 'Close'))]);
      api('/sessions/' + id + '/group?design=' + encodeURIComponent(g.design) + '&size=' + encodeURIComponent(g.size) + '&thickness=' + encodeURIComponent(g.thickness) + '&grade=' + encodeURIComponent(g.grade)).then(function (r) {
        clear(body);
        add(body, [h('label.f', 'Not scanned yet (' + r.missing.total + ')'), slabList(r.missing.rows, r.missing.total, { set: true, none: 'All scanned.' }),
          h('label.f', { style: 'margin-top:12px' }, 'Scanned (' + r.matched.total + ')'), slabList(r.matched.rows, r.matched.total, { set: true, none: 'None yet.' })]);
      }).catch(function (e) { clear(body); add(body, h('p.note.bad', e.message)); });
    }

    function draw(d) {
      if (closed) return;
      var s = session = d.session, r = s.report, t = r.totals;
      stations = d.stations || stations;
      clear(head);
      add(head, h('div.sess-head', [
        h('div', [h('div.ref', { style: 'font-family:inherit;font-size:18px' }, r.mode === 'set' ? s.setWords : 'Open check — everything in stock'),
          h('div.muted.small', s.id + ' · ' + (s.stations.join(', ') || 'no scanner') + ' · started by ' + s.startedBy + ' at ' + A.when(s.startedAt) +
            (r.fromDay ? ' · stock counted from ' + dayWords(r.fromDay) : ''))]),
        h('div.n', [String(s.count), h('small', 'SCANS')])
      ]));
      var off = s.stations.filter(function (n) { return !stations.some(function (x) { return x.name === n; }); });
      clear(warn);
      if (off.length) add(warn, h('div.note.warn', off.join(', ') + (off.length === 1 ? ' is' : ' are') + ' not connected right now. The check stays open.'));
      clear(tiles);
      add(tiles, [stat('', t.shouldBe, 'SHOULD BE'), stat('ok', t.matched, 'SCANNED'), stat(t.missing ? 'miss' : 'ok', t.missing, 'MISSING'),
        stat(t.extra ? 'extra' : '', t.extra, 'EXTRA'), stat('', t.repolish, 'IN REPOLISH')]);
      clear(table);
      add(table, [h('h2', r.mode === 'set' ? 'This set' : 'By design, size, thickness and grade'),
        r.mode === 'open' ? h('p.muted.small', { style: 'margin-bottom:6px' }, 'Tap a line to see its slabs.') : null,
        groupTable(r.groups, r.mode === 'open' ? groupSheet : null)]);
      clear(should);
      if (r.should) {
        add(should, h('div.card', [h('h2', 'Should be here (' + r.should.total + ')'),
          t.missing && A.has('stickers') ? h('p.muted.small', { style: 'margin-bottom:6px' }, 'A slab in front of you with no label? When the rest of the set is scanned, give it one of the numbers still marked —.') : null,
          t.missing && !A.has('stickers') ? h('p.muted.small', { style: 'margin-bottom:6px' }, 'For a slab with no label, a QC user with Print Stickers can assign one of the unscanned numbers from their Print Stickers screen.') : null,
          slabList(r.should.rows, r.should.total, { mark: true, set: true, action: A.has('stickers') ? function (row) {
            return h('button.btn.sm', { type: 'button', onclick: function () { assignAndPrint(id, row.slab); } }, 'No label: assign');
          } : null })]));
      }
      clear(extra);
      if (r.extra.total) add(extra, h('div.card', [h('h2', 'Extra — scanned but not expected (' + r.extra.total + ')'), slabList(r.extra.rows, r.extra.total)]));
      if (r.older && r.older.total) add(extra, h('div.card', [h('h2', 'Older stock found — graded before ' + dayWords(r.fromDay) + ' (' + r.older.total + ')'),
        h('p.muted.small', { style: 'margin-bottom:6px' }, 'Really here, but from before the stock start date, so not part of "should be".'), slabList(r.older.rows, r.older.total)]));
      clear(repolish);
      if (r.repolish.total || r.left.total) {
        add(repolish, h('div.card', [h('h2', 'In repolish — not counted as missing (' + r.repolish.total + ')'), slabList(r.repolish.rows, r.repolish.total, { mark: true }),
          r.left.total ? [h('h2', { style: 'margin-top:14px' }, 'Dispatched during this check (' + r.left.total + ')'), slabList(r.left.rows, r.left.total)] : null]));
      }
      clear(last);
      add(last, [h('h2', 'Last scans'), r.last.length ? h('ul.list', r.last.map(function (x) {
        return h('li', [h('span.num', x.slab), h('span.g', x.grade || '–'), h('span.sub.grow', [x.design, x.station || (x.via === 'assigned' ? 'assigned' : ''), A.when(x.at)].filter(Boolean).join(' · ')),
          h('button.xbtn', { type: 'button', 'aria-label': 'Remove ' + x.slab, onclick: function () {
            A.confirmBox('Remove the scan of ' + x.slab + '?', 'It is taken out of this check and can be scanned again.', 'Remove', 'bad').then(function (yes) {
              if (yes) api('/sessions/' + id + '/remove', { json: { slab: x.slab } }).then(function (r2) { draw({ session: r2.session }); }).catch(function (e) { toast(e.message, 'bad'); });
            });
          } }, '×')]);
      })) : h('p.muted', 'Nothing scanned yet.')]);

      if (!editing) {
        clear(stationsBox);
        add(stationsBox, [h('div.row', [h('h2.grow', 'Scanners: ' + (s.stations.join(', ') || 'none')),
          h('button.btn.sm', { type: 'button', onclick: function () { editing = s.stations.slice(); drawStations(); } }, 'Change')])]);
      }
      clear(foot);
      add(foot, [
        h('button.btn.bad', { type: 'button', onclick: cancel }, 'Cancel check'),
        h('button.btn.good', { type: 'button', disabled: !s.count, onclick: done }, 'Done — save results')
      ]);
    }
    function drawStations() {
      clear(stationsBox);
      add(stationsBox, [h('h2', 'Scanners for this check'), A.stationPicker(stations, editing, true, id),
        h('div.row.end', { style: 'margin-top:12px' }, [
          h('button.btn', { type: 'button', onclick: function () { editing = null; if (session) draw({ session: session }); } }, 'Cancel'),
          h('button.btn.primary', { type: 'button', onclick: function () {
            api('/sessions/' + id + '/stations', { json: { stations: editing } }).then(function (r) { editing = null; draw({ session: r.session }); })
              .catch(function (e) { toast(e.message, 'bad'); });
          } }, 'Save')
        ])]);
    }
    function finished(card) { closed = true; w.stop(); clear(root); add(root, card); }
    function cancel() {
      A.confirmBox('Cancel this check?', 'Everything scanned in it is discarded and nothing is kept.', 'Cancel check', 'bad').then(function (yes) {
        if (!yes) return;
        api('/sessions/' + id + '/cancel', { json: {} }).then(function () {
          finished(h('div.card', [h('h2', 'Check cancelled'), h('p.muted', 'Nothing was saved.'), h('p', { style: 'margin-top:12px' }, h('a.btn.primary', { href: '#/stock' }, 'Back'))]));
        }).catch(function (e) { toast(e.message, 'bad'); });
      });
    }
    function done() {
      var t = session.report.totals;
      A.confirmBox('Finish this check?', t.matched + ' matched, ' + t.missing + ' missing, ' + t.extra + ' extra, ' + t.repolish + ' in repolish. The results are saved with today\'s date and the scanners go back to waiting.', 'Save results', 'good').then(function (yes) {
        if (!yes) return;
        api('/sessions/' + id + '/done', { json: {} }).then(function (r) { closed = true; w.stop(); location.hash = '#/stock/done/' + r.check; })
          .catch(function (e) { toast(e.message, 'bad'); });
      });
    }
    var w = A.watch('/sessions/' + id, draw, function (e, soft) {
      if (soft) { toast('No connection to the server. Trying again…', 'bad'); return; }
      finished(h('div.card', [h('h2', 'This check is closed'), h('p.muted', e.message), h('p', { style: 'margin-top:12px' }, h('a.btn.primary', { href: '#/stock' }, 'Back'))]));
    });
    A.onLeave(function () { closed = true; w.stop(); });
  }

  /* ------------------------------------------------- a finished check -- */
  function saved(root, id) {
    A.setTitle('Stock check ' + id, true, '#/stock');
    add(root, h('p.muted.pad', 'Loading…'));
    Promise.all([api('/stock/history/' + encodeURIComponent(id)), api('/stock/history')]).then(function (res) {
      var r = res[0], meta = res[1].checks.filter(function (c) { return c.id === id; })[0] || {};
      clear(root);
      add(root, [
        h('div.card', [h('div.sess-head', [h('div', [h('div.ref', { style: 'font-family:inherit;font-size:18px' }, meta.mode === 'Open' ? 'Open check — everything in stock' : (meta.set || id)),
          h('div.muted.small', id + ' · finished ' + A.when(meta.finishedAt) + ' by ' + (meta.finishedBy || '') + ' · started ' + A.when(meta.startedAt) + ' by ' + (meta.startedBy || '') + (meta.scanners ? ' · ' + meta.scanners : '') + (meta.fromDay ? ' · stock counted from ' + dayWords(meta.fromDay) : ''))])])]),
        h('div.tiles', [stat('', meta.shouldBe || 0, 'SHOULD BE'), stat('ok', meta.matched || 0, 'MATCHED'), stat(r.missing.total ? 'miss' : 'ok', r.missing.total, 'MISSING'),
          stat(r.extra.total ? 'extra' : '', r.extra.total, 'EXTRA'), stat('', r.repolish.total, 'IN REPOLISH')]),
        h('div.card', [h('h2', 'By design, size, thickness and grade'), groupTable(r.groups)]),
        h('div.card', [h('h2', 'Missing (' + r.missing.total + ')'), slabList(r.missing.rows, r.missing.total, { none: 'Nothing was missing.' })]),
        h('div.card', [h('h2', 'Extra (' + r.extra.total + ')'), slabList(r.extra.rows, r.extra.total, { none: 'No extras.' })]),
        h('div.card', [h('h2', 'In repolish (' + r.repolish.total + ')'), slabList(r.repolish.rows, r.repolish.total, { none: 'None.' }),
          r.left.total ? [h('h2', { style: 'margin-top:14px' }, 'Dispatched during the check (' + r.left.total + ')'), slabList(r.left.rows, r.left.total)] : null]),
        r.older && r.older.total ? h('div.card', [h('h2', 'Older stock found (' + r.older.total + ')'), slabList(r.older.rows, r.older.total)]) : null,
        h('div.card', [h('h2', 'Matched (' + r.matched.total + ')'), slabList(r.matched.rows, r.matched.total, { none: 'None.' })]),
        h('p.muted.small', 'The full results are in the tabs "Stock Checks" and "Stock Check Results".')
      ]);
    }).catch(function (e) { clear(root); add(root, h('div.note.bad', e.message)); });
  }

  /* ------------- Print Stickers: slabs found without a label in a check -- */
  A.stickersExtra = function (root, after) {
    var box = h('div');
    root.insertBefore(box, root.firstChild);
    function load() {
      api('/stock/unlabelled').then(function (r) {
        clear(box);
        r.checks.forEach(function (c) {
          if (!c.left.total) return;
          add(box, h('div.card', [
            h('h2', 'Stock check in progress: ' + c.setWords),
            h('p.muted.small', { style: 'margin-bottom:6px' }, c.scanned + ' of ' + c.shouldBe + ' scanned. For a slab of this set with no label, assign one of the numbers nobody has scanned:'),
            slabList(c.left.rows, c.left.total, { set: true, action: function (row) {
              return h('button.btn.sm', { type: 'button', onclick: function () { assignAndPrint(c.id, row.slab, function () { load(); if (after) after(); }); } }, 'Assign and print');
            } })
          ]));
        });
      }).catch(function () {});
    }
    load();
  };
})();
