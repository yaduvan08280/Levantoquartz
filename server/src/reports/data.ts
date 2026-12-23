/**
 * The facts every Telegram report is built from, read straight off the tabs.
 *
 *   A slab is produced on the shift day of its Batching row, and "polished" on
 *   the shift day of its Q.C. Final row: Q.C. is the last step, so a slab with
 *   a final grade has been through polishing. When a slab has more than one
 *   Q.C. row the latest one counts, as a re-entry is a correction.
 *
 *   Shifts are the plant's: Day 08:00–20:00, Night 20:00–08:00, and a night
 *   belongs to the day it started on (03:00 on the 22nd is the 21st's night),
 *   exactly as the dashboard counts them.
 *
 *   Grades: only A, B and C are reported. A#, B#, C#, Sample and E are left
 *   out of every count and percentage, and a slab with one of them is not
 *   "pending" either: it has had its Q.C.
 */
import { rt, wb } from '../app.js';
import type { Cell } from '../store/values.js';
import type { Tab } from '../store/workbook.js';

export type Shift = 'Day' | 'Night';
export type Grade = 'A' | 'B' | 'C';

export interface QcRow { ts: Date; day: string; shift: Shift; grade: string; abc: Grade | null }
/** A Dispatch Form row: one per slab, written when its container goes out. */
export interface DispatchRow { ts: Date | null; day: string; container: string; grade: string }
export interface Slab {
  slab: string;
  ts: Date;                 // batching time
  day: string;              // production shift day, yyyy-mm-dd
  shift: Shift;
  design: string;           // the code as batched, upper case
  designName: string;
  size: string;
  qc: QcRow | null;
  dispatch: DispatchRow | null;
}

const norm = (h: unknown) => String(h == null ? '' : h).replace(/\s+/g, ' ').trim();

/** A tab's header row as a lookup: the first column whose name matches. */
export function col(tab: Tab | null, re: RegExp): number {
  if (!tab) return 0;
  const head = tab.rows[0] || [];
  for (let c = 0; c < head.length; c++) if (re.test(norm(head[c]))) return c + 1;
  return 0;
}
export function cols(tab: Tab | null, re: RegExp): number[] {
  if (!tab) return [];
  const head = tab.rows[0] || [], out: number[] = [];
  for (let c = 0; c < head.length; c++) if (re.test(norm(head[c]))) out.push(c + 1);
  return out;
}
export function tabBy(re: RegExp): Tab | null {
  return wb.tabsOf('newbase').find((t) => re.test(norm(t.name))) || null;
}

/** A Timestamp cell as a date: a real date, or text written either way round. */
export function toDate(v: Cell): Date | null {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) {
    let d = +m[1], mo = +m[2];
    if (mo > 12 && d <= 12) [d, mo] = [mo, d];          // month-first text: 9/13/2026
    const t = new Date(+m[3], mo - 1, d, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    return isNaN(t.getTime()) ? null : t;
  }
  const t = new Date(s);
  return isNaN(t.getTime()) ? null : t;
}

export function isoDay(d: Date): string {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return isoDay(new Date(y, m - 1, d + n));
}
/**
 * A day as people and saved reports name it, as a shift day: "today",
 * "yesterday", "2026-12-21", and the relative ones a saved or scheduled report
 * needs so it stays current each time it runs: "today-7" (7 days back),
 * "this_week_start" / "last_week_start" / "last_week_end" (weeks start on
 * Monday), "this_month_start" / "last_month_start" / "last_month_end",
 * "this_year_start".
 */
export function resolveDay(v: unknown, today = currentShiftDay()): string {
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/[\s-]+(?=[a-z])/g, '_');
  if (!s || s === 'today') return today;
  if (s === 'yesterday') return addDays(today, -1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const rel = /^today\s*([+-])\s*(\d{1,4})$/.exec(s);
  if (rel) return addDays(today, (rel[1] === '-' ? -1 : 1) * Number(rel[2]));
  const [y, m, d] = today.split('-').map(Number);
  const dow = (new Date(y, m - 1, d).getDay() + 6) % 7;          // Monday = 0
  switch (s) {
    case 'this_week_start': return addDays(today, -dow);
    case 'last_week_start': return addDays(today, -dow - 7);
    case 'last_week_end': return addDays(today, -dow - 1);
    case 'this_month_start': return isoDay(new Date(y, m - 1, 1));
    case 'last_month_start': return isoDay(new Date(y, m - 2, 1));
    case 'last_month_end': return isoDay(new Date(y, m - 1, 0));
    case 'this_year_start': return isoDay(new Date(y, 0, 1));
  }
  throw new Error('Give a day as YYYY-MM-DD, "today", "yesterday", "today-7", or one of this_week_start, last_week_start, last_week_end, this_month_start, last_month_start, last_month_end, this_year_start.');
}
/** Whether a day is written relative to today (so a saved report moves with the calendar). */
export const isRelativeDay = (v: unknown) => !/^\d{4}-\d{2}-\d{2}$/.test(String(v || '').trim());
/** The Monday of a day's week. */
export function weekStart(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return addDays(day, -((new Date(y, m - 1, d).getDay() + 6) % 7));
}
export function shiftOf(d: Date): { day: string; shift: Shift } {
  const h = d.getHours();
  if (h >= 8 && h < 20) return { day: isoDay(d), shift: 'Day' };
  if (h >= 20) return { day: isoDay(d), shift: 'Night' };
  return { day: isoDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1)), shift: 'Night' };
}
/** The shift day that is running now: before 08:00 it is still yesterday's night. */
export function currentShiftDay(now = new Date()): string { return shiftOf(now).day; }

export function abcOf(grade: string): Grade | null {
  const g = grade.trim().toUpperCase();
  return g === 'A' || g === 'B' || g === 'C' ? g : null;
}

/* "LQ-241 Y" -> "LQ-241"; "lq - 009" -> "LQ-9" — the dashboard's own key. */
function designKey(v: string): string {
  const m = /([A-Za-z]{2,5})\s*-\s*(\d{1,4})/.exec(v);
  return m ? m[1].toUpperCase() + '-' + parseInt(m[2], 10) : v.trim().toUpperCase();
}
export function designName(code: string): string {
  if (!code) return '(no design)';
  const names: Record<string, string> = (rt.has('doGet') && rt.global('DESIGN_NAMES')) || {};
  return names[designKey(code)] || names[code] || code;
}

/** Every batched slab, with its latest Q.C. row. */
export function readSlabs(): Slab[] {
  const bt = tabBy(/^batching form$/i), qt = tabBy(/^q\.?\s*c\.?\s*final form$/i);
  const out: Slab[] = [];
  if (!bt) return out;
  const bTs = col(bt, /^time\s*stamp$/i), bSlabs = cols(bt, /^slab number \([ab]\)$/i);
  const bDesign = col(bt, /^design\s*code$/i), bSize = col(bt, /^size$/i);

  const qc = new Map<string, QcRow>();
  if (qt) {
    const qTs = col(qt, /^time\s*stamp$/i), qSlab = col(qt, /^slab number$/i);
    const qGrade = col(qt, /final\s*grade/i) || col(qt, /grade/i);
    for (let r = 2; r <= qt.rows.length; r++) {
      const slab = String(qt.get(r, qSlab) || '').trim().toUpperCase();
      const ts = toDate(qt.get(r, qTs));
      if (!slab || !ts) continue;
      const was = qc.get(slab);
      if (was && was.ts > ts) continue;
      const grade = String(qt.get(r, qGrade) || '').trim();
      qc.set(slab, { ts, ...shiftOf(ts), grade, abc: abcOf(grade) });
    }
  }

  /* Dispatch: the Dispatch Form tab, a row per slab (FORMS_DISPATCH in the forms logic). */
  const dispatched = new Map<string, DispatchRow>();
  const dt = tabBy(/^dispatch form$/i);
  if (dt) {
    const dSlab = col(dt, /^slab\s*(number|no\.?)$/i), dTs = col(dt, /^time\s*stamp$/i);
    const dCont = col(dt, /^container/i), dGrade = col(dt, /^dispatched\s*grade$/i) || col(dt, /^grade$/i);
    if (dSlab) for (let r = 2; r <= dt.rows.length; r++) {
      const slab = String(dt.get(r, dSlab) || '').trim().toUpperCase();
      if (!slab) continue;
      const ts = dTs ? toDate(dt.get(r, dTs)) : null;
      dispatched.set(slab, { ts, day: ts ? shiftOf(ts).day : '', container: String(dCont ? dt.get(r, dCont) || '' : '').trim(),
        grade: String(dGrade ? dt.get(r, dGrade) || '' : '').trim() });
    }
  }

  /* A slab batched twice keeps its later row: a re-entry is a correction. */
  const by = new Map<string, Slab>();
  for (let r = 2; r <= bt.rows.length; r++) {
    let slab = '';
    for (const c of bSlabs) { slab = String(bt.get(r, c) || '').trim(); if (slab) break; }
    const ts = toDate(bt.get(r, bTs));
    if (!slab || !ts) continue;
    const design = String(bt.get(r, bDesign) || '').trim().toUpperCase();
    by.set(slab.toUpperCase(), {
      slab, ts, ...shiftOf(ts), design, designName: designName(design),
      size: String(bt.get(r, bSize) || '').trim(),
      qc: qc.get(slab.toUpperCase()) || null,
      dispatch: dispatched.get(slab.toUpperCase()) || null
    });
  }
  out.push(...by.values());
  out.sort((a, b) => a.ts.getTime() - b.ts.getTime());
  return out;
}
