/**
 * The stock check's arithmetic.
 *
 *   in stock      graded, and not dispatched
 *   should be     the slabs in stock (in the chosen set, or all of them)
 *   matched       should be there, and was scanned
 *   missing       should be there, and was not scanned
 *   extra         scanned, but dispatched, never graded, unknown — or, in a
 *                 check of one set, a slab that belongs to another set
 *   in repolish   listed on their own, scanned or not: never "missing"
 *
 * Everything is worked out from the tabs AS THEY ARE NOW, not as they were
 * when the check began, so a slab dispatched while the check is running
 * simply stops being expected.
 */
import { SlabIndex, statusOf, type SlabInfo } from './model.js';

export interface SetKey { design: string; size: string; thickness: string; grade: string }
export interface StockSetup { mode: 'set' | 'open'; set?: SetKey }
export interface ScanLike { slab: string; at: number; station: string; via: string }

export interface StockRow extends SetKey { slab: string; at: number; station: string; via: string; why: string; scanned: boolean }
export interface StockGroup extends SetKey { shouldBe: number; scanned: number; diff: number }
export interface StockReport {
  mode: 'set' | 'open'; set: SetKey | null;
  groups: StockGroup[];
  totals: { shouldBe: number; matched: number; missing: number; extra: number; repolish: number; left: number };
  matched: StockRow[]; missing: StockRow[]; extra: StockRow[]; repolish: StockRow[];
  /** Scanned, then dispatched before the check was finished: neither missing nor extra. */
  left: StockRow[];
}

export const groupKey = (k: SetKey) => [k.design, k.size, k.thickness, k.grade].join('\u0001');
const keyOf = (s: SlabInfo): SetKey => ({ design: s.design, size: s.size, thickness: s.thickness, grade: s.grade });

export function inSet(s: SlabInfo, set: SetKey | null | undefined): boolean {
  return !set || (s.design === set.design && s.size === set.size && s.thickness === set.thickness && s.grade === set.grade);
}

const order = (a: SetKey, b: SetKey) =>
  a.design.localeCompare(b.design) || a.size.localeCompare(b.size) || a.thickness.localeCompare(b.thickness, undefined, { numeric: true }) || a.grade.localeCompare(b.grade);

/** Every combination that has stock, with how many slabs. */
export function stockSets(ix: SlabIndex): (SetKey & { count: number })[] {
  const m = new Map<string, SetKey & { count: number }>();
  for (const s of ix.all()) {
    if (statusOf(s) !== 'stock') continue;
    const k = groupKey(keyOf(s));
    const g = m.get(k);
    if (g) g.count++; else m.set(k, { ...keyOf(s), count: 1 });
  }
  return Array.from(m.values()).sort(order);
}

export function stockReport(ix: SlabIndex, setup: StockSetup, scans: ScanLike[]): StockReport {
  const set = setup.mode === 'set' ? setup.set || null : null;
  const by = new Map(scans.map((x) => [x.slab, x] as const));
  const groups = new Map<string, StockGroup>();
  const rep: StockReport = { mode: setup.mode, set, groups: [], totals: { shouldBe: 0, matched: 0, missing: 0, extra: 0, repolish: 0, left: 0 },
    matched: [], missing: [], extra: [], repolish: [], left: [] };
  const row = (s: SlabInfo | null, slab: string, scan: ScanLike | undefined, why = ''): StockRow => ({
    slab, design: s ? s.design : '', size: s ? s.size : '', thickness: s ? s.thickness : '', grade: s ? s.grade : '',
    at: scan ? scan.at : 0, station: scan ? scan.station : '', via: scan ? scan.via : '', why, scanned: !!scan
  });

  for (const s of ix.all()) {
    const st = statusOf(s);
    if (st === 'repolish') {
      /* Its grade is the one it went in with; it belongs with that set until it is graded again. */
      if (inSet(s, set) || by.has(s.slab)) rep.repolish.push(row(s, s.slab, by.get(s.slab), 'In repolish'));
      continue;
    }
    if (st !== 'stock' || !inSet(s, set)) continue;
    const k = groupKey(keyOf(s));
    let g = groups.get(k);
    if (!g) { g = { ...keyOf(s), shouldBe: 0, scanned: 0, diff: 0 }; groups.set(k, g); }
    g.shouldBe++;
    const scan = by.get(s.slab);
    if (scan) { g.scanned++; rep.matched.push(row(s, s.slab, scan, scan.via === 'assigned' ? 'Assigned in stock check' : '')); }
    else rep.missing.push(row(s, s.slab, undefined));
  }

  for (const scan of scans) {
    const s = ix.get(scan.slab);
    const st = statusOf(s);
    if (st === 'repolish') continue;                                  // listed above
    if (st === 'stock') {
      if (!inSet(s!, set)) rep.extra.push(row(s, scan.slab, scan, 'Not in this set: ' + [s!.design, s!.size, 'grade ' + s!.grade].filter(Boolean).join(', ')));
      continue;
    }
    if (st === 'dispatched') {
      const d = s!.dispatched!;
      if (d.at && d.at > scan.at) rep.left.push(row(s, scan.slab, scan, 'Dispatched during the check' + (d.ref ? ' (' + d.ref + ')' : '')));
      else rep.extra.push(row(s, scan.slab, scan, 'Recorded as dispatched' + (d.ref ? ' in ' + d.ref : '')));
      continue;
    }
    rep.extra.push(row(s, scan.slab, scan, st === 'ungraded' ? 'Never graded' : 'Unknown number'));
  }

  rep.groups = Array.from(groups.values()).sort(order);
  for (const g of rep.groups) g.diff = g.scanned - g.shouldBe;
  rep.matched.sort((a, b) => b.at - a.at);
  rep.extra.sort((a, b) => b.at - a.at);
  rep.totals = { shouldBe: rep.matched.length + rep.missing.length, matched: rep.matched.length, missing: rep.missing.length,
    extra: rep.extra.length, repolish: rep.repolish.length, left: rep.left.length };
  return rep;
}

export function setWords(set: SetKey | null | undefined): string {
  return set ? [set.design, set.size, set.thickness ? set.thickness + ' mm' : '', 'grade ' + set.grade].filter(Boolean).join(' · ') : 'Everything in stock';
}
