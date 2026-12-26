/**
 * Slabworks Production Forms — repolish
 * -------------------------------------
 * Q.C. can answer "Repolish Required" instead of a grade. What happens then:
 *
 *   1. the slab leaves the Dispatch list, however it was graded before;
 *   2. it waits on the Repolish tab of the Dispatch app;
 *   3. scanning it there writes a row on "Repolish Scans" (made the first time
 *      it is needed), and the slab is offered on the Q.C. form again;
 *   4. Q.C. fills the form again. A grade makes it ready for dispatch;
 *      "Repolish Required" sends it round once more.
 *
 * Nothing is ever rewritten. Q.C. Final keeps every inspection as a row of its
 * own and the LATEST row is the slab's grade, as it always was. A scan records
 * how many Q.C. rows the slab had at that moment ("Round"): it stands for as
 * long as no further inspection has been filed, and is spent by the next one.
 */
var FORMS_REPOLISH = {
  word: 'Repolish Required',
  tab: 'Repolish Scans',
  headers: ['Timestamp', 'Username', 'Slab Number', 'Round']
};

function fIsRepolish_(grade) {
  return String(grade == null ? '' : grade).trim().toUpperCase() === FORMS_REPOLISH.word.toUpperCase();
}

/* Worked out once per call: three lists and the duplicate guard all ask. */
var F_REPOLISH_MEMO = null;

/**
 * Every slab whose latest inspection says Repolish Required:
 *   { SLAB: { round: 2, row: 118, ready: true } }
 * round  Q.C. rows it has; row  the latest one; ready  scanned since then.
 */
function fRepolishMap_() {
  if (F_REPOLISH_MEMO) return F_REPOLISH_MEMO;
  var D = FORMS_DISPATCH, out = {};
  var sh = fss_().getSheetByName(D.qcTab);
  var last = sh ? sh.getLastRow() : 0;
  if (last < D.qcFirstRow) return (F_REPOLISH_MEMO = out);
  var width = Math.max(D.qcSlabCol, D.qcGradeCol);
  var rows = sh.getRange(D.qcFirstRow, 1, last - D.qcFirstRow + 1, width).getValues();
  var count = {}, latest = {};
  for (var i = 0; i < rows.length; i++) {
    var slab = fSlabKey_(rows[i][D.qcSlabCol - 1]);
    if (!slab) continue;
    count[slab] = (count[slab] || 0) + 1;
    latest[slab] = i;
  }
  var any = false;
  Object.keys(latest).forEach(function (s) {
    if (!fIsRepolish_(rows[latest[s]][D.qcGradeCol - 1])) return;
    out[s] = { round: count[s], row: latest[s] + D.qcFirstRow, ready: false };
    any = true;
  });
  var rs = any ? fss_().getSheetByName(FORMS_REPOLISH.tab) : null;
  if (rs && rs.getLastRow() > 1) {
    var cS = fFindCol_(rs, ['Slab Number']), cR = fFindCol_(rs, ['Round']);
    if (cS && cR) {
      rs.getRange(2, 1, rs.getLastRow() - 1, Math.max(cS, cR)).getValues().forEach(function (r) {
        var o = out[fSlabKey_(r[cS - 1])];
        if (o && Number(r[cR - 1]) === o.round) o.ready = true;
      });
    }
  }
  return (F_REPOLISH_MEMO = out);
}

/**
 * Scanned back from repolish. Returns { ok:true, slab, round } or
 * { ok:false, code, error }; a slab that is not waiting is never recorded.
 */
function fRepolishScan_(slab, who) {
  var k = fSlabKey_(slab);
  return fWithLock_(30000, function () {
    F_REPOLISH_MEMO = null;
    var o = fRepolishMap_()[k];
    if (!o) return { ok: false, code: 'not', error: k + ' is not waiting for repolish.' };
    if (o.ready) return { ok: false, code: 'done', error: k + ' has already been scanned. It is waiting on the Q.C. form.' };
    var sh = fss_().getSheetByName(FORMS_REPOLISH.tab);
    if (!sh) {
      sh = fss_().insertSheet(FORMS_REPOLISH.tab);
      sh.getRange(1, 1, 1, FORMS_REPOLISH.headers.length).setValues([FORMS_REPOLISH.headers]);
      sh.setFrozenRows(1);
    }
    var row = sh.getLastRow() + 1;
    sh.getRange(row, 1, 1, 4).setValues([[new Date(), who, k, o.round]]);
    sh.getRange(row, 1).setNumberFormat(FORMS_CFG.TIMESTAMP_FORMAT);
    F_REPOLISH_MEMO = null;
    fClearLists_();                      // the Q.C. form offers it from now on
    return { ok: true, slab: k, round: o.round };
  });
}

/**
 * Save a scanned load with the Dispatch form's own writer and its own audit
 * line, so a scanned load and a ticked one leave identical rows.
 * values: { container: 'BMOU1406763', slabs: [{ slab: 'A26L16001', grade: 'A' }] }
 */
function fScanDispatchSave_(values, who) {
  var f = FORM_DEFS.dispatch;
  F_T = { start: new Date().getTime() };
  var res = fWithLock_(30000, function () {
    F_T.lock = F_T.prev = new Date().getTime();
    return fSubmit_(f, values, who, true);
  });
  fLogSubmit_(f, values, who, res);
  if (res && res.ok) fClearLists_();
  return res;
}
