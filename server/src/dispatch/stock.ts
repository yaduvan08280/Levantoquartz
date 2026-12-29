/**
 * Physical stock verification: people walk the plant with scanners, and what
 * they scan is set against what the records say is standing there.
 *
 * One verification runs at a time and any number of scanners can be on it.
 * It is kept on sheets of the Dispatch app's own workbook ("Dispatch" in Raw
 * data), made the first time they are needed, so it survives a restart and
 * can be looked up, and corrected, like any other record.
 */
import { wb } from '../app.js';
import type { Tab } from '../store/workbook.js';
import type { Cell } from '../store/values.js';
import { isoDay, toDate } from '../reports/data.js';
import { find, inStock, items, slabKey, type Item } from './model.js';

const T = { checks: 'Stock Verifications', scans: 'Stock Verification Scans', missing: 'Stock Verification Missing' };
const HEADS: Record<string, string[]> = {
  [T.checks]: ['Verification', 'Started At', 'Started By', 'Graded From', 'Finished At', 'Finished By', 'In Records', 'Found', 'Missing', 'Extra'],
  [T.scans]: ['Verification', 'Timestamp', 'Username', 'Slab Number', 'Result', 'Design Code', 'Size', 'Grade', 'Note'],
  [T.missing]: ['Verification', 'Slab Number', 'Design Code', 'Size', 'Grade']
};
const STAMP = 'dd/MM/yyyy HH:mm:ss';

export class Refusal extends Error { constructor(message: string, public status = 409) { super(message); } }

/** The Dispatch app's own workbook in Raw data. */
export const DISPATCH_BOOK = 'dispatch';
export const VERIFY_TABS = [T.checks, T.scans, T.missing];
/** One of this app's sheets. They were first kept in New Base: one still there is read from there until it has been moved (sheets.ts). */
const own = (name: string): Tab | null => wb.rawTab(name, DISPATCH_BOOK) || wb.rawTab(name);
function sheet(name: string): Tab {
  let t = own(name);
  if (!t) {
    t = wb.createTab(name, DISPATCH_BOOK);
    HEADS[name].forEach((h, i) => t!.set(1, i + 1, h));
    t.frozenRows = 1; t.dirtyMeta = true;
  }
  return t;
}
function add(name: string, values: Cell[]): void {
  const t = sheet(name), r = t.lastRow() + 1;
  values.forEach((v, i) => { if (v === '' || v === null) return; if (v instanceof Date) t.set(r, i + 1, v, STAMP); else t.set(r, i + 1, v); });
}
const s = (t: Tab, r: number, c: number) => String(t.get(r, c) ?? '').trim();
const n = (t: Tab, r: number, c: number) => Number(t.get(r, c)) || 0;

export interface Check { id: string; row: number; startedAt: Date | null; startedBy: string; from: string; finishedAt: Date | null; finishedBy: string; expected: number; found: number; missing: number; extra: number }
export function checks(): Check[] {
  const t = own(T.checks), out: Check[] = [];
  if (!t) return out;
  for (let r = t.lastRow(); r >= 2; r--) {
    if (!s(t, r, 1)) continue;
    const from = t.get(r, 4);
    out.push({ id: s(t, r, 1), row: r, startedAt: toDate(t.get(r, 2)), startedBy: s(t, r, 3), from: from instanceof Date ? isoDay(from) : s(t, r, 4),
      finishedAt: toDate(t.get(r, 5)), finishedBy: s(t, r, 6), expected: n(t, r, 7), found: n(t, r, 8), missing: n(t, r, 9), extra: n(t, r, 10) });
  }
  return out;
}
export const running = (): Check | null => checks().find((c) => !c.finishedAt) || null;
export function checkBy(id: string): Check {
  const c = checks().find((x) => x.id === id);
  if (!c) throw new Refusal('There is no such verification.', 404);
  return c;
}

export type Result = 'Found' | 'Extra';
export interface Scan { row: number; at: Date | null; by: string; slab: string; result: Result; design: string; size: string; grade: string; note: string }
let memo: { sig: string; id: string; map: Map<string, Scan> } | null = null;
/** What has been scanned on one verification, by slab. */
export function scansOf(id: string): Map<string, Scan> {
  const t = own(T.scans);
  const sig = t ? t.version + '.' + t.structVersion + '.' + wb.loadedAt : '-';
  if (memo && memo.id === id && memo.sig === sig) return memo.map;
  const map = new Map<string, Scan>();
  if (t) for (let r = 2; r <= t.lastRow(); r++) {
    if (s(t, r, 1) !== id) continue;
    map.set(slabKey(t.get(r, 4)), { row: r, at: toDate(t.get(r, 2)), by: s(t, r, 3), slab: s(t, r, 4), result: s(t, r, 5) as Result, design: s(t, r, 6), size: s(t, r, 7), grade: s(t, r, 8), note: s(t, r, 9) });
  }
  memo = { sig, id, map };
  return map;
}

export interface Line { slab: string; design: string; size: string; grade: string; found: boolean }
/**
 * What this verification is about: every slab the records have standing in the
 * plant (graded on or after the chosen day, if one was chosen), and whatever
 * was found, even if it has been loaded and gone since.
 */
export function lines(c: Check): Line[] {
  const scans = scansOf(c.id), out: Line[] = [], seen = new Set<string>();
  for (const [k, x] of scans) {
    if (x.result !== 'Found') continue;
    seen.add(k); out.push({ slab: x.slab, design: x.design, size: x.size, grade: x.grade, found: true });
  }
  if (c.finishedAt) {
    const t = own(T.missing);
    if (t) for (let r = 2; r <= t.lastRow(); r++) if (s(t, r, 1) === c.id) out.push({ slab: s(t, r, 2), design: s(t, r, 3), size: s(t, r, 4), grade: s(t, r, 5), found: false });
    return out;
  }
  for (const [k, it] of items()) if (!seen.has(k) && counts(it, c.from)) out.push({ slab: it.slab, design: it.design, size: it.size, grade: it.grade, found: false });
  return out;
}
/** A slab with no readable Q.C. date cannot be shown to be recent, so a "from" day leaves it out. */
const counts = (it: Item, from: string) => inStock(it) && (!from || it.qcDay >= from);
export const standing = (from = ''): Item[] => [...items().values()].filter((it) => counts(it, from));

export interface Group { design: string; size: string; total: number; found: number }
/** The stock by design and size, the way it stands in the plant. */
export function groups(list: { design: string; size: string; found?: boolean }[]): Group[] {
  const by = new Map<string, Group>();
  for (const x of list) {
    const k = x.design + '\u0001' + x.size;
    let g = by.get(k);
    if (!g) { g = { design: x.design, size: x.size, total: 0, found: 0 }; by.set(k, g); }
    g.total++; if (x.found) g.found++;
  }
  return [...by.values()].sort((a, b) => a.design.localeCompare(b.design, undefined, { numeric: true }) || a.size.localeCompare(b.size, undefined, { numeric: true }));
}
export const extras = (id: string): Scan[] => [...scansOf(id).values()].filter((x) => x.result === 'Extra').reverse();

/* ------------------------------------------------------------ changes -- */
/* Each is called inside commit(). */

export function start(who: string, from: string): Check {
  const open = running();
  if (open) throw new Refusal('A verification is already running (started by ' + open.startedBy + '). Join it, or finish it first.');
  if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new Refusal('That date cannot be read.', 400);
  if (!standing(from).length) throw new Refusal('The records show no slab in stock' + (from ? ' graded on or after that date.' : '.'));
  const last = checks().reduce((m, c) => Math.max(m, Number(c.id.replace(/\D/g, '')) || 0), 0);
  const id = 'SV-' + String(last + 1).padStart(3, '0');
  add(T.checks, [id, new Date(), who, from]);
  return checkBy(id);
}

/** Scanned before its Q.C. entry was made, and graded since: it is stock, and it was found. */
function settle(id: string): void {
  for (const [k, x] of [...scansOf(id)]) {
    if (x.result !== 'Extra') continue;
    const it = find(k);
    if (!it || !inStock(it)) continue;
    const t = sheet(T.scans);
    (['Found', it.design, it.size, it.grade, ''] as Cell[]).forEach((v, i) => t.set(x.row, 5 + i, v));
  }
}

export interface ScanAnswer { kind: 'found' | 'again' | 'extra'; slab: string; design: string; designName: string; size: string; grade: string; note: string }
export function scan(id: string, raw: unknown, who: string): ScanAnswer {
  const c = checkBy(id);
  if (c.finishedAt) throw new Refusal('This verification was finished by ' + c.finishedBy + '. Nothing more can be scanned on it.');
  settle(id);
  const k = slabKey(raw);
  if (!k) throw new Refusal('Nothing was scanned.', 400);
  const it = find(k);
  const base = { slab: it ? it.slab : k, design: it ? it.design : '', designName: it ? it.designName : '', size: it ? it.size : '', grade: it ? it.grade : '' };
  const was = scansOf(id).get(k);
  if (was) return { ...base, kind: 'again', note: 'Already scanned by ' + was.by + (was.result === 'Extra' ? '. ' + was.note : '') };
  const ok = !!it && inStock(it);
  const note = !it ? 'This number is not in the records.'
    : it.status === 'dispatched' ? 'Recorded as dispatched' + (it.container ? ' in ' + it.container : '') + (it.dispatchedAt ? ' on ' + isoDay(it.dispatchedAt).split('-').reverse().join('/') : '') + '.'
    : it.status === 'noqc' ? 'Not through Q.C. yet.'
    : it.status === 'repolish' ? 'Marked Repolish Required.' : '';
  add(T.scans, [id, new Date(), who, base.slab, ok ? 'Found' : 'Extra', base.design, base.size, base.grade, note]);
  return { ...base, kind: ok ? 'found' : 'extra', note };
}

export function finish(id: string, who: string): Check {
  const c = checkBy(id);
  if (c.finishedAt) throw new Refusal('This verification was already finished by ' + c.finishedBy + '.');
  settle(id);
  const all = lines(c), missing = all.filter((x) => !x.found), extra = extras(id).length;
  for (const m of missing) add(T.missing, [id, m.slab, m.design, m.size, m.grade]);
  const t = sheet(T.checks);
  t.set(c.row, 5, new Date(), STAMP);
  [who, all.length, all.length - missing.length, missing.length, extra].forEach((v, i) => t.set(c.row, 6 + i, v));
  return checkBy(id);
}
