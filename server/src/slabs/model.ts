/**
 * What is known about every slab, worked out from the tabs.
 *
 * Nothing here is stored: a slab's design, grade and whereabouts are read
 * from the forms' own tabs each time (and remembered until one of those tabs
 * changes), so the stickers, the scanners, repolish and the stock check can
 * never disagree with the forms about a slab.
 *
 *   design, size        Batching Form
 *   grade               the LATEST of Q.C. Final Form and Repolish QC Form
 *   dispatched          a row on Dispatch Form
 *   in repolish         sent in (Repolish In) more times than graded again
 *                       (Repolish QC Form)
 *   in stock            graded, not dispatched, not in repolish
 */
import type { Tab } from '../store/workbook.js';
import type { Cell } from '../store/values.js';

export const TABS = {
  batching: 'Batching Form',
  qc: 'Q.C. Final Form',
  dispatch: 'Dispatch Form',
  repolishIn: 'Repolish In',
  repolishQc: 'Repolish QC Form',
  prints: 'Sticker Prints',
  sessions: 'Scan Sessions',
  stockChecks: 'Stock Checks',
  stockResults: 'Stock Check Results'
};

export interface SlabInfo {
  slab: string;
  /** Has a Batching entry (or a grade): a real slab number. */
  known: boolean;
  design: string;
  size: string;
  thickness: string;
  qcGrade: string;
  qcAt: number;
  /** Repolish QC entries so far. */
  rounds: number;
  grade: string;
  gradeAt: number;
  gradeFrom: 'qc' | 'repolish' | '';
  dispatched: { ref: string; at: number; grade: string } | null;
  /** Waiting in repolish since `since`, for round number `round`. */
  repolish: { since: number; round: number } | null;
}

export type SlabStatus = 'unknown' | 'ungraded' | 'stock' | 'repolish' | 'dispatched';

export function statusOf(s: SlabInfo | null | undefined): SlabStatus {
  if (!s || !s.known) return 'unknown';
  if (s.dispatched) return 'dispatched';
  if (s.repolish) return 'repolish';
  if (!s.grade) return 'ungraded';
  return 'stock';
}

export const STATUS_WORDS: Record<SlabStatus, string> = {
  unknown: 'Unknown number', ungraded: 'Not graded yet', stock: 'In stock', repolish: 'In repolish', dispatched: 'Dispatched'
};

/** "A26L16001" from whatever was typed, scanned or stored. */
export function slabKey(v: unknown): string {
  return String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toUpperCase();
}

/** What a slab number looks like: line letter, year, month letter, day, running number. */
export function looksLikeSlab(v: string): boolean { return /^[A-Z]\d{2}[A-Z]\d{2}\d{3,4}$/.test(v); }

/** "LQS - 3600*2080*36" -> "36": the last number in the size. */
export function thicknessOf(size: unknown): string {
  const m = /(\d+(?:\.\d+)?)\s*(?:mm)?\s*$/i.exec(String(size === null || size === undefined ? '' : size).trim());
  return m ? m[1] : '';
}

const norm = (v: unknown) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim().toLowerCase();
const text = (v: Cell | undefined) => (v === null || v === undefined ? '' : v instanceof Date ? '' : String(v).trim());
const when = (v: Cell | undefined) => (v instanceof Date ? v.getTime() : 0);

/** 0-based column of the first of `names` found in the header row, else `fallback`. */
export function findCol(tab: Tab | null, names: string[], fallback = -1): number {
  const head = (tab && tab.rows[0]) || [];
  for (const n of names) {
    const want = norm(n);
    for (let c = 0; c < head.length; c++) if (norm(head[c]) === want) return c;
  }
  return fallback;
}

export interface SourceTabs {
  batching: Tab | null; qc: Tab | null; dispatch: Tab | null; repolishIn: Tab | null; repolishQc: Tab | null;
}

export const HEADERS = {
  slab: ['Slab Number', 'Slab number', 'Slab No.'],
  time: ['Timestamp', 'Time Stamp', 'Date', 'Date & Time', 'Date and Time', 'Submitted At'],
  grade: ['Material Final Grade', 'Grade'],
  outGrade: ['Dispatched Grade', 'Grade'],
  container: ['Container No.', 'Container/Truck No', 'Container Number']
};

export class SlabIndex {
  private map = new Map<string, SlabInfo>();
  /** Slab numbers in the order they were first batched or graded. */
  order: string[] = [];

  get(slab: unknown): SlabInfo | null { return this.map.get(slabKey(slab)) || null; }
  all(): SlabInfo[] { return this.order.map((s) => this.map.get(s)!); }
  get size(): number { return this.order.length; }

  private need(slab: string): SlabInfo {
    let s = this.map.get(slab);
    if (!s) {
      s = { slab, known: false, design: '', size: '', thickness: '', qcGrade: '', qcAt: 0, rounds: 0,
            grade: '', gradeAt: 0, gradeFrom: '', dispatched: null, repolish: null };
      this.map.set(slab, s);
      this.order.push(slab);
    }
    return s;
  }

  static build(t: SourceTabs): SlabIndex {
    const ix = new SlabIndex();
    const rowsOf = (tab: Tab | null) => (tab ? tab.rows : []);

    /* Batching: the slab is in "Slab Number (A)" or "(B)" — the combined
       column is a formula the store works out, so it is not relied on. */
    if (t.batching) {
      const cA = findCol(t.batching, ['Slab Number (A)'], 25), cB = findCol(t.batching, ['Slab Number (B)'], 26);
      const cC = findCol(t.batching, ['Slab Numbers'], 2);
      const cDesign = findCol(t.batching, ['Design code'], 3), cSize = findCol(t.batching, ['Size'], 4);
      const rows = rowsOf(t.batching);
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const slab = slabKey(text(row[cA]) || text(row[cB]) || text(row[cC]));
        if (!slab) continue;
        const s = ix.need(slab);
        s.known = true;
        s.design = text(row[cDesign]) || s.design;
        s.size = text(row[cSize]) || s.size;
        s.thickness = thicknessOf(s.size);
      }
    }

    /* Q.C. Final: a later row for the same slab overrules an earlier one. */
    if (t.qc) {
      const cSlab = findCol(t.qc, HEADERS.slab, 0), cGrade = findCol(t.qc, HEADERS.grade, 4), cTime = findCol(t.qc, HEADERS.time, 1);
      const rows = rowsOf(t.qc);
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const slab = slabKey(text(row[cSlab]));
        if (!slab) continue;
        const s = ix.need(slab);
        s.known = true;
        s.qcGrade = text(row[cGrade]);
        s.qcAt = when(row[cTime]);
      }
    }

    /* Repolish: every time in, every time graded again. */
    const ins = new Map<string, number[]>();
    if (t.repolishIn) {
      const cSlab = findCol(t.repolishIn, HEADERS.slab, 2), cTime = findCol(t.repolishIn, HEADERS.time, 0);
      const rows = rowsOf(t.repolishIn);
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const slab = slabKey(text(row[cSlab]));
        if (!slab) continue;
        if (!ins.has(slab)) ins.set(slab, []);
        ins.get(slab)!.push(when(row[cTime]));
      }
    }
    const again = new Map<string, { grade: string; at: number }[]>();
    if (t.repolishQc) {
      const cSlab = findCol(t.repolishQc, HEADERS.slab, 0), cGrade = findCol(t.repolishQc, HEADERS.grade, 4), cTime = findCol(t.repolishQc, HEADERS.time, 1);
      const rows = rowsOf(t.repolishQc);
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        if (!row) continue;
        const slab = slabKey(text(row[cSlab]));
        if (!slab) continue;
        if (!again.has(slab)) again.set(slab, []);
        again.get(slab)!.push({ grade: text(row[cGrade]), at: when(row[cTime]) });
      }
    }

    if (t.dispatch) {
      const cSlab = findCol(t.dispatch, HEADERS.slab), cGrade = findCol(t.dispatch, HEADERS.outGrade);
      const cRef = findCol(t.dispatch, HEADERS.container), cTime = findCol(t.dispatch, HEADERS.time);
      const rows = rowsOf(t.dispatch);
      if (cSlab !== -1) {
        for (let r = 1; r < rows.length; r++) {
          const row = rows[r];
          if (!row) continue;
          const slab = slabKey(text(row[cSlab]));
          if (!slab) continue;
          const s = ix.need(slab);
          s.dispatched = { ref: text(row[cRef]), at: when(row[cTime]), grade: text(row[cGrade]) };
        }
      }
    }

    for (const s of ix.map.values()) {
      const rq = again.get(s.slab) || [], inn = ins.get(s.slab) || [];
      s.rounds = rq.length;
      const last = rq.length ? rq[rq.length - 1] : null;
      /* The latest of the two gradings; a repolish grading with no usable
         time still counts as the later one — it cannot have come first. */
      if (last && (last.at >= s.qcAt || !last.at)) { s.grade = last.grade; s.gradeAt = last.at; s.gradeFrom = 'repolish'; }
      else if (s.qcGrade) { s.grade = s.qcGrade; s.gradeAt = s.qcAt; s.gradeFrom = 'qc'; }
      if (inn.length > rq.length) s.repolish = { since: inn[inn.length - 1], round: rq.length + 1 };
      if (rq.length || inn.length) s.known = true;
    }
    return ix;
  }
}

/** One index per set of tab versions: rebuilt only when one of the tabs has changed. */
export class IndexCache {
  private key = '';
  private ix: SlabIndex | null = null;
  constructor(private source: () => SourceTabs) {}
  get(): SlabIndex {
    const t = this.source();
    const key = [t.batching, t.qc, t.dispatch, t.repolishIn, t.repolishQc]
      .map((x) => (x ? (x.id === null ? 'n' : x.id) + ':' + x.version + ':' + x.rows.length : '-')).join('|');
    if (!this.ix || key !== this.key) { this.ix = SlabIndex.build(t); this.key = key; }
    return this.ix;
  }
}
