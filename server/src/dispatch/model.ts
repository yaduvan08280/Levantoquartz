/**
 * Every slab as the Dispatch app sees it, read from the forms' own tabs:
 * graded or not, gone out or not, waiting for repolish or not. The rules are
 * the forms' (FormsLists.gs, FormsRepolish.gs): the latest Q.C. row is the
 * slab's grade, and a slab on the Dispatch Form has gone.
 */
import { rt, wb } from '../app.js';
import type { Tab } from '../store/workbook.js';
import { col, isoDay, readSlabs, tabBy, toDate } from '../reports/data.js';

export type Status = 'stock' | 'repolish' | 'dispatched' | 'noqc';
export interface Item {
  slab: string; design: string; designName: string; size: string; status: Status;
  /** The latest inspection's answer, and when it was made (IST day). */
  grade: string; qcAt: Date | null; qcDay: string; qcBy: string; qcRows: number; qcRow: number;
  defects: string; remark: string;
  /** Marked Repolish Required, and scanned back in since. */
  ready: boolean;
  container: string; dispatchedAt: Date | null;
}

/** A slab number as compared: capitals, no spaces (a scanner or a hand may add either). */
export const slabKey = (v: unknown): string => String(v === null || v === undefined ? '' : v).replace(/\s+/g, '').toUpperCase();
const text = (t: Tab, r: number, c: number) => (c ? String(t.get(r, c) ?? '').trim() : '');

const QC = /^q\.?\s*c\.?\s*final form$/i, OUT = /^dispatch form$/i, BATCH = /^batching form$/i;
const REPOLISH_TAB = () => String((rt.global('FORMS_REPOLISH') || {}).tab || 'Repolish Scans');

let memo: { sig: string; at: number; map: Map<string, Item> } | null = null;

/** All slabs by number. Kept until one of the tabs changes: a scan must not re-read twelve thousand rows. */
export function items(): Map<string, Item> {
  const qt = tabBy(QC), dt = tabBy(OUT), bt = tabBy(BATCH), rs = wb.rawTab(REPOLISH_TAB());
  const sig = [bt, qt, dt, rs].map((t) => (t ? t.version + '.' + t.structVersion + '.' + t.rows.length : '-')).join('|') + '|' + wb.loadedAt;
  if (memo && memo.sig === sig && Date.now() - memo.at < 60_000) return memo.map;   // a design renamed under Masters shows within a minute

  const map = new Map<string, Item>();
  const blank = (slab: string): Item => ({ slab, design: '', designName: '', size: '', status: 'noqc', grade: '', qcAt: null, qcDay: '', qcBy: '',
    qcRows: 0, qcRow: 0, defects: '', remark: '', ready: false, container: '', dispatchedAt: null });
  for (const s of readSlabs()) {
    map.set(slabKey(s.slab), { ...blank(s.slab.toUpperCase()), design: s.design, designName: s.designName, size: s.size });
  }
  const at = (slab: string): Item => {
    const k = slabKey(slab);
    let it = map.get(k);
    if (!it) { it = blank(slab.toUpperCase()); map.set(k, it); }   // graded before batching was recorded here
    return it;
  };
  if (qt) {
    const cS = col(qt, /^slab number$/i) || 1, cT = col(qt, /^time\s*stamp$/i), cG = col(qt, /final\s*grade/i) || col(qt, /grade/i);
    const cW = col(qt, /^(email address|email|username|entered by)$/i), cD = col(qt, /^defects$/i), cR = col(qt, /^remarks?$/i);
    for (let r = 2; r <= qt.rows.length; r++) {
      const slab = text(qt, r, cS);
      if (!slab) continue;
      const it = at(slab);
      it.qcRows++; it.qcRow = r; it.status = 'stock';
      it.grade = text(qt, r, cG);
      it.qcAt = cT ? toDate(qt.get(r, cT)) : null;
      it.qcDay = it.qcAt ? isoDay(it.qcAt) : '';
      it.qcBy = text(qt, r, cW).split('@')[0];
      it.defects = text(qt, r, cD); it.remark = text(qt, r, cR);
    }
  }
  rt.refresh();                                      // the map below is worked out once per call of the logic
  const rep = rt.call('fRepolishMap_', []) as Record<string, { ready: boolean }>;
  for (const k of Object.keys(rep)) { const it = map.get(slabKey(k)); if (it) { it.status = 'repolish'; it.ready = rep[k].ready; } }
  if (dt) {
    const cS = col(dt, /^slab\s*(number|no\.?)$/i), cT = col(dt, /^time\s*stamp$/i), cC = col(dt, /^container/i);
    if (cS) for (let r = 2; r <= dt.rows.length; r++) {
      const slab = text(dt, r, cS);
      if (!slab) continue;
      const it = at(slab);
      it.status = 'dispatched'; it.container = text(dt, r, cC); it.dispatchedAt = cT ? toDate(dt.get(r, cT)) : null;
    }
  }
  memo = { sig, at: Date.now(), map };
  return map;
}

export const find = (slab: unknown): Item | null => items().get(slabKey(slab)) || null;
/** Standing in the plant by the records: graded, or waiting for repolish, and not gone out. */
export const inStock = (it: Item) => it.status === 'stock' || it.status === 'repolish';

/** The grades the Dispatch form offers (Masters may have changed them). */
export const dispatchGrades = (): string[] => ((rt.global('FOPT') || {}).DISPATCH_GRADE || []).map(String);
