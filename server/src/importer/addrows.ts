/**
 * Add rows to existing tabs from an Excel file — for entries that were never
 * made at the time and were written up by hand afterwards.
 *
 * The file has one sheet per tab, named exactly like the tab, with the tab's
 * own headings in row 1 (any subset, any order). Every row below is added.
 * Nothing already in the tab is changed or removed.
 *
 * What is checked before a single cell is written:
 *   - every heading in the file is a heading of the tab;
 *   - columns the app works out itself (formula columns) are left to the app —
 *     whatever the file holds for them is ignored and reported;
 *   - a "Timestamp" column holds a real date and time on every row;
 *   - a slab number that is already in the tab, or twice in the file, is
 *     refused — the same slab entered twice is the one mistake that corrupts
 *     every list downstream.
 *
 * Where the rows go: in time order. A row is placed after the last entry
 * whose timestamp is not later than its own, so a late entry for the 10th
 * sits with the 10th's entries rather than after today's. That keeps the
 * stage pick-lists in batching order and keeps "repeat the previous entry"
 * pointing at the genuinely latest one. A tab without timestamps gets the
 * rows at the end.
 */
import { type Cell, isEmpty } from '../store/values.js';
import { Tab, Workbook } from '../store/workbook.js';
import { ensureFresh } from '../store/computed.js';

export interface AddPlan {
  tab: string;
  rows: number;
  /** Headings in the file that are filled by the app and were left alone. */
  ignored: string[];
  /** Human description of where the rows land. */
  placed: string[];
  errors: string[];
  /** For the caller: apply the plan. */
  apply?: () => void;
}

const norm = (v: unknown): string => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();
const key = (v: unknown): string => String(v == null ? '' : v).trim().toUpperCase();
const MAX_ERRORS = 40;

function letter(col: number): string {
  let s = '';
  for (let n = col; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Last row holding something a person or a form put there. */
function lastEntered(tab: Tab): number {
  for (let r = tab.rows.length; r >= 2; r--) {
    const row = tab.rows[r - 1];
    if (!row) continue;
    for (let c = 0; c < row.length; c++) if (!isEmpty(row[c]) && !tab.isComputed(r, c + 1)) return r;
  }
  return 1;
}

export function planAddRows(wb: Workbook, incoming: Tab[], book: string, tsFormat: string): AddPlan[] {
  const plans: AddPlan[] = [];
  for (const src of incoming) {
    const plan: AddPlan = { tab: src.name, rows: 0, ignored: [], placed: [], errors: [] };
    plans.push(plan);
    const err = (m: string) => { if (plan.errors.length < MAX_ERRORS) plan.errors.push(m); else if (plan.errors.length === MAX_ERRORS) plan.errors.push('…and more.'); };

    const tab = wb.tab(src.name, book);
    if (!tab) { err('There is no tab called "' + src.name + '". Name the sheet in the file exactly like the tab the rows belong to.'); continue; }
    ensureFresh(wb, tab);

    /* ---- headings: file column -> tab column ---------------------------- */
    const head = tab.rows[0] || [];
    const width = Math.max(head.length, tab.lastCol());
    const taken = new Set<number>();
    const map: { from: number; to: number; name: string }[] = [];
    const fileHead = src.rows[0] || [];
    let tsCol = 0;
    for (let c = 1; c <= width; c++) if (norm(head[c - 1]) === 'timestamp') { tsCol = c; break; }
    for (let i = 0; i < fileHead.length; i++) {
      const name = norm(fileHead[i]);
      if (!name) {
        if (src.rows.some((r, n) => n > 0 && r && !isEmpty(r[i]))) err('Column ' + letter(i + 1) + ' of the file has values but no heading.');
        continue;
      }
      let to = 0;
      for (let c = 1; c <= width; c++) if (!taken.has(c) && norm(head[c - 1]) === name) { to = c; break; }
      if (!to) { err('The tab has no column headed "' + String(fileHead[i]).trim() + '" (column ' + letter(i + 1) + ' of the file).'); continue; }
      taken.add(to);
      if (tab.isComputed(2, to)) {
        if (src.rows.some((r, n) => n > 0 && r && !isEmpty(r[i]))) plan.ignored.push(String(head[to - 1]).trim());
        continue;
      }
      map.push({ from: i, to, name: String(head[to - 1]).trim() });
    }

    /* ---- slab numbers already used -------------------------------------- */
    const slabCols: number[] = [];
    for (let c = 1; c <= width; c++) if (/^slab numbers?\b/.test(norm(head[c - 1]))) slabCols.push(c);
    const used = new Set<string>();
    if (slabCols.length) {
      for (let r = 2; r <= tab.rows.length; r++) {
        const row = tab.rows[r - 1];
        if (!row) continue;
        for (const c of slabCols) { const k = key(row[c - 1]); if (k) used.add(k); }
      }
    }

    /* ---- the rows -------------------------------------------------------- */
    const add: { cells: [number, Cell][]; ts: Date | null; line: number }[] = [];
    for (let n = 1; n < src.rows.length; n++) {
      const row = src.rows[n];
      if (!row || !row.some((v) => !isEmpty(v))) continue;
      const cells: [number, Cell][] = [];
      let ts: Date | null = null;
      const slabs: string[] = [];
      for (const m of map) {
        let v = row[m.from];
        if (typeof v === 'string') v = v.trim();
        if (isEmpty(v)) continue;
        if (m.to === tsCol) {
          if (!(v instanceof Date)) { err('Row ' + (n + 1) + ': the Timestamp "' + v + '" is not a date and time.'); continue; }
          ts = v;
        }
        if (slabCols.includes(m.to)) slabs.push(key(v));
        cells.push([m.to, v as Cell]);
      }
      if (!cells.length) continue;
      if (tsCol && map.some((m) => m.to === tsCol) && !ts) err('Row ' + (n + 1) + ': no Timestamp.');
      for (const s of slabs) {
        if (used.has(s)) err('Row ' + (n + 1) + ': slab ' + s + ' is already in "' + tab.name + '" (or twice in the file).');
        used.add(s);
      }
      add.push({ cells, ts, line: n + 1 });
    }
    plan.rows = add.length;
    if (!add.length && !plan.errors.length) err('The sheet has no rows under its headings.');
    if (plan.errors.length) continue;

    /* ---- where each one goes -------------------------------------------- */
    const last = lastEntered(tab);
    /* existing timestamps, with the running latest so one stray old date in
       the middle of the tab cannot pull new rows up to it */
    const groups = new Map<number, typeof add>();          // after this row -> rows
    const timed = tsCol > 0 && add.every((a) => a.ts);
    if (timed) {
      const stamps: number[] = [];                         // index r-2 -> ms or NaN
      for (let r = 2; r <= last; r++) {
        const v = (tab.rows[r - 1] || [])[tsCol - 1];
        stamps.push(v instanceof Date ? v.getTime() : NaN);
      }
      const sorted = add.slice().sort((a, b) => a.ts!.getTime() - b.ts!.getTime() || a.line - b.line);
      for (const a of sorted) {
        const t = a.ts!.getTime();
        let after = 1;
        for (let r = last; r >= 2; r--) { const s = stamps[r - 2]; if (s <= t) { after = r; break; } }
        if (!groups.has(after)) groups.set(after, []);
        groups.get(after)!.push(a);
      }
    } else {
      groups.set(last, add);
    }
    const anchors = [...groups.keys()].sort((a, b) => a - b);
    for (const a of anchors) {
      const n = groups.get(a)!.length;
      plan.placed.push(n + (n === 1 ? ' row' : ' rows') + (a >= last ? ' at the end (after row ' + a + ')' : ' after row ' + a));
    }

    plan.apply = () => {
      /* bottom-up, so the row numbers worked out above stay true */
      for (let i = anchors.length - 1; i >= 0; i--) {
        const after = anchors[i], rows = groups.get(after)!;
        if (after < tab.rows.length) tab.insertRows(after + 1, rows.length);
        rows.forEach((a, k) => {
          const r = after + 1 + k;
          for (const [c, v] of a.cells) {
            if (v instanceof Date) tab.set(r, c, v, c === tsCol ? tsFormat : 'dd/MM/yyyy');
            else tab.setEntered(r, c, v);
          }
        });
      }
    };
  }
  return plans;
}
