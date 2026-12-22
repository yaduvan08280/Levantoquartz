/**
 * What each slab should have cost by its formula, against what it did.
 *
 * A line-for-line copy of the dashboard's Costing tab (legacy-dashboard/
 * Dashboard.html: costSlabs, costFormulas, formulaFor, lineCost, costSlab), so
 * the morning report and the Costing tab give the same rupees for the same
 * day. Prices come from the same place, the "Material Prices" tab, through the
 * dashboard's own readPrices_. Change one side and change the other.
 *
 *   formula   what the recipe called for, priced at the recipe's supplier codes
 *   full      what the line drew plus every logged extra, at the codes it used
 *   x[mat]    (used + extra used) − formula, in kg: negative when less went in
 */
import { rt, run } from '../app.js';
import type { Tab } from '../store/workbook.js';
import { col, cols, tabBy, toDate, shiftOf, designName, type Shift } from './data.js';

const WP_PER_TIO2 = 3;
const WP_TIO2 = 1 / WP_PER_TIO2, WP_RESIN = 1 - WP_TIO2;
const MATS = ['GRIT', 'FILLER', 'RESIN', 'WHITEPASTE', 'HARDENER', 'SILANE'] as const;
type Mat = typeof MATS[number];
type Line = { sup: string; kg: number };
type Lines = Record<Mat, Line[]>;

export interface CostedSlab {
  slab: string; ts: Date; day: string; shift: Shift; design: string; designName: string; size: string;
  hasFormula: boolean;
  formula: number;          // rupees
  full: number;             // rupees
  x: Record<Mat, number>;   // kg over (+) or under (−) the recipe
}

const code = (v: unknown) => String(v == null ? '' : v).trim().toUpperCase();
const sizeKey = (v: unknown) => String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase();
const num = (v: unknown) => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; };
const empty = (): Lines => ({ GRIT: [], FILLER: [], RESIN: [], WHITEPASTE: [], HARDENER: [], SILANE: [] });

function cell(t: Tab, r: number, c: number): unknown { return c ? t.get(r, c) : ''; }

/** "GRIT|QG4CV" -> price per kg, as the Costing tab last saved them. */
function prices(): (mat: string, sup: string) => number {
  let map: Record<string, number> = {};
  try { map = (rt.call('readPrices_', []) as any)?.prices || {}; } catch { /* no prices yet */ }
  return (mat, sup) => { const n = Number(map[mat.toUpperCase() + '|' + (sup ? code(sup) : '-')]); return isFinite(n) ? n : 0; };
}

const BAG_SLOTS = [
  { mat: 'GRIT', code: 'GA1' }, { mat: 'GRIT', code: 'GA2' }, { mat: 'GRIT', code: 'GB1' },
  { mat: 'FILLER', code: 'FA1' }, { mat: 'FILLER', code: 'FA2' }, { mat: 'FILLER', code: 'FB1' }
] as const;

interface Formula { ts: Date | null; name: string; qty: Record<Mat, number>; lines: Lines }

function formulas(): Map<string, Formula[]> {
  const t = tabBy(/^formula form$/i), by = new Map<string, Formula[]>();
  if (!t) return by;
  const c = {
    ts: col(t, /^time\s*stamp$/i), dname: col(t, /^design\s*name$/i), dcode: col(t, /^design\s*code$/i), size: col(t, /^size$/i),
    gsa: col(t, /^grit\s*supplier\s*code\s*\(a\s*body\)$/i), gqa: col(t, /^grit\s*quantity\s*\(a\s*body/i),
    fsa: col(t, /^filler\s*supplier\s*code\s*\(a\s*body\)$/i), fqa: col(t, /^filler\s*quantity\s*\(a\s*body/i),
    gsb: col(t, /^grit\s*supplier\s*code\s*\(b\s*body\)$/i), gqb: col(t, /^grit\s*quantity\s*\(b\s*body/i),
    fsb: col(t, /^filler\s*supplier\s*code\s*\(b\s*body\)$/i), fqb: col(t, /^filler\s*quantity\s*\(b\s*body/i),
    rsa: col(t, /^resin\s*supplier\s*code\s*\(a\s*body\)$/i), rqa: col(t, /^resin\s*quantity\s*\(a\s*body/i),
    rsb: col(t, /^resin\s*supplier\s*code\s*\(b\s*body\)$/i), rqb: col(t, /^resin\s*quantity\s*\(b\s*body/i),
    hs: col(t, /^hardener\s*supplier\s*code$/i), hq: col(t, /^hardener\s*quantity/i),
    tq: col(t, /^ti\s*0?o?2\s*quantity/i), sq: col(t, /^silane\s*quantity/i)
  };
  if (!c.dcode) return by;
  for (let r = 2; r <= t.rows.length; r++) {
    const dc = code(cell(t, r, c.dcode));
    if (!dc) continue;
    const n = (k: number) => num(cell(t, r, k)), s = (k: number) => code(cell(t, r, k));
    const key = dc + '\u0000' + sizeKey(cell(t, r, c.size));
    const list = by.get(key) || [];
    list.push({
      ts: c.ts ? toDate(t.get(r, c.ts)) : null,
      name: String(cell(t, r, c.dname) || '').trim(),
      qty: { GRIT: n(c.gqa) + n(c.gqb), FILLER: n(c.fqa) + n(c.fqb), RESIN: n(c.rqa) + n(c.rqb),
             WHITEPASTE: n(c.tq) * WP_PER_TIO2, HARDENER: n(c.hq), SILANE: n(c.sq) },
      lines: {
        GRIT: [{ sup: s(c.gsa), kg: n(c.gqa) }, { sup: s(c.gsb), kg: n(c.gqb) }],
        FILLER: [{ sup: s(c.fsa), kg: n(c.fqa) }, { sup: s(c.fsb), kg: n(c.fqb) }],
        RESIN: [{ sup: s(c.rsa), kg: n(c.rqa) }, { sup: s(c.rsb), kg: n(c.rqb) }],
        WHITEPASTE: [{ sup: s(c.rsa), kg: n(c.tq) * WP_PER_TIO2 }],
        HARDENER: [{ sup: s(c.hs), kg: n(c.hq) }],
        SILANE: [{ sup: '-', kg: n(c.sq) }]
      }
    });
    by.set(key, list);
  }
  for (const list of by.values()) list.sort((a, b) => (a.ts ? a.ts.getTime() : 0) - (b.ts ? b.ts.getTime() : 0));
  return by;
}

/** The recipe in force for this design at this size when the slab was batched. */
function formulaFor(all: Map<string, Formula[]>, dc: string, size: string, ts: Date): Formula | null {
  const list = all.get(code(dc) + '\u0000' + sizeKey(size)) || [];
  for (let i = list.length - 1; i >= 0; i--) if (!list[i].ts || list[i].ts! <= ts) return list[i];
  return null;
}

/** Every slab batched on these production days, costed. */
export function costDays(days: Set<string>): CostedSlab[] {
  const bt = tabBy(/^batching form$/i);
  if (!bt) return [];
  const price = prices();
  const wpRate = (sup: string) => WP_RESIN * price('RESIN', sup) + WP_TIO2 * price('TIO2', '-');
  const lineCost = (m: Mat, list: Line[]) => list.reduce((n, x) => n + x.kg * (m === 'WHITEPASTE' ? wpRate(x.sup) : price(m, x.sup)), 0);
  const kg = (list: Line[]) => list.reduce((n, x) => n + x.kg, 0);

  const head = (bt.rows[0] || []).map((h) => String(h == null ? '' : h).replace(/\s+/g, ' ').trim());
  const slots = BAG_SLOTS.map((s) => ({
    mat: s.mat as Mat,
    qty: head.findIndex((h) => new RegExp('^' + s.code + '\\b[\\s\\S]*quantity', 'i').test(h)) + 1,
    sup: head.findIndex((h) => new RegExp('^' + s.code + '\\b[\\s\\S]*supplier', 'i').test(h)) + 1
  }));
  const bTs = col(bt, /^time\s*stamp$/i), bSlabs = cols(bt, /slab\s*(number|no\.?)/i);
  const bDesign = col(bt, /^design\s*code$/i) || col(bt, /design\s*code/i), bSize = col(bt, /^size$/i);

  const rt_ = tabBy(/^resin form$/i), mt = tabBy(/^mixer form$/i);
  const rc = {
    slab: col(rt_, /^slab\s*number$/i), rsa: col(rt_, /^resin\s*supplier\s*name$/i), rsb: col(rt_, /^resin\s*supplier\s*name\s*\(b\)$/i),
    rqa: col(rt_, /^resin\s*quantity$/i), rqb: col(rt_, /^resin\s*quantity\s*\(b\)$/i),
    wpa: col(rt_, /^whitepaste\s*quantity$/i), wpb: col(rt_, /^whitepaste\s*quantity\s*\(b\)$/i),
    hsa: col(rt_, /^hardener\s*supplier$/i), hqa: col(rt_, /^hardener\s*quantity$/i), hqb: col(rt_, /^hardener\s*quantity\s*\(b\)$/i),
    sqa: col(rt_, /^silane\s*quantity$/i), sqb: col(rt_, /^silane\s*quantity\s*\(b\)$/i), era: col(rt_, /^extra\s*resin\s*used/i)
  };
  const mc = {
    slab: col(mt, /^slab\s*number$/i), eh: col(mt, /^extra\s*hardener$/i), ew: col(mt, /^extra\s*white\s*paste$/i),
    er: col(mt, /^extra\s*resin$/i), es: col(mt, /^extra\s*silane$/i)
  };
  /* A slab entered twice keeps the later row: a re-entry is a correction. */
  const resinBy = new Map<string, number>(), mixBy = new Map<string, number>();
  if (rt_ && rc.slab) for (let r = 2; r <= rt_.rows.length; r++) { const s = code(rt_.get(r, rc.slab)); if (s) resinBy.set(s, r); }
  if (mt && mc.slab) for (let r = 2; r <= mt.rows.length; r++) { const s = code(mt.get(r, mc.slab)); if (s) mixBy.set(s, r); }

  const all = formulas();
  const out: CostedSlab[] = [];
  for (let r = 2; r <= bt.rows.length; r++) {
    let slab = '';
    for (const c of bSlabs) { slab = String(bt.get(r, c) || '').trim(); if (slab) break; }
    const ts = slab ? toDate(bt.get(r, bTs)) : null;
    if (!slab || !ts) continue;
    const sh = shiftOf(ts);
    if (!days.has(sh.day)) continue;
    const dc = code(cell(bt, r, bDesign)), size = String(cell(bt, r, bSize) || '').trim();

    const use = empty(), ex = empty();
    for (const s of slots) {
      if (!s.qty) continue;
      const q = num(bt.get(r, s.qty));
      if (q > 0) use[s.mat].push({ sup: s.sup ? code(bt.get(r, s.sup)) : '', kg: q });
    }
    const rr = resinBy.get(slab.toUpperCase());
    const R = (c: number) => (rt_ && rr && c ? rt_.get(rr, c) : '');
    const supA = code(R(rc.rsa)), supB = rc.rsb ? code(R(rc.rsb)) : supA, hsup = code(R(rc.hsa));
    if (rr) {
      for (const [sup, q] of [[supA, num(R(rc.rqa))], [supB, num(R(rc.rqb))]] as [string, number][]) if (q > 0) use.RESIN.push({ sup, kg: q });
      for (const [sup, q] of [[supA, num(R(rc.wpa))], [supB, num(R(rc.wpb))]] as [string, number][]) if (q > 0) use.WHITEPASTE.push({ sup, kg: q });
      const hk = num(R(rc.hqa)) + num(R(rc.hqb)); if (hk > 0) use.HARDENER.push({ sup: hsup, kg: hk });
      const sk = num(R(rc.sqa)) + num(R(rc.sqb)); if (sk > 0) use.SILANE.push({ sup: '-', kg: sk });
      const era = num(R(rc.era)); if (era > 0) ex.RESIN.push({ sup: supA, kg: era });
    }
    const mr = mixBy.get(slab.toUpperCase());
    if (mt && mr) {
      const M = (c: number) => num(c ? mt.get(mr, c) : '');
      if (M(mc.er) > 0) ex.RESIN.push({ sup: supA, kg: M(mc.er) });
      if (M(mc.eh) > 0) ex.HARDENER.push({ sup: hsup, kg: M(mc.eh) });
      if (M(mc.es) > 0) ex.SILANE.push({ sup: '-', kg: M(mc.es) });
      if (M(mc.ew) > 0) ex.WHITEPASTE.push({ sup: supA, kg: M(mc.ew) });
    }

    const f = formulaFor(all, dc, size, ts);
    const x = {} as Record<Mat, number>;
    let formula = 0, full = 0;
    for (const m of MATS) {
      const fKg = f ? f.qty[m] || 0 : 0;
      formula += f ? lineCost(m, f.lines[m]) : 0;
      full += lineCost(m, use[m]) + lineCost(m, ex[m]);
      x[m] = kg(use[m]) + kg(ex[m]) - fKg;
    }
    out.push({ slab, ts, ...sh, design: dc, designName: designName(dc) !== dc ? designName(dc) : (f && f.name) || dc,
               size, hasFormula: !!f, formula, full, x });
  }
  return out;
}
