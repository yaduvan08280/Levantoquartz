/**
 * Who may open which screen of the Dispatch app.
 *
 * Ticked per person on the admin panel's Users page. These are deliberately
 * not forms in FORM_KEYS: someone whose forms are "ALL" gets every form in
 * that list, and nobody should find themselves able to dispatch by scanning
 * without having been given it. Administrators have every screen.
 */
import type { Workbook } from '../store/workbook.js';

export interface Screen { key: string; title: string; hint: string }
export const SCREENS: Screen[] = [
  { key: 'dispatch', title: 'Dispatch', hint: 'Load a container by scanning its slabs' },
  { key: 'stock', title: 'Stock verification', hint: 'Scan the plant and compare it with the records' },
  { key: 'repolish', title: 'Repolish', hint: 'Scan repolished slabs back in for Q.C.' },
  { key: 'labels', title: 'Labels', hint: 'Print a slab\'s barcode labels again' }
];

const SCOPE = 'dispatchaccess';
const name = (u: string) => String(u || '').trim().toLowerCase();
const tidy = (keys: string[]) => SCREENS.map((s) => s.key).filter((k) => keys.indexOf(k) !== -1);

/** What is ticked for this person. */
export function grantedScreens(wb: Workbook, username: string): string[] {
  return tidy(String(wb.kvGet(SCOPE, name(username)) || '').split(',').map((s) => s.trim()));
}
/** What this person can open: everything for an administrator, else what is ticked. */
export function screensOf(wb: Workbook, username: string, role: string): string[] {
  return String(role || '').toLowerCase() === 'admin' ? SCREENS.map((s) => s.key) : grantedScreens(wb, username);
}
export function setScreens(wb: Workbook, username: string, keys: unknown): string[] {
  const clean = tidy(Array.isArray(keys) ? keys.map(String) : []);
  if (clean.length) wb.kvSet(SCOPE, name(username), clean.join(',')); else forgetScreens(wb, username);
  return clean;
}
/** A deleted account's ticks go with it, so a later person of the same name starts with none. */
export function forgetScreens(wb: Workbook, username: string): void {
  if (wb.kvGet(SCOPE, name(username)) !== null) wb.kvDelete(SCOPE, name(username));
}
