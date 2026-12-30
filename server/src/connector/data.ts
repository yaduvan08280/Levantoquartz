/**
 * The connector's reads: which workbooks and sheets there are, and rows of a
 * sheet, filtered and a page at a time. Nothing here changes anything.
 *
 * A cell is given as the text the sheet editor shows when the cell is
 * opened for editing (a date as 25/12/2026 14:30:00, a number plainly), so
 * that what is read here can be written back unchanged by a proposal.
 */
import type { Tab } from '../store/workbook.js';
import { parseEntered } from '../store/values.js';
import { LIMITS } from './settings.js';
import { ToolError, books, findBook, findSheet, sheetsOf, columnsOf, findColumn, tabReadOnly, shown, cellText, type Column } from './access.js';

const dataRows = (t: Tab) => Math.max(0, t.lastRow() - 1);

export function listWorkbooks() {
  return { workbooks: books().map((b) => ({ id: b.id, name: b.name, sheets: sheetsOf(b.id).length })) };
}

export function listSheets(a: { workbook?: unknown; sheet?: unknown }) {
  const book = findBook(a.workbook);
  const one = a.sheet !== undefined && a.sheet !== null && String(a.sheet).trim() !== '';
  const tabs = one ? [findSheet(book, a.sheet)] : sheetsOf(book.id);
  /* Every sheet's columns can be a great deal of text; past a size, only the asked-for sheet's are listed. */
  let budget = LIMITS.answerChars - 4000;
  const sheets = tabs.map((t) => {
    const cols = columnsOf(t);
    const text = cols.map((c) => c.letter + ' ' + (c.header || '(no heading)') + (c.calculated ? ' [calculated]' : ''));
    const size = text.join('').length + text.length * 4;
    const withCols = one || size <= budget;
    if (withCols) budget -= size;
    const ro = tabReadOnly(t);
    return {
      sheet: t.name, rows: dataRows(t), ...(ro ? { read_only: ro } : {}),
      ...(withCols ? { columns: text } : { columns_omitted: cols.length + ' columns: ask for this sheet by name to list them' })
    };
  });
  return {
    workbook: book.name, workbook_id: book.id, sheets,
    note: 'Row 1 of every sheet holds the headings; data starts at row 2. [calculated] columns are filled in by the app and cannot be changed.'
  };
}

/* ------------------------------------------------------------ filter -- */

export interface Filter { column: string; op?: string; value?: unknown }
const OPS = ['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'greater_than', 'less_than', 'at_least', 'at_most', 'is_empty', 'not_empty'];

function comparable(text: string): number | null {
  if (text === '') return null;
  const p = parseEntered(text).v;
  if (typeof p === 'number') return p;
  if (p instanceof Date) return p.getTime();
  return null;
}
function test(cell: string, op: string, want: string): boolean {
  const a = cell.trim().toLowerCase(), b = want.trim().toLowerCase();
  switch (op) {
    case 'is_empty': return a === '';
    case 'not_empty': return a !== '';
    case 'contains': return a.includes(b);
    case 'not_contains': return !a.includes(b);
    case 'starts_with': return a.startsWith(b);
    case 'equals': case 'not_equals': {
      const x = comparable(cell), y = comparable(want);
      const eq = a === b || (x !== null && y !== null && x === y);
      return op === 'equals' ? eq : !eq;
    }
    default: {
      const x = comparable(cell), y = comparable(want);
      if (x === null || y === null) return false;
      return op === 'greater_than' ? x > y : op === 'less_than' ? x < y : op === 'at_least' ? x >= y : x <= y;
    }
  }
}
function compile(tab: Tab, filters: unknown): { col: number; op: string; want: string }[] {
  if (filters === undefined || filters === null) return [];
  if (!Array.isArray(filters)) throw new ToolError('"filter" is a list of conditions, each {column, op, value}.');
  if (filters.length > 12) throw new ToolError('At most 12 conditions in one filter.');
  return filters.map((f: any) => {
    const op = String((f && f.op) || 'equals').toLowerCase();
    if (!OPS.includes(op)) throw new ToolError('There is no comparison "' + op + '". Use one of: ' + OPS.join(', ') + '.');
    return { col: findColumn(tab, f && f.column).col, op, want: f && f.value !== undefined && f.value !== null ? String(f.value) : '' };
  });
}

/* -------------------------------------------------------------- rows -- */

function pick(tab: Tab, names: unknown): Column[] {
  if (names === undefined || names === null || (Array.isArray(names) && !names.length)) return columnsOf(tab);
  if (!Array.isArray(names)) throw new ToolError('"columns" is a list of headings or letters.');
  if (names.length > 200) throw new ToolError('At most 200 columns at a time.');
  return names.map((n) => findColumn(tab, n));
}

function page(tab: Tab, cols: Column[], rows: Iterable<number>, limit: number): { rows: (string | number)[][]; more: number | null } {
  const out: (string | number)[][] = [];
  let size = 0, more: number | null = null;
  for (const r of rows) {
    if (out.length >= limit || size > LIMITS.answerChars - 6000) { more = r; break; }
    const line: (string | number)[] = [r];
    for (const c of cols) { const v = shown(cellText(tab, r, c.col)); line.push(v); size += v.length + 3; }
    size += 8;
    out.push(line);
  }
  return { rows: out, more };
}

export function readRows(a: { workbook?: unknown; sheet?: unknown; columns?: unknown; filter?: unknown; start_row?: unknown; limit?: unknown; newest_first?: unknown }) {
  const book = findBook(a.workbook);
  const tab = findSheet(book, a.sheet);
  const cols = pick(tab, a.columns);
  const conds = compile(tab, a.filter);
  const limit = Math.max(1, Math.min(LIMITS.rowsMax, Math.floor(Number(a.limit)) || LIMITS.rows));
  const last = tab.lastRow();
  const newest = a.newest_first === true;
  let start = Math.floor(Number(a.start_row));
  if (!(start >= 2)) start = newest ? last : 2;
  start = Math.min(Math.max(start, 2), Math.max(last, 2));
  function* walk(): Generator<number> {
    for (let r = start; newest ? r >= 2 : r <= last; r += newest ? -1 : 1) {
      if (conds.every((c) => test(cellText(tab, r, c.col), c.op, c.want))) yield r;
    }
  }
  const p = page(tab, cols, walk(), limit);
  return {
    workbook: book.name, sheet: tab.name, data_rows: dataRows(tab),
    columns: ['row'].concat(cols.map((c) => c.letter + ' ' + (c.header || '(no heading)'))),
    rows: p.rows,
    ...(p.more !== null ? { next_start_row: p.more, note: 'There are more rows: call again with start_row ' + p.more + ' and the same filter.' } : { end: true })
  };
}

export function findRows(a: { workbook?: unknown; sheet?: unknown; value?: unknown; column?: unknown; exact?: unknown; columns?: unknown }) {
  const book = findBook(a.workbook);
  const tab = findSheet(book, a.sheet);
  const want = String(a.value === undefined || a.value === null ? '' : a.value).trim();
  if (!want) throw new ToolError('Which value should be looked for?');
  const where = a.column !== undefined && a.column !== null && String(a.column).trim() !== '' ? [findColumn(tab, a.column)] : columnsOf(tab);
  const cols = pick(tab, a.columns);
  const exact = a.exact !== false;
  const last = tab.lastRow();
  function* walk(): Generator<number> {
    for (let r = 2; r <= last; r++) {
      if (where.some((c) => test(cellText(tab, r, c.col), exact ? 'equals' : 'contains', want))) yield r;
    }
  }
  const p = page(tab, cols, walk(), LIMITS.rows);
  return {
    workbook: book.name, sheet: tab.name, looked_for: want, in: where.length === 1 ? where[0].letter + ' ' + where[0].header : 'every column',
    columns: ['row'].concat(cols.map((c) => c.letter + ' ' + (c.header || '(no heading)'))),
    rows: p.rows,
    ...(p.more !== null ? { note: 'More rows match than fit here (the first ' + p.rows.length + ' are shown). Narrow it with read_rows and a filter.' }
      : p.rows.length ? {} : { note: 'No row matches. ' + (exact ? 'This looked for the whole value; set exact to false to match part of a cell.' : '') })
  };
}
