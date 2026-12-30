/**
 * What the Claude connector can reach: the data workbooks, and in them the
 * tabs that hold records.
 *
 * Never, to read or to change:
 *   - who the users are (the users tab of every app), which is where
 *     passwords and Telegram links live;
 *   - an app's settings (Config, Settings, the dropdown lists the Masters
 *     page keeps, and the "_" tabs an app runs on);
 *   - any column whose heading says it holds a password, hash, token, key or
 *     code, in whatever tab it turns up;
 *   - and any value shaped like a secret is blanked wherever it is.
 * Sessions, bot tokens and the other settings are not in tabs at all (they
 * are in the settings table), and nothing here reads that table.
 *
 * To read but not to change: the logs. A log is a record of what happened;
 * correcting one through a chat would make it say something else.
 */
import { rt, wb, bridge } from '../app.js';
import type { Tab } from '../store/workbook.js';
import { editValue, colLetter, colNumber } from '../store/values.js';
import { ADD_TAB, REMOVED_TAB, PAIR_TAB } from '../masters.js';
import { SECRET, UNLISTED } from '../assistant/query.js';
import { SECRETISH } from '../assistant/tools.js';
import { LIMITS } from './settings.js';

export class ToolError extends Error {}

const norm = (v: unknown) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim();
const same = (a: unknown, b: unknown) => norm(a).toLowerCase() === norm(b).toLowerCase();

const MACHINERY = /^(app\s+)?(users?|sessions?|config|configuration|settings?|tokens?|secrets?|passwords?|keys?)$/i;
const LOG = /(^|\s)logs?$/i;

/** Why this tab is not for the connector at all, or '' if it is. */
export function tabClosed(tab: Tab): string {
  const name = tab.name.trim();
  if (name.startsWith('_')) return 'settings';
  if (MACHINERY.test(name)) return 'accounts or settings';
  const cfg: any = rt.global('FORMS_CFG') || {};
  if (tab.book === 'newbase') {
    if (same(name, cfg.USERS_TAB || 'App Users')) return 'accounts';
    if ([ADD_TAB, REMOVED_TAB, PAIR_TAB].some((t) => same(t, name))) return 'settings';
  }
  return '';
}
/** Why this tab can be read but not changed, or '' if it can be changed. */
export function tabReadOnly(tab: Tab): string {
  const cfg: any = rt.global('FORMS_CFG') || {};
  if (LOG.test(tab.name.trim()) || (tab.book === 'newbase' && cfg.LOG_TAB && same(tab.name, cfg.LOG_TAB))) return 'a log';
  return '';
}
/** A column that is never shown or changed, by its heading. */
export const columnClosed = (header: string) => SECRET.test(header) || UNLISTED.test(header);

/* --------------------------------------------------------- redaction -- */

/* Token-shaped values the help chatbot already hides (a Telegram bot token,
   an "sk-" key, a Meta token), and the other common shapes of a credential. */
const SHAPES = new RegExp([
  SECRETISH.source,
  '\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{4,}',            // a signed token (JWT)
  '\\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}',                   // GitHub
  '\\bxox[abposr]-[A-Za-z0-9-]{10,}',                                          // Slack
  '\\bAKIA[0-9A-Z]{16}\\b',                                                     // AWS
  '\\bAIza[0-9A-Za-z_-]{30,}',                                                  // Google
  '\\blvc_[ar]_[A-Za-z0-9_-]{20,}',                                             // this connector's own keys
  '\\bs1\\$[a-f0-9]{32,}',                                                      // a stored password (passwords.ts)
  '\\b[a-f0-9]{40,}\\b',                                                        // a long hash
  '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)',
  '\\b(?:bearer|basic)\\s+[A-Za-z0-9._~+/=-]{20,}'
].join('|'), 'gi');
export const HIDDEN = '(hidden)';

/** Text as it may leave the server: anything shaped like a secret is replaced. */
export function redact(text: string): string {
  return text.replace(SHAPES, HIDDEN);
}
/** One cell, for an answer: redacted, and cut if it is very long. */
export function shown(text: string, max: number = LIMITS.cellChars): string {
  const t = redact(text);
  return t.length > max ? t.slice(0, max) + '… (' + t.length + ' characters)' : t;
}
/** Text that is a shortened or blanked copy of a cell, as an answer shows it: never something to write back. */
export const isCopyOfAnswer = (text: string) => /… \(\d+ characters\)$/.test(text) || text.includes(HIDDEN);

/* ------------------------------------------------------------ lookup -- */

export interface Book { id: string; name: string }
export function books(): Book[] {
  return bridge.books().map((id) => ({ id, name: bridge.bookName(id) })).filter((b) => sheetsOf(b.id).length > 0);
}
export function findBook(name: unknown): Book {
  const all = books();
  const q = norm(name).toLowerCase();
  if (!q && all.length === 1) return all[0];
  const b = all.find((x) => x.id.toLowerCase() === q || x.name.toLowerCase() === q) || all.filter((x) => x.name.toLowerCase().includes(q) && q).find((_x, _i, l) => l.length === 1);
  if (!b) throw new ToolError('There is no workbook "' + norm(name) + '". Workbooks: ' + all.map((x) => x.name + ' (id ' + x.id + ')').join(', ') + '.');
  return b;
}
/** The tabs of a workbook the connector may read, in their order. */
export function sheetsOf(book: string): Tab[] {
  return wb.tabs.filter((t) => bridge.bookOf(t) === book && !tabClosed(t)).sort((a, b) => a.position - b.position)
    .map((t) => wb.tab(t.name, t.book)!).filter(Boolean);
}
export function findSheet(book: Book, name: unknown): Tab {
  const q = norm(name).toLowerCase();
  const all = sheetsOf(book.id);
  const t = all.find((x) => x.name.trim().toLowerCase() === q);
  if (t) return t;
  const closed = wb.tabs.find((x) => bridge.bookOf(x) === book.id && x.name.trim().toLowerCase() === q);
  if (closed) throw new ToolError('"' + closed.name + '" holds ' + tabClosed(closed) + ' and cannot be read or changed through this connector.');
  throw new ToolError('"' + book.name + '" has no sheet "' + norm(name) + '". Sheets: ' + all.map((x) => x.name).join(', ') + '.');
}

export interface Column { col: number; letter: string; header: string; calculated: boolean }
/** The columns of a tab the connector may show, left to right. */
export function columnsOf(tab: Tab): Column[] {
  const width = Math.max(tab.lastCol(), (tab.rows[0] || []).length);
  const out: Column[] = [];
  for (let c = 1; c <= width; c++) {
    const header = norm(editValue(tab.get(1, c)));
    if (columnClosed(header)) continue;
    out.push({ col: c, letter: colLetter(c), header, calculated: tab.isComputed(Math.max(2, tab.lastRow()), c) });
  }
  return out;
}
/** A column by its heading, or by its letter. */
export function findColumn(tab: Tab, name: unknown): Column {
  const q = norm(name);
  if (!q) throw new ToolError('Which column? Give its heading or its letter.');
  const all = columnsOf(tab);
  const byHead = all.filter((c) => c.header.toLowerCase() === q.toLowerCase());
  if (byHead.length === 1) return byHead[0];
  if (byHead.length > 1) throw new ToolError('"' + tab.name + '" has ' + byHead.length + ' columns headed "' + q + '" (' + byHead.map((c) => c.letter).join(', ') + '). Name the one you mean by its letter.');
  if (/^[A-Za-z]{1,3}$/.test(q)) {
    const n = colNumber(q.toUpperCase());
    const c = all.find((x) => x.col === n);
    if (c) return c;
    const width = Math.max(tab.lastCol(), (tab.rows[0] || []).length);
    if (n >= 1 && n <= width) throw new ToolError('Column ' + q.toUpperCase() + ' of "' + tab.name + '" is never shared or changed through this connector.');
  }
  const closed = (tab.rows[0] || []).some((h) => norm(editValue(h as any)).toLowerCase() === q.toLowerCase());
  if (closed) throw new ToolError('The column "' + q + '" is never shared or changed through this connector.');
  throw new ToolError('"' + tab.name + '" has no column "' + q + '". Columns: ' + all.map((c) => c.letter + ' ' + (c.header || '(no heading)')).join(', ') + '.');
}

export const cellName = (row: number, col: number) => colLetter(col) + row;
export const cellText = (tab: Tab, row: number, col: number) => editValue(tab.get(row, col));
