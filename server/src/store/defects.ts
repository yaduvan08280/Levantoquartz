/**
 * Q.C. Final: the ticked defects, one per column.
 *
 * The Q.C. form saves every ticked defect in one cell, "Defects", joined by
 * commas. The tab also has "Defect 1" … "Defect 6", one defect each, which
 * the old workbook filled with a script that ran when Google Forms delivered
 * a row. Nothing delivers rows that way any more, so the columns stayed empty.
 *
 * They are filled here instead, at the one point everything passes through:
 * just before changes are committed. So it does not matter how a row got in —
 * the form, rows added from a file, an import, a restore, a cell typed in the
 * raw-data view — it is stored with its defects already spread out. Rows that
 * were already there are filled the first time this runs.
 *
 * Only a row whose "Defects" cell has something in it and whose "Defect N"
 * cells are ALL empty is touched. A row that has anything in those columns is
 * left exactly as it is: older rows carry free text there, and somebody may
 * have corrected one by hand.
 */
import type { Tab, Workbook } from './workbook.js';

const tight = (v: unknown) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toLowerCase();
const seen = new WeakMap<Tab, string>();

/** Fill the tab's empty "Defect N" columns from its "Defects" column. Returns how many rows were filled. */
export function splitDefects(tab: Tab): number {
  const stamp = tab.version + ':' + tab.structVersion;
  if (seen.get(tab) === stamp) return 0;

  let src = 0;
  const dest: { n: number; col: number }[] = [];
  const width = tab.lastCol();
  for (let c = 1; c <= width; c++) {
    const h = tight(tab.get(1, c));
    if (h === 'defects') { if (!src) src = c; continue; }
    const m = /^defect(\d+)$/.exec(h);
    if (m && !dest.some((d) => d.n === Number(m[1]))) dest.push({ n: Number(m[1]), col: c });
  }
  dest.sort((a, b) => a.n - b.n);

  let filled = 0;
  if (src && dest.length) {
    for (let r = 2; r <= tab.lastRow(); r++) {
      const raw = tab.get(r, src);
      if (raw === '' || raw instanceof Date) continue;
      const parts = String(raw).split(',').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (!parts.length) continue;
      if (dest.some((d) => String(tab.get(r, d.col)).trim() !== '' || tab.isComputed(r, d.col))) continue;
      /* More defects than columns: the rest stay where they are, in "Defects". */
      for (let i = 0; i < dest.length && i < parts.length; i++) tab.set(r, dest[i].col, parts[i]);
      filled++;
    }
  }
  seen.set(tab, tab.version + ':' + tab.structVersion);
  return filled;
}

/** Keep the named tab's defect columns filled from now on. `tabName` is asked each time: the logic names the tab. */
export function installDefectSplit(wb: Workbook, tabName: () => string): void {
  const before = wb.beforeFlush;
  wb.beforeFlush = (w) => {
    if (before) before(w);
    try {
      const t = w.rawTab(tabName());
      if (t) splitDefects(t);
    } catch (e: any) {
      console.warn('defects: could not fill the Defect columns: ' + ((e && e.message) || e));
    }
  };
}
