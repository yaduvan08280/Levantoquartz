/*
 * Reservations (#/reserve): the office decides what a container or a domestic
 * order takes — exact slab numbers, quantities of a type, or both — before
 * loading starts. Dispatch scanning then accepts nothing else for that load.
 */
(function () {
  'use strict';
  var A = window.SlabApp, h = A.h, add = A.add, clear = A.clear, api = A.api, toast = A.toast;

  A.views.reserve = function (root) {
    A.setTitle('Reservations', true);
    if (!A.has('reserve')) { A.denied(root); return; }
    var listBox = h('div'), sets = [], refType = 'container', slabs = [], lines = [];
    var seg = h('div.seg'), refLabel = h('label.f'), ref = h('input.in.code', { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    var find = h('input.in.code', { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'Type or scan a slab number' });
    var found = h('ul.list'), chosen = h('div'), lineBox = h('div'), lineList = h('div'), save = h('button.btn.primary.big', { type: 'button', onclick: submit }, 'Save reservation');
    var sel = { design: '', size: '', thickness: '', grade: '' }, qty = h('input.in', { type: 'number', min: '1', max: '999', inputmode: 'numeric', placeholder: 'How many', style: 'max-width:140px' });
    add(root, [
      h('div.card', [h('h2', 'Open reservations'), listBox]),
      h('div.card', [
        h('h2', 'New reservation'),
        h('div.field', seg), h('div.field', [refLabel, ref]),
        h('div.field', [h('label.f', 'Exact slab numbers (optional)'), find, found, chosen]),
        h('div.field', [h('label.f', 'Quantities by type (optional)'), lineBox, lineList]),
        h('p.muted.small', { style: 'margin-bottom:10px' }, 'Once loading starts for this container or order, only these can be scanned in. The supervisor cannot add anything else or change a grade.'),
        save
      ])
    ]);

    function drawSeg() {
      clear(seg);
      [['container', 'Container'], ['domestic', 'Domestic']].forEach(function (o) {
        add(seg, h('button' + (refType === o[0] ? '.on' : ''), { type: 'button', onclick: function () { refType = o[0]; drawSeg(); } }, o[1]));
      });
      refLabel.textContent = refType === 'container' ? 'Container number' : 'Order ID';
      ref.classList.toggle('code', refType === 'container');
    }

    /* ---- exact slabs ---- */
    var seq = 0, t = 0;
    function search() {
      var q = A.cleanSlab(find.value), mine = ++seq;
      if (!q) { clear(found); return; }
      api('/search?only=stock&limit=12&q=' + encodeURIComponent(q)).then(function (r) {
        if (mine !== seq) return;
        clear(found);
        var list = r.slabs.filter(function (s) { return slabs.indexOf(s.slab) === -1; });
        if (!list.length) { add(found, h('li.muted', 'No slab in stock matches.')); return; }
        list.forEach(function (s) {
          add(found, h('li.pick', { onclick: function () { if (s.reservedFor) { toast(s.slab + ' is reserved for ' + s.reservedFor + '.', 'bad'); return; } slabs.push(s.slab); drawChosen(); search(); } }, [
            h('span.num', s.slab), h('span.g', s.grade || '–'), h('span.sub.grow', [s.design, s.size, s.reservedFor ? 'reserved for ' + s.reservedFor : ''].filter(Boolean).join(' · ')), h('span.muted', '+')
          ]));
        });
      }).catch(function () {});
    }
    find.addEventListener('input', function () { clearTimeout(t); t = setTimeout(search, 180); });
    find.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      /* a scanner, or several numbers pasted at once */
      A.cleanSlab(find.value.replace(/[,;]+/g, ' ')) && find.value.split(/[\s,;]+/).map(A.cleanSlab).filter(Boolean).forEach(function (v) { if (slabs.indexOf(v) === -1) slabs.push(v); });
      find.value = ''; clear(found); drawChosen();
    });
    function drawChosen() {
      clear(chosen);
      if (!slabs.length) return;
      add(chosen, h('div.chips', { style: 'margin-top:8px' }, slabs.map(function (s) {
        return h('button.chip.on', { type: 'button', title: 'Remove', onclick: function () { slabs.splice(slabs.indexOf(s), 1); drawChosen(); } }, s + '  ×');
      })));
    }

    /* ---- quantities ---- */
    function uniq(list) { var seen = {}, out = []; list.forEach(function (v) { if (!seen[v]) { seen[v] = 1; out.push(v); } }); return out; }
    function drawLinePicker() {
      clear(lineBox);
      if (!sets.length) { add(lineBox, h('p.muted', 'No stock recorded.')); return; }
      var pool = sets.slice(), row = h('div.two');
      [['design', 'Design'], ['size', 'Size'], ['thickness', 'Thickness'], ['grade', 'Grade']].forEach(function (st) {
        var options = uniq(pool.map(function (s) { return s[st[0]]; }));
        if (options.indexOf(sel[st[0]]) === -1) sel[st[0]] = options.length === 1 ? options[0] : '';
        var el = h('select.in', { onchange: function () { sel[st[0]] = el.value; drawLinePicker(); } },
          [h('option', { value: '' }, 'Choose…')].concat(options.map(function (o) { return h('option', { value: o }, o || '(none)'); })));
        el.value = sel[st[0]];
        add(row, h('div.field', [h('label.f', st[1]), el]));
        if (sel[st[0]] !== '' || options.length === 1) pool = pool.filter(function (s) { return s[st[0]] === sel[st[0]]; });
      });
      var exact = sets.filter(function (s) { return s.design === sel.design && s.size === sel.size && s.thickness === sel.thickness && s.grade === sel.grade; })[0];
      add(lineBox, [row, h('div.row', [qty, h('button.btn', { type: 'button', onclick: function () {
        var n = Math.floor(Number(qty.value));
        if (!exact) { toast('Choose the design, size, thickness and grade.', 'bad'); return; }
        if (!(n >= 1 && n <= 999)) { toast('Type how many, from 1 to 999.', 'bad'); return; }
        lines.push({ design: exact.design, size: exact.size, thickness: exact.thickness, grade: exact.grade, qty: n, have: exact.count });
        qty.value = ''; drawLines();
      } }, 'Add quantity'), exact ? h('span.muted.small', exact.count + ' in stock') : null])]);
    }
    function drawLines() {
      clear(lineList);
      if (!lines.length) return;
      add(lineList, h('ul.list', { style: 'margin-top:8px' }, lines.map(function (l, i) {
        return h('li', [h('b', l.qty + ' ×'), h('span.grow', [l.design, l.size, l.thickness + ' mm', 'grade ' + l.grade].join(' · ') + (l.qty > l.have ? '  (only ' + l.have + ' in stock)' : '')),
          h('button.xbtn', { type: 'button', 'aria-label': 'Remove', onclick: function () { lines.splice(i, 1); drawLines(); } }, '×')]);
      })));
    }

    function submit() {
      save.disabled = true;
      api('/reservations', { json: { refType: refType, ref: ref.value, slabs: slabs, lines: lines } }).then(function (r) {
        toast(r.note || 'Reserved for ' + r.reservation.ref + '.', 'good');
        ref.value = ''; slabs = []; lines = []; drawChosen(); drawLines(); load();
      }).catch(function (e) { toast(e.message, 'bad'); }).then(function () { save.disabled = false; });
    }

    function load() {
      api('/reservations').then(function (r) {
        sets = r.sets || []; drawLinePicker();
        clear(listBox);
        if (!r.reservations.length) { add(listBox, h('p.muted', 'Nothing is reserved.')); return; }
        r.reservations.forEach(function (x) {
          add(listBox, h('div.scanrow', [
            h('div.main', [h('div.num', x.ref), h('div.sub', (x.refType === 'domestic' ? 'Domestic order' : 'Container') + ' · reserved by ' + x.by + ' on ' + A.when(x.at) +
                (x.loading ? ' · LOADING NOW on ' + (x.loading.stations.join(', ') || 'no scanner') + ': ' + x.done + ' of ' + x.total : '')),
              x.exact.length ? h('div.sub', 'Slabs: ' + x.exact.map(function (e) { return e.slab + (e.done ? ' ✓' : ''); }).join(', ')) : null,
              x.lines.map(function (l) { return h('div.sub', l.qty + ' × ' + l.words + (x.loading ? ' (' + Math.min(l.done, l.qty) + ' loaded)' : '')); })]),
            h('span.g', String(x.total)),
            h('button.btn.sm.bad', { type: 'button', disabled: !!x.loading, onclick: function () {
              A.confirmBox('Cancel the reservation for ' + x.ref + '?', 'Its slabs become free for any load again.', 'Cancel reservation', 'bad').then(function (yes) {
                if (yes) api('/reservations/' + x.id + '/cancel', { json: {} }).then(load).catch(function (e) { toast(e.message, 'bad'); });
              });
            } }, 'Cancel')
          ]));
        });
      }).catch(function (e) { clear(listBox); add(listBox, h('p.note.bad', e.message)); });
    }
    drawSeg(); load();
  };
})();
