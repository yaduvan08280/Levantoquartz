/**
 * Who may use the sticker, scanning, repolish and stock-check screens.
 *
 * These are deliberately NOT forms in FORM_KEYS: a person whose Assigned
 * Forms says ALL gets every form in that list, and these must stay invisible
 * to everyone until an administrator ticks them for that person. So each
 * person's list is kept on its own (settings store, scope "slabaccess"),
 * starts empty for everybody — administrators included — and is changed only
 * from the admin panel's Users page.
 */
import type { Workbook } from '../store/workbook.js';

export interface SlabKey { key: string; title: string; hint: string; lead?: boolean }

/** `lead`: the screen starts and finishes sessions, so the person must also be a supervisor or an admin. */
export const SLAB_KEYS: SlabKey[] = [
  { key: 'stickers', title: 'Print Stickers', hint: 'Print slab labels, and be offered them after each Q.C. entry' },
  { key: 'scanner', title: 'Scanner station', hint: 'Use this sign-in on a scanning phone or handheld' },
  { key: 'reserve', title: 'Reservations', hint: 'Reserve slabs or quantities for a container or an order' },
  { key: 'dispatchScan', title: 'Dispatch by scanning', hint: 'Start, watch and finish dispatch sessions', lead: true },
  { key: 'repolishIn', title: 'Repolish In', hint: 'Send slabs to repolish by scanning or from a list', lead: true },
  { key: 'repolishQc', title: 'Repolish QC', hint: 'Grade slabs again after repolish' },
  { key: 'stockCheck', title: 'Stock check', hint: 'Run the monthly stock check', lead: true }
];

const SCOPE = 'slabaccess';
const VALID = new Set(SLAB_KEYS.map((k) => k.key));
const LEAD_ROLES = new Set(['admin', 'supervisor']);
const name = (u: string) => String(u || '').trim().toLowerCase();

/** The keys ticked for this person, whatever their role. */
export function grantedKeys(wb: Workbook, username: string): string[] {
  const raw = wb.kvGet(SCOPE, name(username));
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter((k) => VALID.has(k));
}

/** The keys this person can actually use: ticked, and allowed for their role. */
export function usableKeys(wb: Workbook, username: string, role: string): string[] {
  return grantedKeys(wb, username).filter((k) => {
    const def = SLAB_KEYS.find((x) => x.key === k)!;
    return !def.lead || LEAD_ROLES.has(String(role || '').toLowerCase());
  });
}

export function setGrantedKeys(wb: Workbook, username: string, keys: unknown): string[] {
  const list = Array.isArray(keys) ? keys.map(String) : [];
  const clean = SLAB_KEYS.map((k) => k.key).filter((k) => list.indexOf(k) !== -1);
  if (clean.length) wb.kvSet(SCOPE, name(username), clean.join(','));
  else wb.kvDelete(SCOPE, name(username));
  return clean;
}

/** A deleted account's ticks go with it, so a later person of the same name starts with none. */
export function forgetAccess(wb: Workbook, username: string): void { wb.kvDelete(SCOPE, name(username)); }
