/**
 * The Store's log, shown in the admin panel's Raw data.
 *
 * The log itself lives in the database (st_log), where it can only be added
 * to and every entry is chained to the one before. Raw data shows workbooks,
 * so the entries are copied, as they are written, onto a sheet "Store Log" of
 * a workbook "Store". That sheet is only a copy to read, search and filter:
 * changing it changes nothing in the Store, and the real log stays whole.
 */
import { pool } from '../db.js';
import { wb, commit, bridge } from '../app.js';

const BOOK = 'store', TAB = 'Store Log', SCOPE = 'store', MARK = 'logMirror';
bridge.titles[BOOK] = 'Store';                  // the workbook's name in Raw data, from the moment the server starts
const HEAD = ['Entry', 'When', 'Who', 'What', 'Record', 'Kind', 'Record id', 'Before', 'After', 'Note'];

const stamp = (d: Date): string => {
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
};
const cell = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));

/** Copies the log entries written since the last run onto the sheet. Returns how many were copied. */
export async function mirrorLog(batch = 2000): Promise<number> {
  bridge.titles[BOOK] = 'Store';
  const from = parseInt(wb.kvGet(SCOPE, MARK) || '0', 10) || 0;
  const rows = (await pool.query(
    `SELECT id, at, actor, action, ref, entity, entity_id, old_val, new_val, note FROM st_log WHERE id > $1 ORDER BY id LIMIT $2`, [from, batch])).rows;
  if (!rows.length && wb.tab(TAB, BOOK)) return 0;
  await commit(() => {
    let tab = wb.tab(TAB, BOOK);
    if (!tab) { tab = wb.createTab(TAB, BOOK); tab.appendRow(HEAD); }
    for (const r of rows) {
      tab.appendRow([Number(r.id), stamp(new Date(r.at)), r.actor || '', r.action || '', r.ref || '', r.entity || '', r.entity_id || '', cell(r.old_val), cell(r.new_val), r.note || '']);
    }
    if (rows.length) wb.kvSet(SCOPE, MARK, String(rows[rows.length - 1].id));
  });
  return rows.length;
}
