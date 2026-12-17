/**
 * The new tabs these screens keep their records in. Each is made the first
 * time it is needed, with its headings, and only ever added to.
 */
import type { Workbook, Tab } from '../store/workbook.js';
import type { Cell } from '../store/values.js';
import { TABS, findCol } from './model.js';

export const TS_FORMAT = 'dd/MM/yyyy HH:mm:ss';

export const TAB_HEADERS: Record<string, string[]> = {
  [TABS.prints]: ['Timestamp', 'Username', 'Slab Number', 'Grade', 'Labels', 'Printed From', 'Note'],
  [TABS.repolishIn]: ['Timestamp', 'Username', 'Slab Number', 'Session', 'How', 'Scanner', 'Grade Before'],
  [TABS.repolishQc]: ['Slab Number', 'Timestamp', 'Email address', 'Quality', 'Material Final Grade', 'Defects', 'Remark', 'Round', 'Grade Before'],
  [TABS.sessions]: ['Session', 'Type', 'Reference Type', 'Reference', 'Scanners', 'Started By', 'Started At', 'Ended By', 'Ended At', 'Result', 'Slabs', 'Note'],
  Reservations: ['Reservation', 'Reference Type', 'Reference', 'Reserved By', 'Reserved At', 'Slab Numbers', 'Quantities', 'Result', 'Loaded', 'Ended By', 'Ended At', 'Scan Session'],
  [TABS.stockChecks]: ['Check', 'Mode', 'Set', 'Started By', 'Started At', 'Finished By', 'Finished At', 'Should Be', 'Matched', 'Missing', 'Extra', 'In Repolish', 'Scanners', 'Stock From', 'Older Stock Found'],
  [TABS.stockResults]: ['Check', 'Result', 'Slab Number', 'Design', 'Size', 'Thickness', 'Grade', 'Scanned At', 'Scanner', 'Note']
};

export function ensureTab(wb: Workbook, name: string): Tab {
  let t = wb.rawTab(name);
  const heads = TAB_HEADERS[name];
  if (!t) {
    t = wb.createTab(name);
    heads.forEach((h, i) => t!.set(1, i + 1, h));
    t.frozenRows = 1;
    t.dirtyMeta = true;
  } else {
    /* A heading added in a later version goes on the end; nothing is moved. */
    for (const h of heads) {
      if (findCol(t, [h]) === -1) t.set(1, Math.max(t.lastCol(), 0) + 1, h);
    }
  }
  return t;
}

/** Add one row by heading name. Dates in a "…At"/Timestamp column are shown with their time. */
export function addRow(wb: Workbook, name: string, values: Record<string, Cell>): number {
  const t = ensureTab(wb, name);
  const r = t.lastRow() + 1;
  for (const h of Object.keys(values)) {
    const c = findCol(t, [h]);
    const v = values[h];
    if (c === -1 || v === '' || v === null || v === undefined) continue;
    if (v instanceof Date) t.set(r, c + 1, v, TS_FORMAT); else t.set(r, c + 1, v);
  }
  return r;
}
