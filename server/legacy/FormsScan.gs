/**
 * Slabworks Production Forms — the door the scanning screens save through
 * --------------------------------------------------------------------
 * The scanner stations (server/src/slabs) collect a load slab by slab; when
 * the supervisor presses Done, the load is saved HERE, by the Dispatch form's
 * own writer and its own audit line — the same code the manual Dispatch form
 * runs. A scanned load and a ticked load therefore produce identical rows,
 * the same "Grade Changed" / "Q.C. Grade" record, and the same refusal of a
 * slab that has already gone out.
 *
 * Nothing in the existing files calls this, and it changes none of them.
 */

/**
 * values: { container: 'BMOU1406763', slabs: [{ slab: 'A26L16001', grade: 'A' }, ...] }
 * Returns what fAppendDispatch_ returns: { ok, rows, changed, note } or { ok:false, error }.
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
