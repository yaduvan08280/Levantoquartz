/**
 * The bag ledger: every bag the Bag Form has received, with what the Batching
 * Form has drawn from it. The same join, the same tolerance and the same four
 * states as the dashboard's Material > Bags page (legacy-dashboard/
 * Dashboard.html, "BAG LEDGER"), so a figure the chatbot gives is the figure
 * the dashboard shows.
 *
 *   Bag Form       one row per bag: when, material (Grit / Filler), supplier
 *                  code, bag number, weight
 *   Batching Form  six slots a row (GA1 GA2 GB1 FA1 FA2 FB1), each a bag
 *                  number, its supplier and the kilos drawn
 *
 * A draw belongs to the bag with the same material, number and supplier (the
 * number alone when the batching row left the supplier blank). Bag numbers are
 * used again, so it goes to the LATEST such bag that had already arrived when
 * the material was drawn. A draw that names no bag in the Bag Form is an
 * orphan: counted apart, never added to a bag.
 */
import type { Tab } from '../store/workbook.js';
import { tabBy, toDate, shiftOf } from './data.js';

export type BagState = 'unused' | 'partial' | 'full' | 'over';
export const BAG_STATE_LABEL: Record<BagState, string> = { unused: 'Unused', partial: 'Partially consumed', full: 'Fully consumed', over: 'Extra consumed' };
export interface Bag {
  no: string; supplier: string; material: string; kg: number;
  ts: Date | null; day: string; shift: string;
  used: number; left: number; draws: number;
  /** Used as a share of the bag's weight, in percent. */
  usedPct: number;
  state: BagState;
  /** The first and last production day material was drawn from it, and every such day. */
  firstDraw: string; lastDraw: string; drawDays: string[];
}
export interface Draw { no: string; supplier: string; material: string; slot: string; kg: number; ts: Date | null; day: string; slab: string }

const norm = (h: unknown) => String(h == null ? '' : h).replace(/\s+/g, ' ').trim();
const num = (v: unknown): number | null => {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : null;
};
const bagNo = (v: unknown) => String(v == null ? '' : v).replace(/[^0-9]/g, '');
const bagSup = (v: unknown) => String(v == null ? '' : v).trim().toUpperCase();
function head(t: Tab, re: RegExp): number {
  const h = t.rows[0] || [];
  for (let c = 0; c < h.length; c++) if (re.test(norm(h[c]))) return c + 1;
  return 0;
}
/** Half a kilo, or 0.05% of the bag: closer to zero than that is finished, not over or under. */
const tolerance = (kg: number) => Math.max(0.5, Math.abs(kg || 0) * 0.0005);

const SLOTS = [['Grit', 'GA1'], ['Grit', 'GA2'], ['Grit', 'GB1'], ['Filler', 'FA1'], ['Filler', 'FA2'], ['Filler', 'FB1']] as const;
/* The three columns of each slot. Bag-number headers are not named alike ("G Bag
   Number (GA1)" keeps the G, "G Bag Number (B1)" drops it), so the material
   letter is stripped from both sides before they are compared. */
function slotCols(t: Tab) {
  const h = (t.rows[0] || []).map(norm);
  return SLOTS.map(([material, code]) => {
    const L = material === 'Grit' ? 'G' : 'F', want = code.slice(1);
    const bag = h.findIndex((x) => {
      if (!new RegExp('^' + L + '\\s*bag\\s*number', 'i').test(x)) return false;
      const m = /\(([^)]*)\)/.exec(x);
      return !!m && m[1].replace(/\s+/g, '').replace(new RegExp('^' + L, 'i'), '').toUpperCase() === want;
    }) + 1;
    return { material, code, bag, qty: head(t, new RegExp('^' + code + '\\b[\\s\\S]*quantity', 'i')), sup: head(t, new RegExp('^' + code + '\\b[\\s\\S]*supplier', 'i')) };
  });
}

export interface Ledger { bags: Bag[]; orphans: Draw[] }
export function bagLedger(): Ledger {
  const bt = tabBy(/^bag\s*form$/i), ft = tabBy(/^batching\s*form$/i);
  const bags: (Bag & { list: Draw[] })[] = [];
  if (bt) {
    const cTs = head(bt, /^time\s*stamp$/i), cMat = head(bt, /^material$/i), cSup = head(bt, /^supplier\s*code$/i), cNo = head(bt, /^bag\s*number$/i), cWt = head(bt, /^weight$/i);
    if (cNo && cWt) for (let r = 2; r <= bt.rows.length; r++) {
      const no = bagNo(bt.display(r, cNo));
      const kg = num(bt.get(r, cWt));
      if (!no || kg == null || kg <= 0) continue;
      const ts = cTs ? toDate(bt.get(r, cTs)) : null;
      const sh = ts ? shiftOf(ts) : null;
      const mat = cMat ? String(bt.get(r, cMat) || '').trim() : '';
      bags.push({ no, supplier: cSup ? bagSup(bt.get(r, cSup)) : '', material: /fill/i.test(mat) ? 'Filler' : /grit/i.test(mat) ? 'Grit' : mat || 'Grit',
        kg, ts, day: sh ? sh.day : '', shift: sh ? sh.shift : '', used: 0, left: kg, draws: 0, usedPct: 0, state: 'unused', firstDraw: '', lastDraw: '', drawDays: [], list: [] });
    }
  }
  const time = (d: Date | null) => (d ? d.getTime() : 0);
  bags.sort((a, b) => time(a.ts) - time(b.ts));

  const draws: Draw[] = [];
  if (ft) {
    const cTs = head(ft, /^time\s*stamp$/i);
    const slabCols = (ft.rows[0] || []).map((x, i) => (/slab\s*(number|no\.?)/i.test(norm(x)) ? i + 1 : 0)).filter(Boolean);
    const slots = slotCols(ft).filter((s) => s.bag && s.qty);
    for (let r = 2; r <= ft.rows.length; r++) {
      let ts: Date | null | undefined;
      for (const s of slots) {
        const no = bagNo(ft.display(r, s.bag));
        if (!no) continue;
        const kg = num(ft.get(r, s.qty));
        if (kg == null || kg <= 0) continue;
        if (ts === undefined) ts = cTs ? toDate(ft.get(r, cTs)) : null;
        let slab = '';
        for (const c of slabCols) { slab = String(ft.get(r, c) || '').trim(); if (slab) break; }
        draws.push({ no, supplier: s.sup ? bagSup(ft.get(r, s.sup)) : '', material: s.material, slot: s.code, kg, ts: ts || null, day: ts ? shiftOf(ts).day : '', slab });
      }
    }
  }
  draws.sort((a, b) => time(a.ts) - time(b.ts));

  const byNo = new Map<string, (Bag & { list: Draw[] })[]>();
  for (const b of bags) { const l = byNo.get(b.no); if (l) l.push(b); else byNo.set(b.no, [b]); }
  const orphans: Draw[] = [];
  for (const d of draws) {
    const list = byNo.get(d.no) || [];
    const exact = list.filter((b) => b.material === d.material && (!d.supplier || b.supplier === d.supplier));
    const pool = exact.length ? exact : list.filter((b) => b.material === d.material);
    if (!pool.length) { orphans.push(d); continue; }
    let hit = null as (typeof pool)[number] | null;
    for (let i = pool.length - 1; i >= 0; i--) if (!d.ts || !pool[i].ts || pool[i].ts! <= d.ts) { hit = pool[i]; break; }
    if (!hit) hit = pool[0];                    // drawn before the bag was logged
    hit.list.push(d); hit.used += d.kg;
  }
  for (const b of bags) {
    b.draws = b.list.length;
    b.left = b.kg - b.used;
    const zeroish = Math.abs(b.left) <= tolerance(b.kg);
    if (zeroish) b.left = 0;
    b.state = b.used <= 0 ? 'unused' : zeroish ? 'full' : b.left < 0 ? 'over' : 'partial';
    b.usedPct = b.kg ? b.used / b.kg * 100 : 0;
    const days = [...new Set(b.list.map((d) => d.day).filter(Boolean))].sort();
    b.firstDraw = days[0] || ''; b.lastDraw = days[days.length - 1] || ''; b.drawDays = days;
  }
  return { bags: bags.map(({ list: _list, ...b }) => b), orphans };
}
