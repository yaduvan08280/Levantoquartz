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
/** `y` is the wanted value as a number or a moment, worked out once for the whole scan (null if it is neither). */
function test(cell: string, op: string, want: string, y: number | null): boolean {
  const a = cell.trim().toLowerCase(), b = want.trim().toLowerCase();
  switch (op) {
    case 'is_empty': return a === '';
    case 'not_empty': return a !== '';
    case 'contains': return a.includes(b);
    case 'not_contains': return !a.includes(b);
    case 'starts_with': return a.startsWith(b);
    case 'equals': case 'not_equals': {
      const eq = a === b || (y !== null && comparable(cell) === y);
      return op === 'equals' ? eq : !eq;
    }
    default: {
      if (y === null) return false;
      const x = comparable(cell);
      if (x === null) return false;
      return op === 'greater_than' ? x > y : op === 'less_than' ? x < y : op === 'at_least' ? x >= y : x <= y;
    }
  }
}
function compile(tab: Tab, filters: unknown): { col: number; op: string; want: string; y: number | null }[] {
  if (filters === undefined || filters === null) return [];
  if (!Array.isArray(filters)) throw new ToolError('"filter" is a list of conditions, each {column, op, value}.');
  if (filters.length > 12) throw new ToolError('At most 12 conditions in one filter.');
  return filters.map((f: any) => {
    const op = String((f && f.op) || 'equals').toLowerCase();
    if (!OPS.includes(op)) throw new ToolError('There is no comparison "' + op + '". Use one of: ' + OPS.join(', ') + '.');
    const want = f && f.value !== undefined && f.value !== null ? String(f.value) : '';
    return { col: findColumn(tab, f && f.column).col, op, want, y: comparable(want) };
  });
}

/* -------------------------------------------------------------- rows -- */

function pick(tab: Tab, names: unknown): Column[] {
  if (names === undefined || names === null || (Array.isArray(names) && !names.length)) return columnsOf(tab);
  if (!Array.isArray(names)) throw new ToolError('"columns" is a list of headings or letters.');
  if (names.length > 200) throw new ToolError('At most 200 columns at a time.');
  return names.map((n) => findColumn(tab, n));
}

/*
 * A scan of a very large sheet is done a slice at a time: the server answers
 * every other screen from the same thread, so one question may not hold it
 * for long. A scan that runs out of time stops and says where to go on from.
 */
function* scan(from: number, to: number, step: 1 | -1, match: (row: number) => boolean): Generator<number> {
  const t0 = Date.now();
  let n = 0;
  for (let r = from; step > 0 ? r <= to : r >= to; r += step) {
    if ((++n & 1023) === 0 && Date.now() - t0 > LIMITS.scanMs) { yield -r; return; }      // out of time: carry on from row r
    if (match(r)) yield r;
  }
}

function page(tab: Tab, cols: Column[], rows: Iterable<number>, limit: number, cellMax?: number): { rows: (string | number)[][]; more: number | null; paused: boolean } {
  const out: (string | number)[][] = [];
  let size = 0, more: number | null = null, paused = false;
  for (const r of rows) {
    if (r < 0) { more = -r; paused = true; break; }
    if (out.length >= limit || size > LIMITS.answerChars - 6000) { more = r; break; }
    const line: (string | number)[] = [r];
    for (const c of cols) { const v = shown(cellText(tab, r, c.col), cellMax); line.push(v); size += v.length + 3; }
    size += 8;
    out.push(line);
  }
  return { rows: out, more, paused };
}

export function readRows(a: { workbook?: unknown; sheet?: unknown; columns?: unknown; filter?: unknown; start_row?: unknown; limit?: unknown; newest_first?: unknown; full_text?: unknown }) {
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
  const walk = scan(start, newest ? 2 : last, newest ? -1 : 1, (r) => conds.every((c) => test(cellText(tab, r, c.col), c.op, c.want, c.y)));
  /* In full: for a long cell that is to be corrected. Otherwise a long cell is cut short, and says so. */
  const p = page(tab, cols, last >= 2 ? walk : [], limit, a.full_text === true ? 5000 : undefined);
  return {
    workbook: book.name, sheet: tab.name, data_rows: dataRows(tab),
    columns: ['row'].concat(cols.map((c) => c.letter + ' ' + (c.header || '(no heading)'))),
    rows: p.rows,
    ...(p.more !== null ? { next_start_row: p.more, note: (p.paused ? 'This is a large sheet and the search stopped part-way, at row ' + p.more + '. ' : 'There are more rows. ') +
      'Call again with start_row ' + p.more + ' and the same filter' + (newest ? ' and newest_first' : '') + '.' } : { end: true })
  };
}

export function findRows(a: { workbook?: unknown; sheet?: unknown; value?: unknown; column?: unknown; exact?: unknown; columns?: unknown; start_row?: unknown }) {
  const book = findBook(a.workbook);
  const tab = findSheet(book, a.sheet);
  const want = String(a.value === undefined || a.value === null ? '' : a.value).trim();
  if (!want) throw new ToolError('Which value should be looked for?');
  const where = a.column !== undefined && a.column !== null && String(a.column).trim() !== '' ? [findColumn(tab, a.column)] : columnsOf(tab);
  const cols = pick(tab, a.columns);
  const exact = a.exact !== false;
  const last = tab.lastRow();
  const y = comparable(want), op = exact ? 'equals' : 'contains';
  let start = Math.floor(Number(a.start_row));
  if (!(start >= 2)) start = 2;
  const p = page(tab, cols, scan(start, last, 1, (r) => where.some((c) => test(cellText(tab, r, c.col), op, want, y))), LIMITS.rows);
  return {
    workbook: book.name, sheet: tab.name, looked_for: want, in: where.length === 1 ? where[0].letter + ' ' + where[0].header : 'every column',
    columns: ['row'].concat(cols.map((c) => c.letter + ' ' + (c.header || '(no heading)'))),
    rows: p.rows,
    ...(p.more !== null ? { next_start_row: p.more, note: (p.paused ? 'This is a large sheet and the search stopped part-way, at row ' + p.more + '. ' : 'More rows match than fit here. ') +
        'Call again with start_row ' + p.more + ' to go on' + (where.length > 1 ? ', or name the column to look in, which is much quicker.' : '.') }
      : p.rows.length ? { end: true } : { end: true, note: 'No row matches. ' + (exact ? 'This looked for the whole value; set exact to false to match part of a cell.' : '') })
  };
}
