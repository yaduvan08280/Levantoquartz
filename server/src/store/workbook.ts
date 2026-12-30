/**
 * The workbook: every tab of operational data, held in memory and written
 * through to Postgres.
 *
 * Why in memory. The whole plant's data is a few megabytes, and every screen
 * in the forms app is a handful of column scans (which slabs has Q.C. not
 * seen, is this bag already used). Against a spreadsheet each scan cost
 * seconds; against rows already in memory it costs microseconds, and there is
 * no cache to go stale. Postgres stays the source of truth: a request's
 * changes are committed in one transaction before the request is answered,
 * and the process reloads from it on start.
 *
 * Rows and columns are 1-based on the public methods, like a sheet.
 */
import type pg from 'pg';
import {
  type Cell, type StoredCell, decodeCell, encodeCell, displayValue, parseEntered, isEmpty, cleanText
} from './values.js';

/** The production workbook, "New Base". */
export const MAIN = 'newbase';
const key = (book: string, name: string) => book + '\u0000' + name;

export type RowFormats = Record<number, string>;      // 0-based column -> number format

export interface ComputedRange {
  /** 1-based, inclusive. lastCol/lastRow of 0 mean "to the end". */
  firstRow: number; firstCol: number; lastCol: number;
}

export class Tab {
  id: number | null = null;
  name: string;
  /** The name this tab has in the database (null until first stored). */
  savedName: string | null = null;
  /** Which workbook this tab belongs to. */
  book = MAIN;
  position = 0;
  hidden = false;
  frozenRows = 0;
  frozenCols = 0;
  maxCols = 26;
  colFmt: Record<number, string> = {};                // 1-based column -> number format
  colWidths: Record<number, number> = {};
  /** Fill colour of row-1 cells, 1-based column -> '#rrggbb'. */
  headerBg: Record<number, string> = {};
  /** What the sheet editor keeps about this tab beyond values: its own sheet
      id, layout (widths, filters, frozen panes) and per-cell styling. */
  mono: { id?: string; meta?: Record<string, any>; cellx?: Record<string, any> } = {};

  /** Cells changed since the sheet editor was last told: row * 8192 + col. */
  touched = new Set<number>();
  /** Rows or columns moved, so positions can no longer be described cell by cell. */
  reshaped = false;
  rows: Cell[][] = [];
  fmts: (RowFormats | undefined)[] = [];

  /** Bumped on every stored change; computed columns key off it. */
  version = 0;
  /** Bumped when rows or columns are inserted or removed (row numbers moved). */
  structVersion = 0;
  /** Cells owned by a computed column: shown, never stored or edited. */
  computed: ComputedRange[] = [];
  /** Formula text reported for a computed column's anchor cell. */
  formulas = new Map<string, string>();

  dirtyRows = new Set<number>();                       // 0-based
  dirtyAll = false;
  dirtyMeta = false;
  deleted = false;

  private lastColCache = { version: -1, value: 0 };
  private cver = 0;                                    // bumps on computed writes too

  constructor(name: string) { this.name = name; }

  /* ----------------------------------------------------------- reads -- */

  get(row: number, col: number): Cell {
    const r = this.rows[row - 1];
    if (!r) return '';
    const v = r[col - 1];
    return v === undefined || v === null ? '' : v;
  }

  format(row: number, col: number): string | undefined {
    const f = this.fmts[row - 1];
    if (f && f[col - 1] !== undefined) return f[col - 1];
    return this.colFmt[col];
  }

  display(row: number, col: number): string {
    return displayValue(this.get(row, col), this.format(row, col));
  }

  lastRow(): number { return this.rows.length; }

  lastCol(): number {
    const key = this.version * 100003 + this.cver;
    if (this.lastColCache.version === key) return this.lastColCache.value;
    let max = 0;
    for (const r of this.rows) {
      if (!r) continue;
      let n = r.length;
      while (n > max && isEmpty(r[n - 1])) n--;
      if (n > max) max = n;
    }
    this.lastColCache = { version: key, value: max };
    return max;
  }

  gridCols(): number { return Math.max(this.maxCols, this.lastCol(), 1); }
  gridRows(): number { return Math.max(this.rows.length + 200, 1000); }

  isComputed(row: number, col: number): boolean {
    for (const c of this.computed) {
      if (row >= c.firstRow && col >= c.firstCol && (c.lastCol === 0 || col <= c.lastCol)) return true;
    }
    return false;
  }

  /* ---------------------------------------------------------- writes -- */

  private rowFor(row: number): Cell[] {
    while (this.rows.length < row) this.rows.push([]);
    return this.rows[row - 1] || (this.rows[row - 1] = []);
  }

  private trim(): void {
    let n = this.rows.length;
    while (n > 0) {
      const r = this.rows[n - 1];
      let empty = true;
      if (r) for (let i = 0; i < r.length; i++) if (!isEmpty(r[i])) { empty = false; break; }
      if (!empty) break;
      n--;
    }
    if (n < this.rows.length) {
      for (let i = n; i < this.rows.length; i++) this.dirtyRows.add(i);
      this.rows.length = n;
      if (this.fmts.length > n) this.fmts.length = n;
    }
  }

  /**
   * Called when a cell is given a different value, before it is stored: for
   * columns that are worked out from another column and must follow it
   * (store/defects.ts). Null unless something asked to be told.
   */
  static changed: ((tab: Tab, row: number, col: number, old: Cell) => void) | null = null;

  /** Store a value exactly as given (no parsing). */
  set(row: number, col: number, v: Cell, fmt?: string): void {
    if (row < 1 || col < 1) throw new Error('Cell out of range');
    const empty = isEmpty(v);
    if (empty && row > this.rows.length && fmt === undefined) return;
    const r = this.rowFor(row);
    while (r.length < col - 1) r.push('');
    if (Tab.changed) {
      /* Told only when the cell really holds something else afterwards, with what it held. */
      const old = r[col - 1] === undefined || r[col - 1] === null ? '' : r[col - 1];
      const now: Cell = empty ? '' : v;
      if (!(old === now || (old instanceof Date && now instanceof Date && old.getTime() === now.getTime()))) Tab.changed(this, row, col, old);
    }
    r[col - 1] = empty ? '' : v;
    this.touched.add(row * 8192 + col);
    if (fmt !== undefined) this.setFormat(row, col, fmt);
    this.dirtyRows.add(row - 1);
    this.version++;
    if (empty) this.trim();
  }

  /** Store a value the way typing it into the cell would (see values.ts). */
  setEntered(row: number, col: number, value: unknown): void {
    const current = this.format(row, col);
    if (current === '@') {
      this.set(row, col, value === null || value === undefined ? '' : String(value));
      return;
    }
    const p = parseEntered(value);
    this.set(row, col, p.v, p.f && !current ? p.f : undefined);
  }

  setFormat(row: number, col: number, fmt: string): void {
    if (row > this.rows.length) return;                 // formats never create rows
    while (this.fmts.length < row) this.fmts.push(undefined);
    const f = this.fmts[row - 1] || (this.fmts[row - 1] = {});
    if (fmt === '' || fmt === undefined) delete f[col - 1]; else f[col - 1] = fmt;
    this.dirtyRows.add(row - 1);
  }

  setColFormat(col: number, fmt: string): void {
    if (fmt) this.colFmt[col] = fmt; else delete this.colFmt[col];
    this.dirtyMeta = true;
  }

  /** Write a cell a computed column owns: visible, but not stored. */
  setComputed(row: number, col: number, v: Cell): void {
    const empty = isEmpty(v);
    if (empty && row > this.rows.length) return;
    const r = this.rowFor(row);
    while (r.length < col - 1) r.push('');
    const old = r[col - 1];
    const next = empty ? '' : v;
    const same = old === next || (isEmpty(old) && empty) ||
      (old instanceof Date && next instanceof Date && old.getTime() === next.getTime());
    if (same) return;
    r[col - 1] = next;
    this.touched.add(row * 8192 + col);
    this.cver++;
  }

  /** Replace a computed column from `firstRow` down with `values`, clearing the rest. */
  setComputedColumn(col: number, firstRow: number, values: Cell[]): void {
    for (let i = 0; i < values.length; i++) this.setComputed(firstRow + i, col, values[i]);
    for (let r = firstRow + values.length; r <= this.rows.length; r++) {
      const row = this.rows[r - 1];
      if (row && !isEmpty(row[col - 1])) { row[col - 1] = ''; this.touched.add(r * 8192 + col); }
    }
    this.cver++;
  }

  /** Drop trailing rows left empty after computed columns shrank. */
  trimComputed(): void {
    let n = this.rows.length;
    while (n > 0) {
      const r = this.rows[n - 1];
      let empty = true;
      if (r) for (let i = 0; i < r.length; i++) if (!isEmpty(r[i])) { empty = false; break; }
      if (!empty) break;
      n--;
    }
    this.rows.length = n;
    if (this.fmts.length > n) this.fmts.length = n;
  }

  appendRow(values: unknown[]): number {
    const row = this.rows.length + 1;
    values.forEach((v, i) => { if (!isEmpty(v)) this.setEntered(row, i + 1, v); });
    return row;
  }

  insertRows(beforeRow: number, n: number): void {
    if (beforeRow > this.rows.length || n < 1) return;
    const blank: Cell[][] = [];
    const blankF: undefined[] = [];
    for (let i = 0; i < n; i++) { blank.push([]); blankF.push(undefined); }
    this.rows.splice(beforeRow - 1, 0, ...blank);
    while (this.fmts.length < beforeRow - 1) this.fmts.push(undefined);
    this.fmts.splice(beforeRow - 1, 0, ...blankF);
    this.moveExtras(0, beforeRow - 1, n);
    this.structural();
  }

  deleteRows(row: number, n: number): void {
    if (row > this.rows.length || n < 1) return;
    this.rows.splice(row - 1, n);
    this.fmts.splice(row - 1, n);
    this.moveExtras(0, row - 1, -n);
    this.structural();
    this.trim();
  }

  insertCols(afterCol: number, n: number): void {
    const blanks = () => Array.from({ length: n }, () => '' as Cell);
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (r && r.length > afterCol) r.splice(afterCol, 0, ...blanks());
      const f = this.fmts[i];
      if (f) this.fmts[i] = shiftKeys(f, afterCol, n);
    }
    this.colFmt = shiftKeys(this.colFmt, afterCol + 1, n);
    this.colWidths = shiftKeys(this.colWidths, afterCol + 1, n);
    this.headerBg = shiftKeys(this.headerBg, afterCol + 1, n);
    this.moveExtras(1, afterCol, n);
    this.maxCols += n;
    this.structural();
  }

  deleteCols(col: number, n: number): void {
    for (let i = 0; i < this.rows.length; i++) {
      const r = this.rows[i];
      if (r && r.length >= col) r.splice(col - 1, n);
      const f = this.fmts[i];
      if (f) this.fmts[i] = dropKeys(f, col - 1, n);
    }
    this.colFmt = dropKeys(this.colFmt, col, n);
    this.colWidths = dropKeys(this.colWidths, col, n);
    this.headerBg = dropKeys(this.headerBg, col, n);
    this.moveExtras(1, col - 1, -n);
    this.maxCols = Math.max(1, this.maxCols - n);
    this.structural();
    this.trim();
  }

  /** Notes and styling the sheet editor keeps per cell ("row,col", 0-based) follow their cells. */
  private moveExtras(axis: 0 | 1, from: number, by: number): void {
    const cx = this.mono.cellx;
    if (!cx) return;
    const out: Record<string, any> = {};
    for (const k of Object.keys(cx)) {
      const p = k.split(',').map(Number);
      if (by < 0 && p[axis] >= from && p[axis] < from - by) continue;      // its row or column was removed
      if (p[axis] >= from) p[axis] += by;
      out[p[0] + ',' + p[1]] = cx[k];
    }
    this.mono.cellx = out;
  }

  private structural(): void {
    this.dirtyAll = true;
    this.dirtyMeta = true;
    this.version++;
    this.structVersion++;
    this.reshaped = true;
  }

  /* ------------------------------------------------------ serialising -- */

  encodeRow(i: number): { cells: string; fmts: string | null } | null {
    const r = this.rows[i];
    if (!r) return null;
    let n = r.length;
    while (n > 0 && isEmpty(r[n - 1])) n--;
    const f = this.fmts[i];
    const hasFmt = !!f && Object.keys(f).length > 0;
    if (n === 0 && !hasFmt) return null;
    const out: StoredCell[] = new Array(n);
    for (let c = 0; c < n; c++) {
      out[c] = this.isComputed(i + 1, c + 1) ? '' : encodeCell(r[c]);
    }
    let m = out.length;
    while (m > 0 && (out[m - 1] === '' || out[m - 1] === null)) m--;
    out.length = m;
    if (m === 0 && !hasFmt) return null;
    return { cells: JSON.stringify(out), fmts: hasFmt ? safeJson(f) : null };
  }
}

/** JSON whose strings Postgres will accept (see cleanText). */
function safeJson(o: unknown): string {
  return JSON.stringify(o, (_k, v) => (typeof v === 'string' ? cleanText(v) : v));
}

function shiftKeys<T>(o: Record<number, T>, from: number, by: number): Record<number, T> {
  const out: Record<number, T> = {};
  for (const k of Object.keys(o)) {
    const n = +k;
    out[n >= from ? n + by : n] = o[n];
  }
  return out;
}

function dropKeys<T>(o: Record<number, T>, from: number, count: number): Record<number, T> {
  const out: Record<number, T> = {};
  for (const k of Object.keys(o)) {
    const n = +k;
    if (n >= from && n < from + count) continue;
    out[n >= from + count ? n - count : n] = o[n];
  }
  return out;
}

/* ====================================================================== */

export const BACKUP_FORMAT = 'levanto-full-backup';
export interface FullBackup {
  format: string; version: number; madeAt: string;
  tabs: { book: string; name: string; position: number; hidden: boolean; frozenRows: number; frozenCols: number; maxCols: number;
    colFormats: Record<string, string>; colWidths: Record<string, number>; meta: any; rows: [number, any[], any][] }[];
  kv: [string, string, string][];
  audit?: any[][];
}

export type FreshHook = (wb: Workbook, tab: Tab) => void;

export class Workbook {
  tabs: Tab[] = [];
  private byName = new Map<string, Tab>();

  /** kv store: scope -> key -> value. 'prop' is the app's own settings. */
  private kv = new Map<string, Map<string, string>>();
  private dirtyKv = new Set<string>();                 // "scope\u0000key"
  private removedTabs: number[] = [];

  private chain: Promise<void> = Promise.resolve();
  /** The newest flush as its caller sees it: rejects if that commit failed. */
  private last: Promise<void> = Promise.resolve();
  /** Set by computed.ts: brings a tab's computed columns up to date. */
  freshHook: FreshHook | null = null;
  /** Run at the start of every flush, before anything is written out. */
  beforeFlush: ((wb: Workbook) => void) | null = null;
  loadedAt = 0;

  constructor(private pool: pg.Pool) {}

  /* ------------------------------------------------------------ tabs -- */

  tab(name: string, book: string = MAIN): Tab | null {
    const t = this.byName.get(key(book, name));
    if (!t) return null;
    if (this.freshHook) this.freshHook(this, t);
    return t;
  }

  /** The tab without recomputing — for code that is itself computing. */
  rawTab(name: string, book: string = MAIN): Tab | null { return this.byName.get(key(book, name)) || null; }

  tabsOf(book: string): Tab[] { return this.tabs.filter((t) => t.book === book); }
  books(): string[] { return Array.from(new Set(this.tabs.map((t) => t.book))); }

  tabById(id: number): Tab | null {
    const t = this.tabs.find((x) => x.id === id) || null;
    if (t && this.freshHook) this.freshHook(this, t);
    return t;
  }

  createTab(name: string, book: string = MAIN): Tab {
    if (this.byName.has(key(book, name))) throw new Error('A tab named "' + name + '" already exists.');
    name = cleanText(name);
    const t = new Tab(name);
    t.book = book;
    t.position = this.tabsOf(book).reduce((m, x) => Math.max(m, x.position), -1) + 1;
    t.dirtyMeta = true;
    this.tabs.push(t);
    this.byName.set(key(book, name), t);
    return t;
  }

  renameTab(tab: Tab, name: string): void {
    name = cleanText(String(name || '')).trim();
    if (!name) throw new Error('A tab needs a name.');
    if (this.byName.has(key(tab.book, name)) && this.byName.get(key(tab.book, name)) !== tab) {
      throw new Error('A tab named "' + name + '" already exists.');
    }
    this.byName.delete(key(tab.book, tab.name));
    tab.name = name;
    tab.dirtyMeta = true;
    this.byName.set(key(tab.book, name), tab);
  }

  deleteTab(tab: Tab): void {
    this.tabs = this.tabs.filter((t) => t !== tab);
    this.byName.delete(key(tab.book, tab.name));
    tab.deleted = true;
    if (tab.id !== null) this.removedTabs.push(tab.id);
    /* A tab still being stored for the first time has no id yet: flushNow
       removes it again once the insert has finished. */
  }

  /* -------------------------------------------------------------- kv -- */

  private scope(scope: string): Map<string, string> {
    let m = this.kv.get(scope);
    if (!m) { m = new Map(); this.kv.set(scope, m); }
    return m;
  }

  kvGet(scope: string, key: string): string | null {
    const v = this.scope(scope).get(key);
    return v === undefined ? null : v;
  }

  kvSet(scope: string, key: string, value: string): void {
    this.scope(scope).set(key, cleanText(String(value)));
    this.dirtyKv.add(scope + '\u0000' + key);
  }

  kvDelete(scope: string, key: string): void {
    if (this.scope(scope).delete(key)) this.dirtyKv.add(scope + '\u0000' + key);
  }

  kvAll(scope: string): Record<string, string> {
    const out: Record<string, string> = {};
    this.scope(scope).forEach((v, k) => { out[k] = v; });
    return out;
  }

  /* ------------------------------------------------------------ load -- */

  /**
   * Read everything again from the database, in place of what is in memory.
   * Queued behind any commit in progress, and anything changed while the
   * reading was under way is committed and read again, so an entry made
   * during a reload is never dropped.
   */
  reload(): Promise<void> {
    const run = this.chain.then(async () => {
      for (let i = 0; i < 20; i++) {
        if (this.hasPending()) await this.flushNow();
        if (await this.load(true)) return;
      }
      throw new Error('The data is changing too quickly to reload right now. Try again in a moment.');
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** With `careful`, gives up (false) if memory changed while the queries ran. */
  async load(careful = false): Promise<boolean> {
    const tabs = await this.pool.query('SELECT * FROM tabs ORDER BY position, id');
    const list: Tab[] = [];
    const byId = new Map<number, Tab>();
    for (const r of tabs.rows) {
      const t = new Tab(r.name);
      t.id = r.id;
      t.savedName = r.name;
      t.book = r.book || MAIN;
      t.position = r.position;
      t.hidden = r.hidden;
      t.frozenRows = r.frozen_rows;
      t.frozenCols = r.frozen_cols;
      t.maxCols = r.max_cols;
      t.colFmt = r.col_formats || {};
      t.colWidths = r.col_widths || {};
      t.headerBg = (r.meta && r.meta.headerBg) || {};
      t.mono = (r.meta && r.meta.mono) || {};
      list.push(t);
      byId.set(t.id!, t);
    }
    const rows = await this.pool.query({
      text: 'SELECT tab_id, row_no, cells, fmts FROM tab_rows ORDER BY tab_id, row_no',
      rowMode: 'array'
    });
    for (const [tabId, rowNo, cells, fmts] of rows.rows as [number, number, StoredCell[], RowFormats | null][]) {
      const t = byId.get(tabId);
      if (!t) continue;
      while (t.rows.length < rowNo - 1) t.rows.push([]);
      t.rows[rowNo - 1] = (cells || []).map(decodeCell);
      if (fmts) {
        while (t.fmts.length < rowNo - 1) t.fmts.push(undefined);
        t.fmts[rowNo - 1] = fmts;
      }
    }
    const kv = await this.pool.query('SELECT scope, key, value FROM kv');
    const map = new Map<string, Map<string, string>>();
    for (const r of kv.rows) {
      let m = map.get(r.scope);
      if (!m) { m = new Map(); map.set(r.scope, m); }
      m.set(r.key, r.value);
    }

    if (careful && this.hasPending()) return false;
    this.tabs = list;
    this.byName = new Map(list.map((t) => [key(t.book, t.name), t]));
    this.kv = map;
    this.dirtyKv.clear();
    this.removedTabs = [];
    this.loadedAt = Date.now();
    return true;
  }

  /* ----------------------------------------------------------- flush -- */

  hasPending(): boolean {
    if (this.dirtyKv.size || this.removedTabs.length) return true;
    for (const t of this.tabs) if (t.dirtyAll || t.dirtyMeta || t.dirtyRows.size || t.id === null) return true;
    return false;
  }

  /**
   * Commit everything changed since the last flush, in one transaction.
   * Calls queue behind each other, so writes reach the database in the order
   * they happened.
   */
  flush(): Promise<void> {
    /* Last-moment bookkeeping that must be in the same commit as the change
       that calls for it (store/defects.ts). */
    if (this.beforeFlush) this.beforeFlush(this);
    if (!this.hasPending()) return this.last;
    const run = this.chain.then(() => this.flushNow());
    this.chain = run.catch(() => undefined);
    this.last = run;
    run.catch(() => undefined);
    return run;
  }

  private async flushNow(): Promise<void> {
    if (!this.hasPending()) return;

    /* Snapshot synchronously: what is serialised here is one consistent
       state, and anything changed while the queries run waits for the next
       flush. */
    interface TabWork {
      tab: Tab; meta: boolean; all: boolean; isNew: boolean;
      upserts: { no: number; cells: string; fmts: string | null }[];
      deletes: number[];
    }
    const work: TabWork[] = [];
    for (const tab of this.tabs) {
      const isNew = tab.id === null;
      if (!isNew && !tab.dirtyAll && !tab.dirtyMeta && !tab.dirtyRows.size) continue;
      const w: TabWork = { tab, meta: isNew || tab.dirtyMeta, all: isNew || tab.dirtyAll, isNew, upserts: [], deletes: [] };
      const rowsToWrite = w.all ? tab.rows.map((_, i) => i) : Array.from(tab.dirtyRows);
      for (const i of rowsToWrite) {
        const enc = i < tab.rows.length ? tab.encodeRow(i) : null;
        if (enc) w.upserts.push({ no: i + 1, cells: enc.cells, fmts: enc.fmts });
        else if (!w.all) w.deletes.push(i + 1);
      }
      tab.dirtyRows = new Set();
      tab.dirtyAll = false;
      tab.dirtyMeta = false;
      work.push(w);
    }
    const kvWork = Array.from(this.dirtyKv).map((k) => {
      const [scope, key] = k.split('\u0000');
      return { scope, key, value: this.kvGet(scope, key) };
    });
    this.dirtyKv = new Set();
    const removed = this.removedTabs;
    this.removedTabs = [];

    const client = await this.pool.connect().catch((e) => { this.restore(work, kvWork, removed); throw e; });
    try {
      await client.query('BEGIN');
      for (const id of removed) await client.query('DELETE FROM tabs WHERE id = $1', [id]);
      /* Renamed tabs step aside first, so two tabs can swap names in one commit. */
      for (const w of work) {
        const t = w.tab;
        if (!w.isNew && w.meta && t.savedName !== null && t.savedName !== t.name) {
          await client.query('UPDATE tabs SET name = $2 WHERE id = $1', [t.id, '~renaming~' + t.id]);
        }
      }
      for (const w of work) {
        const t = w.tab;
        if (t.id === null) {
          const r = await client.query(
            `INSERT INTO tabs(name, position, hidden, frozen_rows, frozen_cols, max_cols, col_formats, col_widths, meta, book)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
            [t.name, t.position, t.hidden, t.frozenRows, t.frozenCols, t.maxCols,
             safeJson(t.colFmt), JSON.stringify(t.colWidths), safeJson({ headerBg: t.headerBg, mono: t.mono }), t.book]);
          t.id = r.rows[0].id;
        } else if (w.meta) {
          await client.query(
            `UPDATE tabs SET name=$2, position=$3, hidden=$4, frozen_rows=$5, frozen_cols=$6,
                    max_cols=$7, col_formats=$8, col_widths=$9, meta=$10, updated_at=now() WHERE id=$1`,
            [t.id, t.name, t.position, t.hidden, t.frozenRows, t.frozenCols, t.maxCols,
             safeJson(t.colFmt), JSON.stringify(t.colWidths), safeJson({ headerBg: t.headerBg, mono: t.mono })]);
        }
        if (w.all) await client.query('DELETE FROM tab_rows WHERE tab_id = $1', [t.id]);
        if (w.deletes.length) {
          await client.query('DELETE FROM tab_rows WHERE tab_id = $1 AND row_no = ANY($2::int[])', [t.id, w.deletes]);
        }
        for (let i = 0; i < w.upserts.length; i += 2000) {
          const part = w.upserts.slice(i, i + 2000);
          await client.query(
            `INSERT INTO tab_rows(tab_id, row_no, cells, fmts)
             SELECT $1, u.no, u.cells::jsonb, u.fmts::jsonb
               FROM unnest($2::int[], $3::text[], $4::text[]) AS u(no, cells, fmts)
             ON CONFLICT (tab_id, row_no) DO UPDATE SET cells = EXCLUDED.cells, fmts = EXCLUDED.fmts`,
            [t.id, part.map((p) => p.no), part.map((p) => p.cells), part.map((p) => p.fmts)]);
        }
      }
      for (const k of kvWork) {
        if (k.value === null) {
          await client.query('DELETE FROM kv WHERE scope = $1 AND key = $2', [k.scope, k.key]);
        } else {
          await client.query(
            `INSERT INTO kv(scope, key, value) VALUES ($1,$2,$3)
             ON CONFLICT (scope, key) DO UPDATE SET value = EXCLUDED.value`, [k.scope, k.key, k.value]);
        }
      }
      await client.query('COMMIT');
      for (const w of work) {
        w.tab.savedName = w.tab.name;
        if (w.isNew && w.tab.deleted && w.tab.id !== null) this.removedTabs.push(w.tab.id);   // deleted while being stored
      }
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
      this.restore(work, kvWork, removed);
      throw e;
    } finally {
      client.release();
    }
  }

  /** A failed commit: mark the same changes pending again so the next flush retries them. */
  private restore(work: { tab: Tab; meta: boolean; all: boolean; isNew: boolean; upserts: { no: number }[]; deletes: number[] }[],
                  kvWork: { scope: string; key: string }[], removed: number[]): void {
    for (const w of work) {
      if (w.isNew) w.tab.id = null;                     // its insert was rolled back
      if (w.all) w.tab.dirtyAll = true;
      if (w.meta) w.tab.dirtyMeta = true;
      w.upserts.forEach((u) => w.tab.dirtyRows.add(u.no - 1));
      w.deletes.forEach((n) => w.tab.dirtyRows.add(n - 1));
    }
    kvWork.forEach((k) => this.dirtyKv.add(k.scope + '\u0000' + k.key));
    this.removedTabs = removed.concat(this.removedTabs);
  }

  /* ----------------------------------------------------- full backup -- */

  /**
   * Everything the database holds, as one object: every workbook's tabs with
   * their layout and styling, every setting, and the change log. Taken after
   * whatever is waiting has been committed.
   */
  dump(): Promise<FullBackup> {
    const run = this.chain.then(async () => {
      if (this.hasPending()) await this.flushNow();
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const tabs = (await client.query('SELECT * FROM tabs ORDER BY book, position, id')).rows;
        const rows = (await client.query({ text: 'SELECT tab_id, row_no, cells, fmts FROM tab_rows ORDER BY tab_id, row_no', rowMode: 'array' })).rows as any[][];
        /* Sign-ins are not part of a backup: restoring one must not bring old ones back to life. */
        const kv = (await client.query({ text: `SELECT scope, key, value FROM kv WHERE NOT (scope = 'prop' AND key LIKE 'sess\_%') ORDER BY scope, key`, rowMode: 'array' })).rows;
        const audit = (await client.query({ text: 'SELECT at, actor, action, tab, row_no, col_no, old_val, new_val, detail FROM audit_log ORDER BY id', rowMode: 'array' })).rows;
        await client.query('COMMIT');
        const byTab = new Map<number, any[][]>();
        for (const r of rows) { let l = byTab.get(r[0]); if (!l) { l = []; byTab.set(r[0], l); } l.push([r[1], r[2], r[3]]); }
        return {
          format: BACKUP_FORMAT, version: 1, madeAt: new Date().toISOString(),
          tabs: tabs.map((t) => ({
            book: t.book, name: t.name, position: t.position, hidden: t.hidden, frozenRows: t.frozen_rows, frozenCols: t.frozen_cols,
            maxCols: t.max_cols, colFormats: t.col_formats || {}, colWidths: t.col_widths || {}, meta: t.meta || {}, rows: byTab.get(t.id) || []
          })),
          kv, audit
        } as FullBackup;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* connection gone */ }
        throw e;
      } finally { client.release(); }
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Put a full backup back: the database becomes exactly what the file holds
   * (people stay signed in). All or nothing — if any part fails, nothing changes.
   */
  restoreDump(b: FullBackup): Promise<{ tabs: number; rows: number }> {
    if (!b || b.format !== BACKUP_FORMAT || !Array.isArray(b.tabs) || !Array.isArray(b.kv)) throw new Error('That is not a Levanto full backup file.');
    if (b.version !== 1) throw new Error('That backup was made by a newer version of the app. Update the app first.');
    const seen = new Set<string>();
    for (const t of b.tabs) {
      if (!t || typeof t.name !== 'string' || !t.name || typeof t.book !== 'string' || !Array.isArray(t.rows)) throw new Error('The backup file is damaged (a tab is incomplete).');
      if (seen.has(key(t.book, t.name))) throw new Error('The backup file is damaged (two tabs called "' + t.name + '").');
      seen.add(key(t.book, t.name));
    }
    const run = this.chain.then(async () => {
      const client = await this.pool.connect();
      let rows = 0;
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM tabs');                       // their rows go with them
        await client.query(`DELETE FROM kv WHERE NOT (scope = 'prop' AND key LIKE 'sess\_%')`);
        for (const t of b.tabs) {
          const r = await client.query(
            `INSERT INTO tabs(name, position, hidden, frozen_rows, frozen_cols, max_cols, col_formats, col_widths, meta, book)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
            [t.name, t.position | 0, !!t.hidden, t.frozenRows | 0, t.frozenCols | 0, Math.max(1, t.maxCols | 0),
             safeJson(t.colFormats || {}), JSON.stringify(t.colWidths || {}), safeJson(t.meta || {}), t.book]);
          const id = r.rows[0].id;
          for (let i = 0; i < t.rows.length; i += 2000) {
            const part = t.rows.slice(i, i + 2000);
            await client.query(
              `INSERT INTO tab_rows(tab_id, row_no, cells, fmts)
               SELECT $1, u.no, u.cells::jsonb, u.fmts::jsonb FROM unnest($2::int[], $3::text[], $4::text[]) AS u(no, cells, fmts)`,
              [id, part.map((p) => p[0]), part.map((p) => safeJson(p[1] || [])), part.map((p) => (p[2] ? safeJson(p[2]) : null))]);
            rows += part.length;
          }
        }
        for (let i = 0; i < b.kv.length; i += 2000) {
          const part = b.kv.slice(i, i + 2000).filter((k) => !(k[0] === 'prop' && String(k[1]).startsWith('sess_')));
          await client.query(
            `INSERT INTO kv(scope, key, value) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
             ON CONFLICT (scope, key) DO UPDATE SET value = EXCLUDED.value`,
            [part.map((k) => String(k[0])), part.map((k) => String(k[1])), part.map((k) => cleanText(String(k[2])))]);
        }
        if (Array.isArray(b.audit)) {
          await client.query('DELETE FROM audit_log');
          for (let i = 0; i < b.audit.length; i += 2000) {
            const part = b.audit.slice(i, i + 2000);
            await client.query(
              `INSERT INTO audit_log(at, actor, action, tab, row_no, col_no, old_val, new_val, detail)
               SELECT u.at::timestamptz, u.actor, u.action, u.tab, u.row_no, u.col_no, u.old_val, u.new_val, u.detail::jsonb
                 FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[], $6::int[], $7::text[], $8::text[], $9::text[])
                   AS u(at, actor, action, tab, row_no, col_no, old_val, new_val, detail)`,
              [part.map((a) => String(a[0])), part.map((a) => a[1]), part.map((a) => a[2]), part.map((a) => a[3]), part.map((a) => a[4]),
               part.map((a) => a[5]), part.map((a) => a[6]), part.map((a) => a[7]), part.map((a) => (a[8] === null || a[8] === undefined ? null : safeJson(a[8])))]);
          }
        }
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* connection gone */ }
        throw e;
      } finally { client.release(); }
      /* Whatever was waiting to be written belonged to the data just replaced. */
      await this.load();
      return { tabs: b.tabs.length, rows };
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Replace every tab of one workbook (used by the importer). The others are untouched. */
  replaceAll(tabs: Tab[], book: string = MAIN): void {
    for (const t of this.tabs) if (t.book === book && t.id !== null) this.removedTabs.push(t.id);
    tabs.forEach((t, i) => { t.id = null; t.savedName = null; t.book = book; t.position = i; t.dirtyAll = true; t.dirtyMeta = true; });
    this.tabs = this.tabs.filter((t) => t.book !== book).concat(tabs);
    this.byName = new Map(this.tabs.map((t) => [key(t.book, t.name), t]));
  }
}
