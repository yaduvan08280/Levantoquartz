/**
 * The Dispatch app's workbook in the admin panel's Raw data.
 *
 *   its own sheets   the stock verifications (each one, every scan, what was
 *                    missing). They are ordinary sheets: what is typed there
 *                    is what the app reads next. They were first kept in New
 *                    Base and are moved here once.
 *   Slabs            every slab and where it stands (in stock, waiting for
 *                    repolish, dispatched), worked out from the forms' own
 *                    sheets in New Base: batching, Q.C. final, dispatch and
 *                    the repolish scans. Nothing is typed on it; a slab's
 *                    grade or dispatch is corrected once, on its form's sheet
 *                    in New Base, and this sheet follows.
 */
import { wb, commit, bridge } from '../app.js';
import type { Cell } from '../store/values.js';
import { items, type Item } from './model.js';
import { DISPATCH_BOOK, VERIFY_TABS } from './stock.js';

bridge.titles[DISPATCH_BOOK] = 'Dispatch';
const SLABS = 'Slabs';
const STATUS: Record<string, string> = { stock: 'In stock', repolish: 'Waiting for repolish', dispatched: 'Dispatched', noqc: 'Not graded yet' };
const COLS: [string, (it: Item) => Cell | '', number][] = [
  ['Slab number', (it) => it.slab, 130], ['Design code', (it) => it.design, 110], ['Design', (it) => it.designName, 200], ['Size', (it) => it.size, 170],
  ['Stands', (it) => STATUS[it.status] || it.status, 160], ['Grade', (it) => it.grade, 70], ['Graded on', (it) => it.qcDay, 100], ['Graded by', (it) => it.qcBy, 130],
  ['Times graded', (it) => it.qcRows || '', 100], ['Defects', (it) => it.defects, 220], ['Remark', (it) => it.remark, 220],
  ['Repolished and back', (it) => (it.status === 'repolish' ? (it.ready ? 'Yes' : 'No') : ''), 150],
  ['Container', (it) => it.container, 130], ['Dispatched at', (it) => it.dispatchedAt || '', 150]
];

let last: Map<string, Item> | null = null, busy = false;
/** Called on the clock: moves the app's sheets into its workbook once, and draws Slabs again when a form's sheet has changed. */
export async function dispatchSheets(): Promise<void> {
  if (busy) return;
  busy = true;
  try { await drawNow(); } finally { busy = false; }
}
async function drawNow(): Promise<void> {
  const move = VERIFY_TABS.map((n) => wb.rawTab(n)).filter((t) => t && !wb.rawTab(t.name, DISPATCH_BOOK));
  const map = items();
  if (!move.length && map === last && wb.rawTab(SLABS, DISPATCH_BOOK)) return;
  if (!map.size && !move.length && !wb.rawTab(SLABS, DISPATCH_BOOK)) return;           // no forms data on this server: no workbook
  await commit(() => {
    for (const t of move) wb.moveTab(t!, DISPATCH_BOOK);
    let tab = wb.rawTab(SLABS, DISPATCH_BOOK);
    if (!tab) {
      tab = wb.createTab(SLABS, DISPATCH_BOOK);
      tab.frozenRows = 1;
      COLS.forEach(([, , w], i) => { tab!.colWidths[i + 1] = w; tab!.headerBg[i + 1] = '#ECE8DD'; });
      tab.dirtyMeta = true;
    }
    COLS.forEach(([head], i) => { if (String(tab!.get(1, i + 1) ?? '') !== head) tab!.set(1, i + 1, head); });
    tab.computed = [{ firstRow: 2, firstCol: 1, lastCol: COLS.length }];                  // all of it is worked out
    let row = 2;
    for (const it of map.values()) { COLS.forEach(([, get], i) => tab!.setComputed(row, i + 1, get(it) as Cell)); row++; }
    for (let r = row; r <= tab.rows.length; r++) COLS.forEach((_c, i) => tab!.setComputed(r, i + 1, ''));
    tab.trimComputed();
  });
  last = map;
}
