/**
 * Timestamps saved as text — find them and turn them into real dates.
 *
 * Every entry the app makes has a real date in its Timestamp. Text ones came
 * in with the Google Sheet: rows that someone had put in the sheet as text in
 * the US way, month first ("9/13/2026 0:00:53" is 13 September). The import
 * keeps text exactly as it is, and the dashboard reads every date day first,
 * so 13 September showed as January of next year and 5 September (9/5/2026)
 * quietly as 9 May.
 *
 * Which way round a column's text is written is decided per column, never per
 * value: one value with a first number over 12 proves day-first, one with a
 * second number over 12 proves month-first. A column that has both, or only
 * values that read either way, is left alone and reported — guessing there
 * would move entries to another month without anyone noticing.
 *
 * Only cells that are text are touched. Real dates are not read or rewritten,
 * so the repair can be run again at any time (after restoring an old backup,
 * or after importing the Google Sheet again) and finds only what is left.
 */
import { type Cell, formatDate } from '../store/values.js';
import { Tab, Workbook } from '../store/workbook.js';

const TEXT_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const SHOWN = 'dd MMM yyyy HH:mm:ss';
const EXAMPLES = 6;
/* A converted entry may sit this far outside the dates of the rows around it
   and still count as in time order: forms are sometimes filled in a little late. */
const SLACK_MS = 36 * 3600 * 1000;

export type Reading = 'month-first' | 'day-first';

export interface TextDateColumn {
  tab: string;
  column: string;
  /** Text values that look like a date. */
  found: number;
  /** How they are read; null when the column cannot be decided. */
  reading: Reading | null;
  /** Why the column is left alone (when reading is null), or text that is not a date. */
  problem?: string;
  /** How many would be changed. */
  fix: number;
  /** Of those, how many have day and month both 12 or under (today shown in the wrong month). */
  eitherWay: number;
  /** Of those, how many land outside the dates of the rows around them. */
  outOfOrder: number;
  examples: { row: number; was: string; becomes: string }[];
  /** Every change, for applying and for the change log. */
  changes: { row: number; was: string; to: Date }[];
}

interface Parts { row: number; text: string; a: number; b: number; y: number; h: number; mi: number; s: number }

function parse(text: string, row: number): Parts | null {
  const m = TEXT_DATE.exec(text.trim());
  if (!m) return null;
  return { row, text, a: +m[1], b: +m[2], y: +m[3], h: m[4] ? +m[4] : 0, mi: m[5] ? +m[5] : 0, s: m[6] ? +m[6] : 0 };
}

function build(p: Parts, reading: Reading): Date | null {
  const d = reading === 'month-first' ? p.b : p.a, mo = reading === 'month-first' ? p.a : p.b;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || p.h > 23 || p.mi > 59 || p.s > 59 || p.y < 1900) return null;
  const t = new Date(p.y, mo - 1, d, p.h, p.mi, p.s);
  return t.getMonth() === mo - 1 && t.getDate() === d ? t : null;
}

function timestampCols(tab: Tab): number[] {
  const head = tab.rows[0] || [];
  const out: number[] = [];
  for (let c = 1; c <= head.length; c++) {
    if (/^\s*timestamp\s*$/i.test(String(head[c - 1] ?? '')) && !tab.isComputed(2, c)) out.push(c);
  }
  return out;
}

/** What the repair would do in one workbook. Changes nothing. */
export function planTextDates(wb: Workbook, book: string): TextDateColumn[] {
  const out: TextDateColumn[] = [];
  for (const tab of wb.tabsOf(book)) {
    for (const col of timestampCols(tab)) {
      const parts: Parts[] = [];
      let notDates = 0;
      for (let r = 2; r <= tab.rows.length; r++) {
        const v = tab.get(r, col);
        if (typeof v !== 'string' || !v.trim()) continue;
        const p = parse(v, r);
        if (p) parts.push(p); else notDates++;
      }
      if (!parts.length) continue;

      const entry: TextDateColumn = {
        tab: tab.name, column: String((tab.rows[0] || [])[col - 1]).trim(),
        found: parts.length, reading: null, fix: 0, eitherWay: 0, outOfOrder: 0, examples: [], changes: []
      };
      out.push(entry);
      const dayFirst = parts.some((p) => p.a > 12 && p.b <= 12);
      const monthFirst = parts.some((p) => p.b > 12 && p.a <= 12);
      if (dayFirst && monthFirst) {
        entry.problem = 'Some of these are written day first and some month first, so none can be read safely. Correct them by hand in Raw data.';
        continue;
      }
      if (!dayFirst && !monthFirst) {
        entry.problem = 'Every one of these reads both ways (day and month both 12 or under), so which month they belong to cannot be told. Correct them by hand in Raw data.';
        continue;
      }
      const reading: Reading = monthFirst ? 'month-first' : 'day-first';
      entry.reading = reading;
      const bad: string[] = [];
      for (const p of parts) {
        const to = build(p, reading);
        if (!to) { bad.push('row ' + p.row + ' "' + p.text + '"'); continue; }
        entry.changes.push({ row: p.row, was: p.text, to });
      }
      if (bad.length || notDates) {
        entry.problem = [
          bad.length ? bad.length + (bad.length === 1 ? ' cannot be a real date that way round and is' : ' cannot be real dates that way round and are') + ' left as they are (' + bad.slice(0, 3).join(', ') + (bad.length > 3 ? ', …' : '') + ')' : '',
          notDates ? notDates + (notDates === 1 ? ' other text value that is not a date is' : ' other text values that are not dates are') + ' left as they are' : ''
        ].filter(Boolean).join('; ') + '.';
      }
      entry.fix = entry.changes.length;
      entry.eitherWay = entry.changes.filter((c) => eitherWay(c.was)).length;

      /* Sanity check against the rows around each one, which are in time order. */
      const at = new Map<number, number>();
      for (let r = 2; r <= tab.rows.length; r++) {
        const v = tab.get(r, col);
        if (v instanceof Date) at.set(r, v.getTime());
      }
      for (const c of entry.changes) at.set(c.row, c.to.getTime());
      const rows = [...at.keys()].sort((x, y) => x - y);
      const pos = new Map(rows.map((r, i) => [r, i]));
      for (const c of entry.changes) {
        const i = pos.get(c.row)!, t = c.to.getTime();
        const prev = i > 0 ? at.get(rows[i - 1])! : -Infinity;
        const next = i < rows.length - 1 ? at.get(rows[i + 1])! : Infinity;
        if (t < prev - SLACK_MS || t > next + SLACK_MS) entry.outOfOrder++;
      }

      /* Examples of both kinds: ones that can only be read this way, and ones
         that read either way (those are the ones misplaced without a trace). */
      const plain = entry.changes.filter((c) => !eitherWay(c.was));
      const either = entry.changes.filter((c) => eitherWay(c.was));
      const half = EXAMPLES / 2;
      entry.examples = plain.slice(0, half + Math.max(0, half - either.length))
        .concat(either.slice(0, half + Math.max(0, half - plain.length)))
        .sort((x, y) => x.row - y.row)
        .map((c) => ({ row: c.row, was: c.was, becomes: formatDate(c.to, SHOWN) }));
    }
  }
  return out;
}

/** Day and month are both 12 or under: the text alone does not say which is which. */
function eitherWay(text: string): boolean {
  const p = parse(text, 0);
  return !!p && p.a <= 12 && p.b <= 12;
}

/** Write the dates. Returns how many cells changed. */
export function applyTextDates(wb: Workbook, book: string, plan: TextDateColumn[], tsFormat: string): number {
  let n = 0;
  for (const col of plan) {
    if (!col.reading || !col.changes.length) continue;
    const tab = wb.tab(col.tab, book);
    if (!tab) continue;
    const c = timestampCols(tab).find((x) => String((tab.rows[0] || [])[x - 1]).trim() === col.column);
    if (!c) continue;
    for (const ch of col.changes) {
      const now: Cell = tab.get(ch.row, c);
      if (now !== ch.was) continue;                 // changed since the preview: leave it
      tab.set(ch.row, c, ch.to, tsFormat);
      n++;
    }
  }
  return n;
}
