/**
 * Reservations: what a container or a domestic order is allowed to take.
 *
 * The office reserves, before loading, either
 *   exact slabs      these slab numbers and no others, and/or
 *   quantities       so many slabs of a design, size, thickness and grade.
 *
 * When a dispatch session is started for that container number or order ID,
 * the reservation is the rule and nobody on the floor can bend it: a slab
 * that is not reserved is refused, one more than the quantity is refused,
 * and the grade cannot be changed. The scanner is told what it should be
 * scanning instead. A slab reserved by number for one load is refused in
 * every other load, and cannot be sent to repolish.
 *
 * A load with no reservation works as before.
 */
import type { SlabInfo } from './model.js';
import { groupKey, type SetKey } from './stock.js';

export interface ReserveLine extends SetKey { qty: number }
export interface Reservation {
  id: string;
  refType: 'container' | 'domestic';
  ref: string;
  slabs: string[];
  lines: ReserveLine[];
  by: string;
  at: number;
}
export interface ScanFacts { slab: string; design: string; size: string; thickness: string; grade: string }

export const sameRef = (a: { refType: string; ref: string }, b: { refType: string; ref: string }) =>
  a.refType === b.refType && a.ref.trim().toUpperCase() === b.ref.trim().toUpperCase();

export function lineWords(l: SetKey): string {
  return [l.design || '(no design)', l.size, l.thickness ? l.thickness + ' mm' : '', 'grade ' + l.grade].filter(Boolean).join(' · ');
}

export interface Progress {
  total: number; done: number;
  exact: { slab: string; done: boolean }[];
  lines: (ReserveLine & { done: number })[];
  /** What is still wanted, in words short enough for a scanner's screen. */
  hint: string;
}

/** How far a load has got against its reservation. `scans` are the slabs in the session so far. */
export function progress(r: Reservation, scans: ScanFacts[]): Progress {
  const got = new Set(scans.map((x) => x.slab));
  const exactSet = new Set(r.slabs);
  const exact = r.slabs.map((slab) => ({ slab, done: got.has(slab) }));
  const lines = r.lines.map((l) => ({ ...l, done: 0 }));
  for (const x of scans) {
    if (exactSet.has(x.slab)) continue;                         // counted by number, not by type
    const l = lines.find((y) => groupKey(y) === groupKey(x) && y.done < y.qty) || lines.find((y) => groupKey(y) === groupKey(x));
    if (l) l.done++;
  }
  const total = r.slabs.length + r.lines.reduce((n, l) => n + l.qty, 0);
  const done = exact.filter((e) => e.done).length + lines.reduce((n, l) => n + Math.min(l.done, l.qty), 0);
  const left = exact.filter((e) => !e.done).map((e) => e.slab);
  const bits: string[] = [];
  if (left.length) bits.push('Scan ' + left.slice(0, 5).join(', ') + (left.length > 5 ? ' and ' + (left.length - 5) + ' more' : ''));
  for (const l of lines) if (l.done < l.qty) bits.push((l.qty - l.done) + ' more of ' + lineWords(l));
  return { total, done, exact, lines, hint: bits.length ? bits.join('; ') : 'This load is complete' };
}

/** May this slab join the load? null = yes. */
export function check(r: Reservation, info: SlabInfo, scans: ScanFacts[]): { code: 'notreserved' | 'full'; message: string; hint: string } | null {
  if (r.slabs.indexOf(info.slab) !== -1) return null;
  const p = progress(r, scans);
  const mine = p.lines.filter((l) => groupKey(l) === groupKey({ design: info.design, size: info.size, thickness: info.thickness, grade: info.grade }));
  if (mine.some((l) => l.done < l.qty)) return null;
  if (mine.length) {
    return { code: 'full', message: 'Enough already: ' + mine[0].qty + ' of ' + lineWords(mine[0]) + ' are loaded', hint: p.hint };
  }
  return { code: 'notreserved', message: 'Not reserved for ' + r.ref, hint: p.hint };
}

/** The open reservation that names this slab by number, if any. */
export function holder(all: Reservation[], slab: string): Reservation | null {
  return all.find((r) => r.slabs.indexOf(slab) !== -1) || null;
}
