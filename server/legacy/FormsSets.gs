/**
 * Slabworks Production Forms — SET numbers (sample slabs)
 * -------------------------------------------------------
 * A SET is a sample slab. It is not a design: any design can be run under any
 * SET number, so no SET number is tied to a design name (FormsSchema.gs).
 *
 * On a form, the design-code dropdown offers the one word "SET"
 * (FOPT.SET_WORD). Choosing it opens a number box beside it — the code field
 * names that box with `setNumber`, and the box points back with `setOf`. What
 * is saved is the two together, "SET-122", in the code's own column; the
 * number has no column of its own.
 *
 * The form is told two things when it opens (api_setNumbers):
 *
 *   used     every SET number already on THIS form's tab, with when and by
 *            whom — the box warns the moment one of them is typed. A warning,
 *            not a refusal: the same set is honestly reported twice when it
 *            runs across two shifts. Submit asks once more before it goes,
 *            except where a repeat is the normal case (`setMany` on the box:
 *            Batching, where every slab of a set carries its number).
 *   highest  the highest SET number written anywhere a design code is kept,
 *            so the next free number is in plain sight.
 *
 * Neither is cached. They are a column or two each, and a stale answer here
 * is exactly the mistake the warning exists to stop.
 */
var FORMS_SET = {
  /* Design-code columns outside the forms that ask for a SET number, counted
     when working out the highest number in use: { tab, header }. None now —
     Batching, Production Summary A and B and the Formula Form all ask. */
  ALSO: []
};

/** "SET-122", "set 122", "SET122" -> 122. Anything else -> null. */
function fSetParse_(v) {
  var m = /^\s*SET[\s\-\u2013]*0*(\d{1,9})\s*$/i.exec(String(v == null ? '' : v));
  return m ? Number(m[1]) : null;
}

function fSetText_(n) { return FOPT.SET_WORD + '-' + Number(n); }

/** The code fields of a form that can hold a SET, each with its number box. */
function fSetFields_(form) {
  var byId = {}, out = [];
  (form.sections || []).forEach(function (sec) {
    sec.fields.forEach(function (fl) { byId[fl.id] = fl; });
  });
  Object.keys(byId).forEach(function (id) {
    var fl = byId[id];
    if (fl.setNumber && byId[fl.setNumber]) out.push({ code: fl, number: byId[fl.setNumber] });
  });
  return out;
}

/**
 * Turn "SET" + its number into the value the column holds. Runs after
 * validation, which has already insisted on a whole number wherever "SET" was
 * chosen. The number is then dropped: it has nowhere of its own to go.
 */
function fSetMerge_(form, values) {
  fSetFields_(form).forEach(function (p) {
    if (values[p.code.id] === FOPT.SET_WORD) {
      var n = String(values[p.number.id] == null ? '' : values[p.number.id]).trim();
      if (/^\d+$/.test(n)) values[p.code.id] = fSetText_(n);
    }
    delete values[p.number.id];
  });
}

/** Every SET number in one column of one tab: [{ n, row }], top to bottom. */
function fSetColumn_(tab, header) {
  var sh = fss_().getSheetByName(tab);
  if (!sh) return { sh: null, hits: [] };
  var hi = fHeaderIdx_(sh);
  var c = fColOf_(hi, header);
  var last = sh.getLastRow();
  if (c === undefined || last < 2) return { sh: sh, hi: hi, hits: [] };
  var vals = sh.getRange(2, c + 1, last - 1, 1).getValues();
  var hits = [];
  for (var i = 0; i < vals.length; i++) {
    var n = fSetParse_(vals[i][0]);
    if (n !== null) hits.push({ n: n, row: i + 2 });
  }
  return { sh: sh, hi: hi, hits: hits };
}

/** "31/10/2026 12:18:35 by rajendra" for one row of a tab. */
function fSetWhere_(sh, hi, row) {
  var shown = sh.getRange(row, 1, 1, hi.width).getDisplayValues()[0];
  var cTs = fColOf_(hi, 'Timestamp'), cWho;
  ['Email address', 'Email', 'Username', 'Entered by'].forEach(function (n) {
    if (cWho === undefined) cWho = fColOf_(hi, n);
  });
  var when = cTs === undefined ? '' : String(shown[cTs] || '').trim();
  var who = cWho === undefined ? '' : String(shown[cWho] || '').trim().split('@')[0];
  return when + (who ? (when ? ' by ' : 'by ') + who : '');
}

/**
 * { used: { "122": "31/10/2026 12:18:35 by rajendra, 6 entries so far" }, highest: 125 }
 * `used` is this form's own tab — the newest row for each number, and how
 * many rows carry it when more than one does. `highest` is every form that
 * asks for a SET number, plus FORMS_SET.ALSO. highest is 0 when no SET number
 * has been written anywhere.
 */
function fSetNumbers_(form) {
  var used = {}, highest = 0;
  FORM_KEYS.forEach(function (k) {
    var f = FORM_DEFS[k];
    var mine = {}, got = null;                       // n -> { count, row }
    fSetFields_(f).forEach(function (p) {
      var g = fSetColumn_(f.tab, p.code.label);
      if (g.sh) got = g;
      g.hits.forEach(function (h) {
        if (h.n > highest) highest = h.n;
        var m = mine[h.n] || (mine[h.n] = { count: 0, row: 0 });
        m.count++;
        if (h.row > m.row) m.row = h.row;
      });
    });
    if (k !== form.key || !got) return;
    /* One row read per number, not per entry: Batching holds a set's every slab. */
    Object.keys(mine).forEach(function (n) {
      var where = fSetWhere_(got.sh, got.hi, mine[n].row);
      used[n] = (where || 'already recorded') +
                (mine[n].count > 1 ? ', ' + mine[n].count + ' entries so far' : '');
    });
  });
  FORMS_SET.ALSO.forEach(function (a) {
    fSetColumn_(a.tab, a.header).hits.forEach(function (h) { if (h.n > highest) highest = h.n; });
  });
  return { used: used, highest: highest };
}

/** What a form's SET number boxes need: the numbers already used, and the highest. */
function api_setNumbers(token, key) {
  var s = fRequireSession_(token);
  if (s.forms.indexOf(key) === -1) throw new Error('That form is not assigned to you.');
  var f = FORM_DEFS[key];
  if (!f || !fSetFields_(f).length) return { ok: true, word: FOPT.SET_WORD, used: {}, highest: 0 };
  var r = fSetNumbers_(f);
  return { ok: true, word: FOPT.SET_WORD, used: r.used, highest: r.highest };
}
