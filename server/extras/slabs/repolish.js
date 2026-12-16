/*
 * Repolish.
 *
 *   Repolish In   a session like dispatch (scan.js draws it); this file adds
 *                 "pick from the list" to it, for slabs without a readable label.
 *   Repolish QC   #/repolish-qc: only the slabs waiting after repolish, the
 *                 same questions as Q.C. Final, then three new labels.
 */
(function () {
  'use strict';
  var A = window.SlabApp, h = A.h, add = A.add, clear = A.clear, api = A.api, toast = A.toast;

  /* ------------------------------------ Repolish In: pick from a list -- */
  A.sessionTools = A.sessionTools || {};
  A.sessionTools.repolish = function (id, redraw) {
    var input = h('input.in.code', { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'Type part of a slab number' });
    var results = h('ul.list'), seq = 0, taken = {};
    var el = h('div.card', [h('h2', 'Add from the list'), h('p.muted.small', { style: 'margin-bottom:8px' }, 'Slabs in stock, newest first. Tap one to add it to this batch.'), input, results]);

    function search() {
      var mine = ++seq;
      api('/search?only=stock&limit=30&q=' + encodeURIComponent(A.cleanSlab(input.value))).then(function (r) {
        if (mine !== seq) return;
        clear(results);
        var list = r.slabs.filter(function (s) { return !taken[s.slab]; });
        if (!list.length) { add(results, h('li.muted', 'No slab in stock matches.')); return; }
        list.forEach(function (s) {
          add(results, h('li.pick', { onclick: function () { pick(s.slab); } }, [
            h('span.num', s.slab), h('span.g', s.grade || '–'), h('span.sub.grow', [s.design, s.size].filter(Boolean).join(' · ')), h('span.muted', '+')
          ]));
        });
      }).catch(function () {});
    }
    function pick(slab, via) {
      api('/sessions/' + id + '/add', { json: { slab: slab, via: via || 'list' } }).then(function (r) {
        if (r.reply.colour !== 'green') { toast(r.reply.slab + ': ' + r.reply.message, 'bad'); return; }
        redraw(r.session);
      }).catch(function (e) { toast(e.message, 'bad'); });
    }
    var t = 0;
    input.addEventListener('input', function () { clearTimeout(t); t = setTimeout(search, 180); });
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var v = A.cleanSlab(input.value);
      if (v) { pick(v, 'typed'); input.value = ''; }
    });
    search();
    return {
      el: el,
      update: function (s) {
        var now = {}, changed = false;
        s.scans.forEach(function (x) { now[x.slab] = true; if (!taken[x.slab]) changed = true; });
        if (Object.keys(taken).length !== Object.keys(now).length) changed = true;
        taken = now;
        if (changed) search();
      },
      stop: function () { seq++; }
    };
  };

  /* --------------------------------------------------- Repolish QC -- */
  A.views['repolish-qc'] = function (root) {
    A.setTitle('Repolish QC', true);
    if (!A.has('repolishQc')) { A.denied(root); return; }
    var listBox = h('div'), formBox = h('div'), waiting = [], picked = null, filter = '';
    var find = h('input.in.code', { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'Scan or type to find a slab' });
    add(root, [h('div.card', [h('h2', 'Waiting after repolish'), find, listBox]), formBox]);

    function load() {
      return api('/repolish/waiting').then(function (r) { waiting = r.slabs; drawList(); })
        .catch(function (e) { clear(listBox); add(listBox, h('p.muted', e.message)); });
    }
    function drawList() {
      clear(listBox);
      if (!waiting.length) { add(listBox, h('div.empty', 'No slab is waiting after repolish.')); return; }
      var shown = waiting.filter(function (s) { return !filter || s.slab.indexOf(filter) !== -1; });
      if (!shown.length) { add(listBox, h('div.empty', 'None of the ' + waiting.length + ' waiting slabs matches "' + filter + '".')); return; }
      add(listBox, h('ul.list', shown.map(function (s) {
        return h('li.pick', { onclick: function () { choose(s); } }, [
          h('span.num', s.slab), h('span.g', s.grade || '–'),
          h('span.sub.grow', [s.design, s.size, 'in since ' + A.when(s.repolish.since), 'round ' + s.repolish.round].filter(Boolean).join(' · ')), h('span.muted', '›')
        ]);
      })));
    }
    find.addEventListener('input', function () { filter = A.cleanSlab(find.value); drawList(); });
    find.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      var hit = waiting.filter(function (s) { return s.slab === A.cleanSlab(find.value); })[0];
      if (hit) choose(hit); else toast(A.cleanSlab(find.value) + ' is not waiting after repolish.', 'bad');
    });

    function choose(s) {
      picked = s;
      var v = { quality: '', defects: [], grade: '', remark: '' };
      clear(formBox);
      var defectsBox = h('div.field'), save = h('button.btn.primary.big', { type: 'button', onclick: submit }, 'Save and print 3 labels');
      var remark = h('textarea.in', { placeholder: 'Remark (optional)' });
      var qBox = h('div.chips'), gBox = h('div.chips');
      function chips(box, options, get, set, multi) {
        clear(box);
        options.forEach(function (o) {
          var on = multi ? get().indexOf(o) !== -1 : get() === o;
          add(box, h('button.chip' + (on ? '.on' : ''), { type: 'button', onclick: function () { set(o); paint(); } }, o));
        });
      }
      function paint() {
        chips(qBox, ['Perfect', 'Defect'], function () { return v.quality; }, function (o) { v.quality = o; });
        chips(gBox, A.S.me.grades.qc, function () { return v.grade; }, function (o) { v.grade = o; });
        clear(defectsBox);
        if (v.quality === 'Defect') {
          var dBox = h('div.chips');
          chips(dBox, A.S.me.defects, function () { return v.defects; }, function (o) {
            var i = v.defects.indexOf(o); if (i === -1) v.defects.push(o); else v.defects.splice(i, 1);
          }, true);
          add(defectsBox, [h('label.f', 'Defects'), dBox]);
        }
      }
      paint();
      add(formBox, h('div.card', { id: 'rqcForm' }, [
        h('div.slabhead', [h('span.num', s.slab), h('span.tag.repolish', 'Round ' + s.repolish.round)]),
        h('p.muted.small', { style: 'margin-bottom:12px' }, [[s.design, s.size, s.thickness ? s.thickness + ' mm' : ''].filter(Boolean).join(' · '),
          ' · graded ' + (s.grade || '–') + ' before repolish. That grading is kept; this one becomes the slab\'s grade.']),
        h('div.field', [h('label.f', 'Quality'), qBox]),
        defectsBox,
        h('div.field', [h('label.f', 'Material Final Grade'), gBox]),
        h('div.field', [h('label.f', 'Remark'), remark]),
        save
      ]));
      formBox.scrollIntoView({ behavior: 'smooth', block: 'start' });

      function submit() {
        if (!v.quality) { toast('Choose Perfect or Defect.', 'bad'); return; }
        if (!v.grade) { toast('Choose the grade.', 'bad'); return; }
        save.disabled = true; save.textContent = 'Saving…';
        /* The print page has to be opened by this tap; it is filled once the grade is saved. */
        var win = SlabLabels.reserveWindow();
        api('/repolish/qc', { json: { slab: s.slab, quality: v.quality, defects: v.defects, grade: v.grade, remark: remark.value } }).then(function (r) {
          return api('/print', { json: { slab: s.slab, source: 'repolish', copies: 3 } }).then(function (p) {
            return SlabLabels.print([p.label], win).then(function () { return { r: r, printed: true }; });
          }, function (e) { if (win) { try { win.close(); } catch (x) {} } return { r: r, printed: false, why: e.message }; });
        }).then(function (o) {
          picked = null;
          find.value = ''; filter = '';             // the list goes back to everything still waiting
          clear(formBox);
          add(formBox, h('div.card', [
            h('div.note.good', s.slab + ' is now grade ' + v.grade + ' (repolish round ' + o.r.round + '). It is back in stock and can be dispatched.'),
            o.printed ? h('p.muted', { style: 'margin-bottom:12px' }, '3 new labels were sent to the print window. Take the old labels off the slab.')
              : h('div.note.warn', 'The grade is saved, but the labels were not printed: ' + o.why),
            h('div.row', [
              h('button.btn', { type: 'button', onclick: function () {
                var w2 = SlabLabels.reserveWindow();
                api('/print', { json: { slab: s.slab, source: 'repolish', copies: 3 } }).then(function (p) { return SlabLabels.print([p.label], w2); })
                  .then(function () { toast('Labels sent to the print window.', 'good'); })
                  .catch(function (e) { if (w2) { try { w2.close(); } catch (x) {} } toast(e.message, 'bad'); });
              } }, 'Print the labels again'),
              h('button.btn.primary', { type: 'button', onclick: function () { clear(formBox); find.value = ''; filter = ''; load(); window.scrollTo(0, 0); } }, 'Next slab')
            ])
          ]));
          load();
        }).catch(function (e) {
          if (win) { try { win.close(); } catch (x) {} }
          toast(e.message, 'bad'); save.disabled = false; save.textContent = 'Save and print 3 labels';
          if (e.status === 409) load();
        });
      }
    }
    load();
    var t = setInterval(function () { if (!picked) load(); }, 15000);
    A.onLeave(function () { clearInterval(t); });
  };
})();
