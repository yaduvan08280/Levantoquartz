/**
 * The connector's writes. A change is always two steps.
 *
 *   propose   Nothing is changed. The cells, what each holds now and what
 *             it would hold, are kept here under a short-lived id, and the
 *             before-and-after is the answer.
 *   apply     Takes that id and nothing else, so what is applied is exactly
 *             what was shown. It is refused if any of those cells no longer
 *             holds what the proposal saw, or if its row has moved or been
 *             edited since: the proposal was about other data.
 *   undo      Puts a whole applied batch back, under the same checks.
 *
 * The write itself is the sheet editor's (routes/mono.ts, applyEdit): the
 * bridge parses each value as typed input, leaves calculated columns alone,
 * and every cell goes into the change log under the person's name, marked
 * as having come through the connector.
 *
 * Limits: existing rows only (no new rows, no deleting), never the heading
 * row, never a calculated column, at most LIMITS.cells cells at a time.
 */
import crypto from 'node:crypto';
import { pool } from '../db.js';
import { bridge } from '../app.js';
import type { Tab } from '../store/workbook.js';
import { type Cell, editValue, parseEntered, isEmpty, formatDate } from '../store/values.js';
import { BridgeError, type Change } from '../mono/bridge.js';
import { isDefectColumn, isDefectSource } from '../store/defects.js';
import { applyEdit } from '../routes/mono.js';
import { LIMITS } from './settings.js';
import { shortId, type Session } from './store.js';
import { ToolError, findBook, findSheet, findColumn, sheetsOf, tabReadOnly, tabClosed, columnClosed, shown, redact, isCopyOfAnswer, cellName, cellText, books } from './access.js';

export const MARK = 'claude-connector';

type Kind = '' | 's' | 'n' | 'b' | 'd';
const kindOf = (v: Cell): Kind => (isEmpty(v) ? '' : v instanceof Date ? 'd' : typeof v === 'number' ? 'n' : typeof v === 'boolean' ? 'b' : 's');

/** What the cell would show for editing after `raw` is typed into it: the store's own reading of typed input. */
function after(tab: Tab, row: number, col: number, raw: string): string {
  if (raw === '') return '';
  if (tab.format(row, col) === '@') return raw;
  return editValue(parseEntered(raw).v);
}

/** What to type so that the cell holds `text` again, as the kind of value it was. */
function typedFor(tab: Tab, row: number, col: number, text: string, kind: Kind): string {
  if (text === '' || tab.format(row, col) === '@') return text;
  const p = parseEntered(text).v;
  /* Text that typing would turn into a number or a date ("0497", a code)
     goes back as text: a leading apostrophe says so, as in any sheet. */
  if ((kind === 's' && typeof p !== 'string') || editValue(p) !== text) return "'" + text;
  return text;
}

/* ------------------------------------------------------------ anchors -- */

/*
 * A cell is named by its position. Between a proposal and its apply (or an
 * apply and its undo) a sort, an inserted or a deleted row can put another
 * record at that position, and it may well hold the same value in that cell.
 * So each row is remembered by what its other filled cells held: where those
 * are no longer the same, the row is not the one that was meant.
 * Cells that were empty then and have been filled in since do not count
 * (work on the record carried on), and cells the app works out from others
 * never do: calculated columns, Q.C. Final's "Defect 1" … "Defect 6" (which
 * follow "Defects" a moment after it is written) and the Container Tracker's
 * "Current Step".
 */
interface Anchor { mask: string; hash: string }
/** A cell the app writes by itself a moment after another cell of its row is written: it follows the row, it does not identify it. */
function workedOut(tab: Tab, col: number): boolean {
  if (isDefectColumn(tab, col)) return true;
  /* The Container Tracker's own note of where a container stands and when it was last saved. */
  return tab.book === 'tracker' && tab.name === 'Containers' && /^(current step|last updated)$/i.test(editValue(tab.get(1, col)).trim());
}
function anchorOf(tab: Tab, row: number, skip: Set<number>): Anchor {
  const line = tab.rows[row - 1] || [];
  const bits = Buffer.alloc(Math.ceil(line.length / 8));
  const h = crypto.createHash('sha256');
  for (let c = 1; c <= line.length; c++) {
    if (skip.has(c) || isEmpty(line[c - 1]) || tab.isComputed(row, c) || workedOut(tab, c)) continue;
    bits[(c - 1) >> 3] |= 1 << ((c - 1) & 7);
    h.update(c + '\u0001' + editValue(line[c - 1] as Cell) + '\u0002');
  }
  return { mask: bits.toString('base64'), hash: h.digest('hex').slice(0, 24) };
}
function anchorHolds(tab: Tab, row: number, a: Anchor): boolean {
  const bits = Buffer.from(a.mask, 'base64');
  const h = crypto.createHash('sha256');
  for (let c = 1; c <= bits.length * 8; c++) {
    if (!(bits[(c - 1) >> 3] & (1 << ((c - 1) & 7)))) continue;
    h.update(c + '\u0001' + editValue(tab.get(row, c)) + '\u0002');
  }
  return h.digest('hex').slice(0, 24) === a.hash;
}

/* ---------------------------------------------------------- proposals -- */

interface PCell { row: number; col: number; head: string; before: string; raw: string; after: string }
interface Proposal {
  id: string; username: string; session: string; until: number; note: string;
  book: string; tabBook: string; tabName: string; cells: PCell[]; anchors: Map<number, Anchor>;
}
const proposals = new Map<string, Proposal>();

function sweep(): void {
  const now = Date.now();
  for (const [k, p] of proposals) if (p.until < now) proposals.delete(k);
}
setInterval(sweep, 60000).unref();

function rawOf(v: unknown, where: string): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') { if (v.length > 5000) throw new ToolError(where + ': a value can be at most 5,000 characters.'); return v; }
  if (typeof v === 'number') { if (!isFinite(v)) throw new ToolError(where + ': not a number.'); return String(v); }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  throw new ToolError(where + ': a value is text, a number, true/false, or null to empty the cell.');
}

function writable(tab: Tab): void {
  const closed = tabClosed(tab);
  if (closed) throw new ToolError('"' + tab.name + '" holds ' + closed + ' and cannot be changed through this connector.');
  const ro = tabReadOnly(tab);
  if (ro) throw new ToolError('"' + tab.name + '" is ' + ro + ': it can be read here, not changed.');
}

const heading = (tab: Tab, col: number) => editValue(tab.get(1, col)).replace(/\s+/g, ' ').trim();

/**
 * One cell's before and after, as the preview shows them. The preview is what
 * the person agrees to, so it must show the change itself. Short values are
 * shown whole. Of a long value, the part that differs is shown, with what is
 * around it and how long each side is: cutting both at the same place could
 * show two identical pieces of a value that changes further on.
 */
function pair(before: string, after: string): [string, string] {
  const WHOLE = 160, AROUND = 40, MOST = 400;
  if (before.length <= WHOLE && after.length <= WHOLE) return [redact(before), redact(after)];
  let i = 0;
  while (i < before.length && i < after.length && before[i] === after[i]) i++;
  let eb = before.length, ea = after.length;
  while (eb > i && ea > i && before[eb - 1] === after[ea - 1]) { eb--; ea--; }
  const from = Math.max(0, i - AROUND);
  const piece = (t: string, end: number) => {
    const to = Math.min(t.length, end + AROUND, from + MOST);
    return (from > 0 ? '…' : '') + t.slice(from, to) + (to < t.length ? '…' : '') + ' [the part that changes, from character ' + (i + 1) + '; ' + t.length + ' characters in all]';
  };
  return [redact(piece(before, eb)), redact(piece(after, ea))];
}

/** The before-and-after of a set of cells, grouped by column to keep it short. */
function preview(tab: Tab, cells: { row: number; col: number; before: string; after: string }[]): { column: string; cells: (string | number)[][] }[] {
  const by = new Map<number, (string | number)[][]>();
  for (const c of cells) {
    let l = by.get(c.col);
    if (!l) { l = []; by.set(c.col, l); }
    l.push([c.row, ...pair(c.before, c.after)]);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([col, list]) => ({
    column: cellName(1, col).replace(/1$/, '') + ' ' + (editValue(tab.get(1, col)) || '(no heading)'),
    cells: list.sort((a, b) => Number(a[0]) - Number(b[0]))
  }));
}

export function propose(who: Session, a: { workbook?: unknown; sheet?: unknown; changes?: unknown; note?: unknown }) {
  sweep();
  const book = findBook(a.workbook);
  const tab = findSheet(book, a.sheet);
  writable(tab);
  if (!Array.isArray(a.changes) || !a.changes.length) throw new ToolError('"changes" is a list of cells to change, each {row, column, value}.');
  if (a.changes.length > LIMITS.cells) {
    throw new ToolError('That is ' + a.changes.length + ' cells. One proposal can change at most ' + LIMITS.cells + ': split it into smaller proposals.');
  }
  const last = tab.lastRow();
  const seen = new Set<string>();
  const cells: PCell[] = [];
  const notes: string[] = [];
  let unchanged = 0;
  for (let i = 0; i < a.changes.length; i++) {
    const ch: any = a.changes[i] || {};
    const row = Number(ch.row);
    const where = 'Change ' + (i + 1);
    if (!Number.isInteger(row)) throw new ToolError(where + ': "row" is the row number in the sheet, as read_rows gives it.');
    if (row === 1) throw new ToolError(where + ': row 1 holds the column headings, which the apps find their columns by. Headings cannot be changed through this connector.');
    if (row < 2 || row > last) {
      throw new ToolError(where + ': "' + tab.name + '" has data in rows 2 to ' + last + '. This connector corrects existing rows; it does not add new ones.');
    }
    const col = findColumn(tab, ch.column);
    if (columnClosed(col.header)) throw new ToolError(where + ': the column "' + col.header + '" cannot be changed through this connector.');
    if (tab.isComputed(row, col.col)) {
      throw new ToolError(where + ': column ' + col.letter + ' "' + col.header + '" is calculated by the app from other columns and cannot be changed. Correct the columns it is worked out from.');
    }
    const key = row + ',' + col.col;
    if (seen.has(key)) throw new ToolError(where + ': cell ' + cellName(row, col.col) + ' appears twice in this proposal.');
    seen.add(key);
    let raw = rawOf(ch.value, where);
    /* In a cell kept as text nothing is parsed, so the apostrophe that means "keep this as text" has no work to do there. */
    if (raw.charAt(0) === "'" && tab.format(row, col.col) === '@') raw = raw.slice(1);
    if (isCopyOfAnswer(raw)) {
      throw new ToolError(where + ': that value is a shortened or blanked copy of a cell, as an answer showed it ("… (N characters)" or "(hidden)"), not the cell\'s real text. ' +
        'Read the cell with read_rows and full_text, and give the whole new value.');
    }
    if (redact(raw) !== raw) throw new ToolError(where + ': that value looks like a password, token or key. Such values cannot be written through this connector.');
    const before = cellText(tab, row, col.col);
    const then = after(tab, row, col.col, raw);
    if (then === before) { unchanged++; continue; }
    if (then !== raw && !(raw.charAt(0) === "'" && then === raw.slice(1)) && notes.length < 12) {
      notes.push(cellName(row, col.col) + ': "' + shown(raw) + '" will be stored as "' + shown(then) + '", the way typing it into the sheet would. To keep text exactly as written, start the value with an apostrophe (\').');
    }
    if (redact(before) !== before && notes.length < 12) notes.push(cellName(row, col.col) + ': part of what this cell holds now looks like a secret and is shown as (hidden). All of it will be replaced.');
    if (isDefectSource(tab, col.col) && !notes.some((n) => n.startsWith('"Defect 1"'))) notes.unshift('"Defect 1" to "Defect 6" of each of these rows are worked out again from the new "Defects" when it is applied.');
    cells.push({ row, col: col.col, head: heading(tab, col.col), before, raw, after: then });
  }
  if (!cells.length) {
    return { nothing_to_change: true, note: 'Every one of those ' + unchanged + ' cell(s) already holds that value. No proposal was made.' };
  }
  const held = [...proposals.values()].filter((p) => p.session === who.id);
  if (held.length >= LIMITS.proposalsHeld) proposals.delete(held.sort((x, y) => x.until - y.until)[0].id);

  const targets = new Map<number, Set<number>>();
  for (const c of cells) { let s = targets.get(c.row); if (!s) { s = new Set(); targets.set(c.row, s); } s.add(c.col); }
  const anchors = new Map<number, Anchor>();
  for (const [row, cols] of targets) anchors.set(row, anchorOf(tab, row, cols));

  const p: Proposal = {
    id: shortId('p_'), username: who.username, session: who.id, until: Date.now() + LIMITS.proposalMs,
    note: String(a.note === undefined || a.note === null ? '' : a.note).slice(0, 300),
    book: book.id, tabBook: tab.book, tabName: tab.name, cells, anchors
  };
  proposals.set(p.id, p);
  return {
    proposal_id: p.id, expires_in_minutes: Math.round(LIMITS.proposalMs / 60000),
    workbook: book.name, sheet: tab.name, cells_to_change: cells.length, rows: targets.size,
    ...(unchanged ? { already_as_asked: unchanged } : {}),
    changes: preview(tab, cells), each_cell_is: '[row, before, after]',
    ...(notes.length ? { notes } : {}),
    next: 'NOTHING HAS BEEN CHANGED YET. Show this before-and-after to the person. Only when they agree, call apply_proposal with proposal_id "' + p.id + '".'
  };
}

/* ---------------------------------------------------------- the write -- */

/** One cell of a batch: where, what it held (o), what was written (n), the kind of value it held, its column's heading, and for a date the exact moment it held. */
interface BCell { r: number; c: number; o: string; n: string; k: Kind; h?: string; x?: number }

/** Why these cells cannot be written now, cell by cell; empty if they can. */
function stale(tab: Tab, cells: { row: number; col: number; expect: string; head?: string }[], anchors: Map<number, Anchor>): string[] {
  const out: string[] = [];
  const rows = new Set<number>();
  const moved = new Set<number>();
  for (const c of cells) {
    /* A column inserted or moved since puts another column at this letter: the heading says which column was meant. */
    const head = heading(tab, c.col);
    if ((c.head !== undefined && head !== c.head) || columnClosed(head)) {
      if (!moved.has(c.col)) out.push('column ' + cellName(1, c.col).replace(/1$/, '') + ' is not the column it was' + (c.head ? ' (it was headed "' + c.head + '")' : ''));
      moved.add(c.col);
      continue;
    }
    const now = c.row <= tab.lastRow() ? cellText(tab, c.row, c.col) : '';
    if (now !== c.expect) out.push(cellName(c.row, c.col) + ' held "' + shown(c.expect) + '" and now holds "' + shown(now) + '"');
    else if (tab.isComputed(c.row, c.col)) out.push(cellName(c.row, c.col) + ' is now a calculated cell');
    rows.add(c.row);
  }
  for (const row of rows) {
    const a = anchors.get(row);
    if (a && !anchorHolds(tab, row, a)) out.push('row ' + row + ' has been edited or moved since (its other cells are not what they were)');
  }
  return out;
}

async function write(who: Session, bookId: string, sheet: { book: string; name: string }, cells: { row: number; col: number; expect: string; raw: string; head?: string; exact?: Cell }[],
  anchors: Map<number, Anchor>, note: string, undoOf: string | null): Promise<{ batch: string; cells: BCell[]; tab: Tab } | { refused: string[] }> {
  const batch = shortId('b_');
  /* A record begun and never finished (the server stopped in between) holds no cells and is of no use. */
  await pool.query(`DELETE FROM connector_batches WHERE status = 'pending' AND at < now() - interval '1 hour'`);
  await pool.query(`INSERT INTO connector_batches(id, actor, session_id, book, tab, note, cells, undo_of) VALUES ($1,$2,$3,$4,$5,$6,'[]'::jsonb,$7)`,
    [batch, who.username, who.id, bookId, sheet.name, note, undoOf]);
  let refused: string[] = [];
  const kinds = new Map<string, Kind>();
  let written: Tab | null = null;
  let wrote: BCell[] = [];
  const post: Record<string, Anchor> = {};
  const save = () => pool.query(`UPDATE connector_batches SET cells = $2, anchors = $3, status = 'applied', at = now() WHERE id = $1`, [batch, JSON.stringify(wrote), JSON.stringify(post)]);
  try {
    await applyEdit(who.username, bookId, () => {
      /* Checked and written in one go, with nothing able to come between. The
         sheet is looked up now, not earlier: an import or a restore in the
         meantime would have put other data under the same name. */
      const tab = sheetsOf(bookId).find((t) => t.book === sheet.book && t.name === sheet.name);
      if (!tab) { refused = ['the sheet "' + sheet.name + '" is no longer there']; return []; }
      written = tab;
      writable(tab);
      refused = stale(tab, cells, anchors);
      if (refused.length) return [];
      const moments = new Map<string, number>();
      for (const c of cells) {
        const held = tab.get(c.row, c.col);
        kinds.set(c.row + ',' + c.col, kindOf(held));
        if (held instanceof Date) moments.set(c.row + ',' + c.col, held.getTime());
      }
      const { patch } = bridge.valuePatch(tab, cells.map((c) => ({ row: c.row, col: c.col, raw: c.raw })));
      /* An undo puts back the very value that was there, not only what its text reads as. */
      const exact = new Map<string, Cell>();
      for (const c of cells) if (c.exact !== undefined) exact.set(bridge.exactKey(tab, c.row, c.col), c.exact);
      let made: Change[];
      bridge.exact = exact.size ? exact : null;
      try { made = bridge.applyPatch(bookId, patch, bridge.version(bookId), 'connector-' + who.id); } finally { bridge.exact = null; }
      /* How each row looks at this very moment, for the undo to check against later. */
      const rows = new Map<number, Set<number>>();
      for (const c of made) if (c.row > 0) { let x = rows.get(c.row); if (!x) { x = new Set(); rows.set(c.row, x); } x.add(c.col); }
      for (const [row, cols] of rows) post[row] = anchorOf(tab, row, cols);
      /* What was written, noted here and now: from this point the data has changed, whatever happens after. */
      const heads = new Map(cells.map((c) => [c.col, c.head !== undefined ? c.head : heading(tab, c.col)]));
      wrote = made.filter((c) => c.row > 0).map((c) => ({ r: c.row, c: c.col, o: c.old, n: c.neu, k: kinds.get(c.row + ',' + c.col) || '', h: heads.get(c.col),
        ...(moments.has(c.row + ',' + c.col) ? { x: moments.get(c.row + ',' + c.col) } : {}) }));
      return made;
    }, { via: MARK, batch, session: who.id });
  } catch (e) {
    /* If the cells were written and something after that failed (the change log, telling the other screens),
       the batch is still kept, so that what changed can be seen and undone. */
    if (wrote.length) { try { await save(); } catch { /* nothing more can be done from here */ } }
    else await pool.query('DELETE FROM connector_batches WHERE id = $1', [batch]);
    if (e instanceof ToolError) throw e;
    if (e instanceof BridgeError) throw new ToolError('The sheet is being rearranged by someone else at this moment. Nothing was changed. Read the rows again and make a new proposal.');
    throw e;
  }
  if (refused.length || !wrote.length || !written) {
    await pool.query('DELETE FROM connector_batches WHERE id = $1', [batch]);
    return { refused: refused.length ? refused : ['the sheet refused every one of these cells'] };
  }
  await save();
  return { batch, cells: wrote, tab: written };
}

export async function apply(who: Session, a: { proposal_id?: unknown }) {
  sweep();
  const id = String(a.proposal_id || '').trim();
  const p = proposals.get(id);
  if (!p || p.username !== who.username) {
    throw new ToolError('There is no proposal "' + id + '" waiting. A proposal lasts ' + Math.round(LIMITS.proposalMs / 60000) + ' minutes and can be applied once. Make a new one with propose_changes.');
  }
  proposals.delete(id);                                   // once, whatever happens next
  const tab = sheetsOf(p.book).find((t) => t.book === p.tabBook && t.name === p.tabName);
  if (!tab) throw new ToolError('The sheet "' + p.tabName + '" is no longer there under that name. Nothing was changed.');
  const res = await write(who, p.book, { book: tab.book, name: tab.name }, p.cells.map((c) => ({ row: c.row, col: c.col, expect: c.before, raw: c.raw, head: c.head })), p.anchors, p.note, null);
  if ('refused' in res) {
    return {
      applied: false, nothing_was_changed: true,
      why: 'The data changed after the proposal was made, so the proposal no longer describes it.',
      changed_since: res.refused.slice(0, 20), ...(res.refused.length > 20 ? { and_more: res.refused.length - 20 } : {}),
      next: 'Read those rows again and make a new proposal.'
    };
  }
  const cells = res.cells;
  const want = new Map(p.cells.map((c) => [c.row + ',' + c.col, c.after]));
  const off = cells.filter((c) => want.get(c.r + ',' + c.c) !== c.n).map((c) => cellName(c.r, c.c) + ' now holds "' + shown(c.n) + '"');
  const missing = p.cells.filter((c) => !cells.some((x) => x.r === c.row && x.c === c.col)).map((c) => cellName(c.row, c.col));
  return {
    applied: true, batch_id: res.batch, sheet: tab.name, cells_changed: cells.length,
    ...(off.length ? { differs_from_preview: off.slice(0, 20) } : {}),
    ...(missing.length ? { not_changed: missing.slice(0, 20) } : {}),
    note: 'Recorded in the change log under ' + who.username + '. To put all of it back, call undo_batch with batch_id "' + res.batch + '".'
  };
}

export async function undo(who: Session, a: { batch_id?: unknown }) {
  const id = String(a.batch_id || '').trim();
  const r = await pool.query(`SELECT id, book, tab, cells, anchors, status, undone_at, undone_in, note FROM connector_batches WHERE id = $1`, [id]);
  const b = r.rows[0];
  if (!b || b.status !== 'applied') throw new ToolError('There is no applied batch "' + id + '". recent_changes lists the batches and their ids.');
  if (b.undone_at) throw new ToolError('Batch ' + id + ' was already undone' + (b.undone_in ? ' (by batch ' + b.undone_in + ')' : '') + '.');
  if (!books().some((x) => x.id === b.book)) throw new ToolError('The workbook of batch ' + id + ' is no longer there.');
  const tab = sheetsOf(b.book).find((t) => t.name === b.tab);
  if (!tab) throw new ToolError('The sheet "' + b.tab + '" is no longer there under that name, so batch ' + id + ' cannot be undone from here.');
  const was: BCell[] = b.cells || [];
  const anchors = new Map<number, Anchor>(Object.entries(b.anchors || {}).map(([k, v]) => [Number(k), v as Anchor]));
  const res = await write(who, b.book, { book: tab.book, name: tab.name },
    was.map((c) => ({ row: c.r, col: c.c, expect: c.n, raw: typedFor(tab, c.r, c.c, c.o, c.k), head: c.h,
      ...(c.k === 'd' && typeof c.x === 'number' ? { exact: new Date(c.x) } : {}) })), anchors, 'Undo of ' + id, id);
  if ('refused' in res) {
    return {
      undone: false, nothing_was_changed: true,
      why: 'A batch is undone as a whole, and only while every cell still holds what the batch wrote and its rows have not been edited or moved since.',
      changed_since: res.refused.slice(0, 20), ...(res.refused.length > 20 ? { and_more: res.refused.length - 20 } : {}),
      next: 'Read those rows and correct them with a new proposal instead.'
    };
  }
  const cells = res.cells;
  await pool.query('UPDATE connector_batches SET undone_at = now(), undone_by = $2, undone_in = $3 WHERE id = $1', [id, who.username, res.batch]);
  const off = cells.filter((c) => { const o = was.find((x) => x.r === c.r && x.c === c.c); return !o || o.o !== c.n; })
    .map((c) => cellName(c.r, c.c) + ' now holds "' + shown(c.n) + '"');
  return {
    undone: true, batch_id: id, sheet: tab.name, cells_put_back: cells.length, undo_recorded_as: res.batch,
    ...(off.length ? { not_exactly_as_before: off.slice(0, 20) } : {}),
    note: 'Every cell of batch ' + id + ' holds what it held before. The undo is itself in the change log (batch ' + res.batch + ').'
  };
}

/* ------------------------------------------------------------ history -- */

const when = (d: unknown) => formatDate(new Date(d as any), 'dd MMM yyyy HH:mm');

export async function recent(a: { limit?: unknown; batch_id?: unknown }) {
  const id = String(a.batch_id || '').trim();
  if (id) {
    const r = await pool.query(`SELECT id, at, actor, book, tab, note, cells, undo_of, undone_at, undone_by, undone_in FROM connector_batches WHERE id = $1 AND status = 'applied'`, [id]);
    const b = r.rows[0];
    if (!b) throw new ToolError('There is no applied batch "' + id + '".');
    const cells: BCell[] = b.cells || [];
    const closed = columnsHidden(b.book, b.tab);
    return {
      batch_id: b.id, at: when(b.at), by: b.actor, workbook: bridge.bookName(b.book), sheet: b.tab, ...(b.note ? { note: shown(b.note) } : {}),
      ...(b.undo_of ? { is_the_undo_of: b.undo_of } : {}), ...(b.undone_at ? { undone: when(b.undone_at) + ' by ' + b.undone_by + ' (batch ' + b.undone_in + ')' } : {}),
      cells: cells.slice(0, LIMITS.cells).map((c) => [cellName(c.r, c.c), closed(c.c) ? '(hidden)' : shown(c.o), closed(c.c) ? '(hidden)' : shown(c.n)]),
      each_cell_is: '[cell, before, after]'
    };
  }
  const limit = Math.max(1, Math.min(50, Math.floor(Number(a.limit)) || 15));
  const r = await pool.query(`SELECT id, at, actor, book, tab, note, jsonb_array_length(cells) AS n, undo_of, undone_at, undone_in
    FROM connector_batches WHERE status = 'applied' ORDER BY at DESC LIMIT $1`, [limit]);
  return {
    batches: r.rows.map((b: any) => ({
      batch_id: b.id, at: when(b.at), by: b.actor, workbook: bridge.bookName(b.book), sheet: b.tab, cells: b.n,
      ...(b.note ? { note: shown(b.note) } : {}), ...(b.undo_of ? { is_the_undo_of: b.undo_of } : {}), ...(b.undone_at ? { undone_by_batch: b.undone_in } : {})
    })),
    note: r.rows.length ? 'Call recent_changes with a batch_id to see its cells, before and after.' : 'Nothing has been changed through the connector yet.'
  };
}

/** For a past batch: is this column one that is never shown? (Its sheet may have changed since.) */
function columnsHidden(bookId: string, tabName: string): (col: number) => boolean {
  const tab = sheetsOf(bookId).find((t) => t.name === tabName);
  if (!tab) return () => true;
  return (col) => columnClosed(editValue(tab.get(1, col)));
}

/** For the admin panel: the latest batches. */
export async function recentForPanel(limit = 20) {
  const r = await pool.query(`SELECT id, at, actor, book, tab, note, jsonb_array_length(cells) AS n, undo_of, undone_at, undone_by
    FROM connector_batches WHERE status = 'applied' ORDER BY at DESC LIMIT $1`, [limit]);
  return r.rows.map((b: any) => ({
    id: b.id, at: new Date(b.at).toISOString(), actor: b.actor, workbook: bridge.bookName(b.book), sheet: b.tab, cells: b.n,
    note: b.note || '', undoOf: b.undo_of || null, undone: b.undone_at ? new Date(b.undone_at).toISOString() : null, undoneBy: b.undone_by || null
  }));
}
