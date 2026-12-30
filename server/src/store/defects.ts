/**
 * Q.C. Final: the ticked defects, one per column.
 *
 * The Q.C. form saves every ticked defect in one cell, "Defects", joined by
 * commas. The tab also has "Defect 1" … "Defect 6", one defect each, which
 * the old workbook filled with a script that ran when Google Forms delivered
 * a row. Nothing delivers rows that way any more, so the columns stayed empty.
 *
 * They are worked out here instead, at the one point everything passes
 * through: just before changes are committed. So it does not matter how a
 * value got in — the form, rows added from a file, an import, a restore, a
 * cell typed in the raw-data view, the Claude connector.
 *
 *   A row arrives, or was already there, with "Defects" filled and every
 *   "Defect N" empty: the columns are filled.
 *
 *   "Defects" of a row is CHANGED (corrected, emptied, put back by an undo):
 *   its "Defect N" columns are worked out again from the new value, like a
 *   formula would. Whatever they held is replaced.
 *
 * What is never touched: a row whose "Defects" was not changed and whose
 * "Defect N" columns hold anything (older rows carry free text there). And
 * rows that only moved — a sort, an inserted or deleted row puts another
 * record's "Defects" at a position, which is not a change to any record.
 */
import type { Cell } from './values.js';
import { Tab, type Workbook } from './workbook.js';

const tight = (v: unknown) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toLowerCase();
const seen = new WeakMap<Tab, string>();
const parts = (v: unknown): string[] => (v === '' || v === null || v === undefined || v instanceof Date ? []
  : String(v).split(',').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean));

interface Cols { src: number; dest: { n: number; col: number }[] }
/** Where "Defects" and "Defect N" are on this tab (0 and none if it has no such columns). */
function columns(tab: Tab): Cols {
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
  return { src, dest };
}

/* --------------------------------------------------- what was changed -- */

/** The tab being watched, and where its "Defects" column was last seen. */
let watched: () => string = () => '';
let watchedName = '';
const srcCol = new WeakMap<Tab, { stamp: number; col: number }>();
/** Rows whose "Defects" was given another value since the last commit: row -> what it held before, and the shape of the tab then. */
const edited = new WeakMap<Tab, { struct: number; rows: Map<number, Cell> }>();

function note(tab: Tab, row: number, col: number, old: Cell): void {
  if (row < 2 || tab.name !== watchedName) return;
  let at = srcCol.get(tab);
  if (!at || at.stamp !== tab.structVersion || tight(tab.get(1, at.col)) !== 'defects') {
    at = { stamp: tab.structVersion, col: columns(tab).src };
    srcCol.set(tab, at);
  }
  if (col !== at.col) return;
  let e = edited.get(tab);
  if (!e || e.struct !== tab.structVersion) { e = { struct: tab.structVersion, rows: new Map() }; edited.set(tab, e); }
  if (!e.rows.has(row)) e.rows.set(row, old);            // the value before the first change of this commit
}

/** Is this cell one that is worked out from "Defects"? (Other code must not take it for part of what identifies a row.) */
export function isDefectColumn(tab: Tab, col: number): boolean {
  return tab.name === watchedName && /^defect\d+$/.test(tight(tab.get(1, col)));
}
/** Is this the "Defects" column the others are worked out from? */
export function isDefectSource(tab: Tab, col: number): boolean {
  return tab.name === watchedName && columns(tab).src === col && columns(tab).dest.length > 0;
}

/* ------------------------------------------------------------ the work -- */

/**
 * Bring the tab's "Defect N" columns in line with "Defects" (see the top of
 * this file for which rows). Returns how many rows were written.
 */
export function splitDefects(tab: Tab): number {
  const stamp = tab.version + ':' + tab.structVersion;
  const marks = edited.get(tab);
  edited.delete(tab);
  if (seen.get(tab) === stamp && !(marks && marks.rows.size)) return 0;

  const { src, dest } = columns(tab);
  let written = 0;
  if (src && dest.length) {
    const done = new Set<number>();
    /* Rows whose "Defects" was changed: worked out again. Not when rows moved in the same commit: then a
       position's new value is another record's, and nothing about any record changed. */
    if (marks && marks.struct === tab.structVersion && !tab.reshaped) {
      for (const [r, old] of marks.rows) {
        if (r > tab.lastRow() || dest.some((d) => tab.isComputed(r, d.col))) continue;
        const now = parts(tab.get(r, src)), was = parts(old);
        /* Nothing there before: this is a row arriving (the form, an import, a file), not a correction.
           It is filled below if its columns are empty, and kept as it came if it brought its own. */
        if (!was.length) continue;
        if (was.join('\u0001') === now.join('\u0001')) continue;               // the same defects, written another way
        let changed = false;
        dest.forEach((d, i) => {
          const want = i < now.length ? now[i] : '';
          if (String(tab.get(r, d.col)) !== want) { tab.set(r, d.col, want); changed = true; }
        });
        done.add(r);
        if (changed) written++;
      }
    }
    /* Rows that have "Defects" and nothing in any "Defect N": filled. */
    for (let r = 2; r <= tab.lastRow(); r++) {
      if (done.has(r)) continue;
      const list = parts(tab.get(r, src));
      if (!list.length) continue;
      if (dest.some((d) => String(tab.get(r, d.col)).trim() !== '' || tab.isComputed(r, d.col))) continue;
      /* More defects than columns: the rest stay where they are, in "Defects". */
      for (let i = 0; i < dest.length && i < list.length; i++) tab.set(r, dest[i].col, list[i]);
      written++;
    }
  }
  seen.set(tab, tab.version + ':' + tab.structVersion);
  return written;
}

/** Keep the named tab's defect columns in line from now on. `tabName` is asked at each commit: the logic names the tab. */
export function installDefectSplit(wb: Workbook, tabName: () => string): void {
  watched = tabName;
  const name = () => { try { watchedName = String(watched() || ''); } catch { /* the logic is not loaded yet */ } return watchedName; };
  const earlier = Tab.changed;
  /* On every cell that changes anywhere, so it does next to nothing unless the cell is on the watched tab.
     (The tab's name is looked up at each commit, below, not here.) */
  Tab.changed = (tab, row, col, old) => {
    if (earlier) earlier(tab, row, col, old);
    if (watchedName) note(tab, row, col, old);
  };
  const before = wb.beforeFlush;
  wb.beforeFlush = (w) => {
    if (before) before(w);
    try {
      const t = w.rawTab(name());
      if (t) splitDefects(t);
    } catch (e: any) {
      console.warn('defects: could not fill the Defect columns: ' + ((e && e.message) || e));
    }
  };
}
