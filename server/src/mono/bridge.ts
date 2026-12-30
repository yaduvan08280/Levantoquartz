/**
 * The bridge between the data store and Mono Sheets.
 *
 * Mono Sheets runs here as it is, unmodified. It saves through its own
 * protocol — load a workbook, send patches of changed cells, listen on an
 * event stream for what others changed — and normally a Mono Sheets server
 * answers that from JSON files. Here this module answers it from the store:
 *
 *   store -> sheets   a tab is presented as a sheet; whenever anything
 *                     changes a tab (an operator's entry, a computed column,
 *                     another admin), the changed cells are pushed to every
 *                     open sheet over the event stream.
 *   sheets -> store   a patch from Mono Sheets is written into the tabs cell
 *                     by cell, under the store's rules (values are parsed as
 *                     typed input; computed columns cannot be overwritten).
 *
 * The store holds values. What Mono Sheets keeps on top of them — column
 * widths, filters, frozen panes, cell colours and number formats — is kept
 * per tab in `tab.mono` and handed back unchanged.
 */
import type { ServerResponse } from 'node:http';
import { type Cell, editValue, isEmpty } from '../store/values.js';
import { MAIN, Tab, Workbook } from '../store/workbook.js';
import { refreshAll, hasComputed } from '../store/computed.js';

export const MAIN_BOOK = 'newbase';
export const LOG_BOOK = 'applog';
const COMPUTED_REASON = 'Calculated by the app';
const LIVE_PATCH_MAX = 512 * 1024;
/* Layout a sheet carries that is not cell data and not owned by the store. */
const KEPT_META = ['tabColor', 'merges', 'validations', 'filter', 'conditionalFormats', 'hiddenRows', 'hiddenCols',
  'showFormulas', 'gridlines', 'zoom', 'colWidths', 'rowHeights', 'views', 'colTypes', 'colMeta',
  /* alternating colours, row and column groups, charts, images and slicers placed on a sheet */
  'bandings', 'devMeta', 'rowGroups', 'colGroups', 'charts', 'images', 'slicers'];
/* What a workbook carries beside its sheets and is kept across a restart (in the settings table). */
const BOOK_KEPT = ['namedRanges', 'devMeta', 'theme'] as const;
const KV_SCOPE = 'mono';

export interface Change { tab: string; row: number; col: number; old: string; neu: string }
export interface Origin { clientId: string; book: string; sent: Map<Tab, Map<string, string>>; replaced: Set<Tab> }

export class BridgeError extends Error {
  constructor(public code: 'conflict' | 'unpatchable' | 'sheet_delete_forbidden', message = '') { super(message || code); }
}

export class Bridge {
  private versions = new Map<string, number>();
  private watchers = new Map<string, Set<ServerResponse>>();
  private bookMeta = new Map<string, { namedRanges?: any; devMeta?: any; theme?: any; activeSheetId?: string }>();
  /** The workbook version at which each tab's rows or columns last moved. */
  private movedAt = new Map<Tab, number>();
  /** Set by a request that is applying Mono Sheets' own patch. */
  origin: Origin | null = null;
  /**
   * For a patch that puts back values the store held before (an undo): the
   * values themselves, by sheet id and cell. A cell is named in a patch by
   * the text an editor shows for it, and that text does not carry everything
   * (a timestamp is shown to the second, and holds the fraction too). Where
   * the typed text reads as the same value, the exact one is stored instead.
   * Set and cleared by the caller around applyPatch.
   */
  exact: Map<string, Cell> | null = null;
  exactKey(tab: Tab, row: number, col: number): string { return this.sheetId(tab) + '|' + (row - 1) + ',' + (col - 1); }

  private start = Math.floor(Date.now() / 1000);
  /** Names of the workbooks other apps keep, by id. */
  titles: Record<string, string> = {};

  constructor(private wb: Workbook, private logTab: () => string) {}

  /* ------------------------------------------------------------ books -- */

  /** New Base is shown as two workbooks (the submission log is large); every other app's is its own. */
  bookOf(tab: Tab): string {
    if (tab.book !== MAIN) return tab.book;
    return tab.name === this.logTab() ? LOG_BOOK : MAIN_BOOK;
  }
  bookName(id: string): string {
    return id === LOG_BOOK ? 'App Submission Log' : id === MAIN_BOOK ? 'New Base' : (this.titles[id] || id);
  }
  hasBook(id: string): boolean {
    if (id === MAIN_BOOK) return true;
    if (id === LOG_BOOK) return !!this.wb.rawTab(this.logTab());
    return this.wb.tabsOf(id).length > 0;
  }
  version(id: string): number { return this.versions.get(id) || this.start; }
  books(): string[] {
    return [MAIN_BOOK, LOG_BOOK].concat(this.wb.books().filter((b) => b !== MAIN)).filter((b) => this.hasBook(b));
  }
  /** The store's workbook a sheet-editor workbook's new tabs belong to. */
  private storeBook(book: string): string { return book === MAIN_BOOK || book === LOG_BOOK ? MAIN : book; }

  private tabsOf(book: string): Tab[] {
    return this.wb.tabs.filter((t) => this.bookOf(t) === book).sort((a, b) => a.position - b.position)
      .map((t) => this.wb.tab(t.name, t.book)!);
  }

  sheetId(tab: Tab): string { return tab.mono.id || 't' + tab.id; }

  /** A workbook's own settings: named ranges, theme and the like. Read from the settings table the first time. */
  private metaOf(book: string): { namedRanges?: any; devMeta?: any; theme?: any; activeSheetId?: string } {
    let bm = this.bookMeta.get(book);
    if (!bm) {
      bm = {};
      try { const kept = JSON.parse(this.wb.kvGet(KV_SCOPE, 'book.' + book) || '{}'); for (const k of BOOK_KEPT) if (kept && kept[k] !== undefined) (bm as any)[k] = kept[k]; } catch { /* nothing kept */ }
      this.bookMeta.set(book, bm);
    }
    return bm;
  }

  /** Take the workbook-level part of a save. Written to the settings table only when it changed. */
  private keepBookMeta(book: string, src: any): void {
    const bm = this.metaOf(book);
    const before = JSON.stringify(BOOK_KEPT.map((k) => (bm as any)[k]));
    if (src && src.namedRanges && typeof src.namedRanges === 'object') bm.namedRanges = src.namedRanges;
    if (src && Array.isArray(src.devMeta)) bm.devMeta = src.devMeta;
    if (src && 'theme' in src) bm.theme = src.theme && typeof src.theme === 'object' ? src.theme : null;
    if (src && typeof src.activeSheetId === 'string') bm.activeSheetId = src.activeSheetId;
    if (JSON.stringify(BOOK_KEPT.map((k) => (bm as any)[k])) !== before) {
      const kept: Record<string, any> = {};
      for (const k of BOOK_KEPT) if ((bm as any)[k] !== undefined) kept[k] = (bm as any)[k];
      this.wb.kvSet(KV_SCOPE, 'book.' + book, JSON.stringify(kept));
    }
  }

  private tabBySheet(book: string, sid: string): Tab | null {
    return this.tabsOf(book).find((t) => this.sheetId(t) === sid) || null;
  }

  /* ---------------------------------------------------- store -> sheet -- */

  private cellJson(tab: Tab, row: number, col: number): any | null {
    const v = tab.get(row, col);
    const extra = tab.mono.cellx && tab.mono.cellx[(row - 1) + ',' + (col - 1)];
    if (isEmpty(v)) return extra ? { ...extra } : null;
    return extra ? { ...extra, raw: editValue(v) } : { raw: editValue(v) };
  }

  private protectedRanges(tab: Tab): any[] {
    const mine = tab.computed.map((x) => ({
      r1: x.firstRow - 1, c1: x.firstCol - 1, r2: 9007199254740991, c2: (x.lastCol || x.firstCol) - 1, reason: COMPUTED_REASON
    }));
    const theirs = ((tab.mono.meta && tab.mono.meta.protectedRanges) || []).filter((p: any) => p && p.reason !== COMPUTED_REASON);
    return mine.concat(theirs);
  }

  sheetJson(tab: Tab): any {
    const cells: Record<string, any> = {};
    for (let r = 0; r < tab.rows.length; r++) {
      const row = tab.rows[r];
      if (!row) continue;
      for (let c = 0; c < row.length; c++) {
        if (!isEmpty(row[c])) cells[r + ',' + c] = { raw: editValue(row[c]) };
      }
    }
    const cx = tab.mono.cellx || {};
    for (const k of Object.keys(cx)) cells[k] = cells[k] ? { ...cx[k], raw: cells[k].raw } : { ...cx[k] };
    const meta = tab.mono.meta || {};
    const out: any = {
      id: this.sheetId(tab), name: tab.name, hidden: tab.hidden,
      rows: Math.max(tab.lastRow() + 200, 100), cols: Math.max(tab.lastCol() + 6, 26),
      cells, frozen: { rows: tab.frozenRows, cols: tab.frozenCols },
      protectedRanges: this.protectedRanges(tab)
    };
    for (const k of KEPT_META) if (meta[k] !== undefined) out[k] = meta[k];
    return out;
  }

  workbookJson(book: string): any {
    const tabs = this.tabsOf(book);
    const bm = this.metaOf(book);
    return {
      schema: 2, id: book, name: this.bookName(book),
      activeSheetId: bm.activeSheetId && tabs.some((t) => this.sheetId(t) === bm.activeSheetId) ? bm.activeSheetId : undefined,
      namedRanges: bm.namedRanges || {}, devMeta: bm.devMeta || [], theme: bm.theme || null,
      scripts: { files: [], props: { script: {}, document: {} } }, aiLog: [],
      sheets: tabs.map((t) => this.sheetJson(t))
    };
  }

  /* -------------------------------------------------- the event stream -- */

  watch(book: string, res: ServerResponse): void {
    let set = this.watchers.get(book);
    if (!set) { set = new Set(); this.watchers.set(book, set); }
    set.add(res);
  }
  unwatch(res: ServerResponse): void {
    for (const set of this.watchers.values()) set.delete(res);
  }
  watching(): number {
    let n = 0;
    for (const set of this.watchers.values()) n += set.size;
    return n;
  }

  private send(book: string, event: any): void {
    const set = this.watchers.get(book);
    if (!set || !set.size) return;
    const line = 'data: ' + JSON.stringify(event) + '\n\n';
    for (const res of set) { try { res.write(line); } catch { /* closed; cleaned up on 'close' */ } }
  }

  /** Has anything in this workbook changed that open sheets have not been told yet? */
  private unpublished(book: string): boolean {
    for (const t of this.wb.tabs) if (this.bookOf(t) === book && (t.touched.size || t.reshaped)) return true;
    return false;
  }

  /** Everything changed at once (an import, a reload): open sheets start over. */
  reloadAll(): void {
    this.movedAt.clear();
    for (const t of this.wb.tabs) { t.touched.clear(); t.reshaped = false; }
    for (const book of this.books()) {
      const v = this.version(book) + 1;
      this.versions.set(book, v);
      this.send(book, { id: book, v, from: '', reload: true });
    }
  }

  /** Forget changes made while starting up — nobody was watching yet. */
  settle(): void {
    refreshAll(this.wb);
    for (const t of this.wb.tabs) { t.touched.clear(); t.reshaped = false; }
  }

  /**
   * Tell open sheets what has changed in the store since the last call.
   * Runs after every commit, whoever made it.
   */
  publish(): void {
    const origin = this.origin;
    this.origin = null;
    refreshAll(this.wb);                           // computed columns follow their inputs first

    for (const book of this.books()) {
      const sheets: Record<string, { cells: Record<string, any> }> = {};
      const fix: Record<string, { cells: Record<string, any> }> = {};
      let any = false, reload = false, foreign = false, fixes = 0;
      const moved: Tab[] = [];

      for (const tab of this.wb.tabs) {
        if (this.bookOf(tab) !== book || (!tab.touched.size && !tab.reshaped)) continue;
        any = true;
        const mine = !!origin && origin.book === book;
        if (tab.reshaped) moved.push(tab);
        /* Rows moved by someone other than the sender: the sender must reload too. */
        if (tab.reshaped && !(mine && origin!.replaced.has(tab))) { reload = true; foreign = true; }
        const sid = this.sheetId(tab);
        const sent = mine ? origin!.sent.get(tab) : undefined;
        const cells: Record<string, any> = {};
        for (const n of tab.touched) {
          const row = Math.floor(n / 8192), col = n % 8192;
          const key = (row - 1) + ',' + (col - 1);
          const cell = this.cellJson(tab, row, col);
          cells[key] = cell;
          /* What the sender does not already have: a value the store read
             differently from how it was typed, or a cell it did not write. */
          if (mine) {
            const typed = sent ? sent.get(key) : undefined;
            const now = cell && cell.raw !== undefined ? String(cell.raw) : '';
            if (typed === undefined || typed !== now) { (fix[sid] || (fix[sid] = { cells: {} })).cells[key] = cell; fixes++; }
          }
        }
        if (Object.keys(cells).length) sheets[sid] = { cells };
        tab.touched.clear();
        tab.reshaped = false;
      }
      if (!any) continue;

      const v = this.version(book) + 1;
      this.versions.set(book, v);
      for (const t of moved) this.movedAt.set(t, v);
      const from = origin && origin.book === book && !foreign ? origin.clientId : '';
      let event: any = { id: book, v, from, patch: { sheets } };
      if (reload || JSON.stringify(event).length > LIVE_PATCH_MAX) event = { id: book, v, from, reload: true };
      this.send(book, event);

      if (fixes && !foreign) {
        /* After the sender has had its answer: until then it treats these
           cells as still in flight and would ignore the correction. The
           values are read again at that moment, not remembered from now. */
        setTimeout(() => {
          const out: Record<string, { cells: Record<string, any> }> = {};
          for (const tab of this.wb.tabs) {
            const f = this.bookOf(tab) === book ? fix[this.sheetId(tab)] : undefined;
            if (!f || (this.movedAt.get(tab) || 0) > v || tab.reshaped) continue;
            const cells: Record<string, any> = {};
            for (const key of Object.keys(f.cells)) {
              const i = key.indexOf(',');
              cells[key] = this.cellJson(tab, +key.slice(0, i) + 1, +key.slice(i + 1) + 1);
            }
            out[this.sheetId(tab)] = { cells };
          }
          if (!Object.keys(out).length) return;
          const v2 = this.version(book) + 1;
          this.versions.set(book, v2);
          this.send(book, { id: book, v: v2, from: '', patch: { sheets: out } });
        }, 700).unref();
      }
    }
  }

  /* ---------------------------------------------------- sheet -> store -- */

  private splitCell(cell: any, palette?: any[]): { raw: string; extra: any | null } {
    if (cell === null || cell === undefined) return { raw: '', extra: null };
    const { raw, s, ...rest } = cell;
    if (s !== undefined && palette && palette[s] && rest.st === undefined) rest.st = palette[s];
    return { raw: raw === undefined || raw === null ? '' : String(raw), extra: Object.keys(rest).length ? rest : null };
  }

  private writeCell(tab: Tab, key: string, cell: any, changes: Change[], palette?: any[]): void {
    const i = key.indexOf(',');
    const row = +key.slice(0, i) + 1, col = +key.slice(i + 1) + 1;
    if (!(row >= 1) || !(col >= 1) || col > 8000 || row > 2000000) return;
    const { raw, extra } = this.splitCell(cell, palette);
    const cx = tab.mono.cellx || (tab.mono.cellx = {});
    const had = JSON.stringify(cx[key] || null);
    if (extra) cx[key] = extra; else delete cx[key];
    if (had !== JSON.stringify(extra)) tab.dirtyMeta = true;

    const now = editValue(tab.get(row, col));
    if (raw === now) return;
    if (tab.isComputed(row, col)) { tab.touched.add(row * 8192 + col); return; }   // refused: sender gets the real value back
    tab.setEntered(row, col, raw);
    const exact = this.exact ? this.exact.get(this.sheetId(tab) + '|' + key) : undefined;
    if (exact !== undefined && editValue(exact) === editValue(tab.get(row, col))) tab.set(row, col, exact);
    changes.push({ tab: tab.name, row, col, old: now, neu: editValue(tab.get(row, col)) });
  }

  private applyMeta(tab: Tab, meta: any): void {
    if (!meta || typeof meta !== 'object') return;
    /* A tab the app calculates columns for keeps its name, and no other tab may take such a name. */
    if (typeof meta.name === 'string' && meta.name.trim() && meta.name !== tab.name &&
        !(hasComputed(tab.name, tab.book) || hasComputed(meta.name.trim(), tab.book))) {
      try { this.wb.renameTab(tab, meta.name); } catch { /* name taken: keep ours */ }
    }
    if (meta.hidden !== undefined && !!meta.hidden !== tab.hidden) { tab.hidden = !!meta.hidden; tab.dirtyMeta = true; }
    if (meta.frozen && typeof meta.frozen === 'object') {
      const r = Math.max(0, +meta.frozen.rows || 0), c = Math.max(0, +meta.frozen.cols || 0);
      if (r !== tab.frozenRows || c !== tab.frozenCols) { tab.frozenRows = r; tab.frozenCols = c; tab.dirtyMeta = true; }
    }
    const kept = tab.mono.meta || (tab.mono.meta = {});
    for (const k of KEPT_META.concat(['protectedRanges'])) {
      if (!(k in meta)) continue;
      if (JSON.stringify(kept[k]) !== JSON.stringify(meta[k])) { kept[k] = meta[k]; tab.dirtyMeta = true; }
    }
  }

  /** A sheet arriving whole: rows were inserted, deleted or sorted in the editor. */
  private applyWhole(tab: Tab, sheet: any, changes: Change[], origin: Origin): void {
    const palette = Array.isArray(sheet.styles) ? sheet.styles : undefined;
    const incoming: Record<string, any> = sheet.cells || {};
    const sent = new Map<string, string>();
    const before = tab.lastRow();
    const cx: Record<string, any> = {};
    const want = new Map<number, Map<number, string>>();
    for (const key of Object.keys(incoming)) {
      const i = key.indexOf(',');
      const r = +key.slice(0, i), c = +key.slice(i + 1);
      if (!(r >= 0) || !(c >= 0) || c >= 8000 || r >= 2000000) continue;
      const { raw, extra } = this.splitCell(incoming[key], palette);
      if (extra) cx[key] = extra;
      sent.set(key, raw);
      if (raw === '') continue;
      let line = want.get(r);
      if (!line) { line = new Map(); want.set(r, line); }
      line.set(c, raw);
    }
    let maxRow = tab.lastRow();
    for (const r of want.keys()) if (r + 1 > maxRow) maxRow = r + 1;
    /* Rows that only moved (a sort, an inserted row) must keep what they
       held: a code kept as text "0497" stays text, a timestamp keeps its
       exact moment. So before anything is rewritten, remember each column's
       values by the text the editor shows for them. */
    const held = new Map<number, Map<string, Cell>>();
    const heldFmt = new Map<number, Map<string, string>>();
    for (let r = 0; r < tab.rows.length; r++) {
      const line = tab.rows[r];
      if (!line) continue;
      for (let c = 0; c < line.length; c++) {
        const v = line[c];
        if (isEmpty(v)) continue;
        let m = held.get(c);
        if (!m) { m = new Map(); held.set(c, m); }
        const text = editValue(v);
        if (!m.has(text)) {
          m.set(text, v);
          const f = tab.fmts[r] && tab.fmts[r]![c];
          if (f !== undefined) { let fm = heldFmt.get(c); if (!fm) { fm = new Map(); heldFmt.set(c, fm); } fm.set(text, f); }
        }
      }
    }
    let n = 0;
    for (let row = 1; row <= maxRow; row++) {
      const line = want.get(row - 1);
      const width = Math.max((tab.rows[row - 1] || []).length, line ? Math.max(...line.keys()) + 1 : 0);
      for (let col = 1; col <= width; col++) {
        const raw = (line && line.get(col - 1)) || '';
        const now = editValue(tab.get(row, col));
        if (raw === now) continue;
        if (tab.isComputed(row, col)) { tab.touched.add(row * 8192 + col); continue; }
        const known = raw === '' ? undefined : held.get(col - 1);
        if (known && known.has(raw)) {
          /* The value arrives with the format it had where it came from, not
             with whatever the cell it lands in was showing before. */
          const f = heldFmt.get(col - 1);
          tab.set(row, col, known.get(raw)!);
          tab.setFormat(row, col, (f && f.get(raw)) || '');
        } else {
          tab.setEntered(row, col, raw);
          /* A cell left empty keeps no format of the value that moved away. */
          if (raw === '') tab.setFormat(row, col, '');
        }
        if (n++ < 400) changes.push({ tab: tab.name, row, col, old: now, neu: editValue(tab.get(row, col)) });
      }
    }
    if (n >= 400) changes.push({ tab: tab.name, row: 0, col: 0, old: '', neu: n + ' cells rewritten (rows inserted, deleted or sorted; ' + before + ' rows before, ' + tab.lastRow() + ' after)' });
    tab.mono.cellx = cx;
    tab.dirtyMeta = true;
    tab.structVersion++;
    tab.reshaped = true;
    origin.replaced.add(tab);
    origin.sent.set(tab, sent);
    this.applyMeta(tab, sheet);
  }

  /**
   * A patch in the sheet editor's own shape that changes values only: each
   * cell goes out as the editor would send it after someone typed into it,
   * with its colour, number format and notes as they are. For edits that do
   * not come from the editor's screen but must take the same path.
   */
  valuePatch(tab: Tab, cells: { row: number; col: number; raw: string }[]): { book: string; patch: any } {
    const out: Record<string, any> = {};
    for (const c of cells) {
      const key = (c.row - 1) + ',' + (c.col - 1);
      const extra = tab.mono.cellx && tab.mono.cellx[key];
      out[key] = c.raw === '' ? (extra ? { ...extra } : null) : { ...(extra || {}), raw: c.raw };
    }
    return { book: this.bookOf(tab), patch: { sheets: { [this.sheetId(tab)]: { cells: out } } } };
  }

  /** Mono Sheets' PATCH. Throws BridgeError for the cases its client handles itself. */
  applyPatch(book: string, patch: any, baseVersion: number | null, clientId: string): Change[] {
    const entries = Object.entries((patch && patch.sheets) || {}) as [string, any][];
    const base = baseVersion === null || baseVersion === undefined ? -1 : Number(baseVersion);
    /* A whole-sheet replacement built from an old copy would undo whatever
       happened since — an operator's new row included. "Since" includes an
       entry made a moment ago that open sheets have not been told about yet.
       That save must be redone on the latest data. */
    if (entries.some(([, d]) => d && d.replace) && (base !== this.version(book) || this.unpublished(book))) {
      throw new BridgeError('conflict');
    }
    const targets: [Tab, any][] = [];
    for (const [sid, delta] of entries) {
      const tab = this.tabBySheet(book, sid);
      if (!tab) throw new BridgeError('unpatchable', 'unknown sheet ' + sid);
      /* A cell edit names its cell by position. If this tab's rows have moved
         since the sender last saw it, that position is another record now. */
      if (delta && delta.cells && !delta.replace && (tab.reshaped || (this.movedAt.get(tab) || 0) > base)) {
        throw new BridgeError('conflict');
      }
      targets.push([tab, delta]);
    }
    if (patch && Array.isArray(patch.removeSheets) && patch.removeSheets.length) throw new BridgeError('sheet_delete_forbidden');

    const origin: Origin = { clientId, book, sent: new Map(), replaced: new Set() };
    const changes: Change[] = [];
    for (const [tab, delta] of targets) {
      if (!delta) continue;
      if (delta.replace) { this.applyWhole(tab, delta.replace, changes, origin); continue; }
      if (delta.cells) {
        const sent = new Map<string, string>();
        for (const key of Object.keys(delta.cells)) {
          sent.set(key, this.splitCell(delta.cells[key]).raw);
          this.writeCell(tab, key, delta.cells[key], changes);
        }
        origin.sent.set(tab, sent);
      }
      if (delta.meta) this.applyMeta(tab, delta.meta);
    }
    this.keepBookMeta(book, patch);
    this.origin = origin;
    return changes;
  }

  /** Mono Sheets' full save: sheets were added or reordered, or a patch could not describe the change. */
  applyFull(book: string, json: any, baseVersion: number | null, clientId: string): Change[] {
    const sheets: any[] = Array.isArray(json && json.sheets) ? json.sheets : [];
    const mine = this.tabsOf(book);
    const ids = new Set(sheets.map((s) => String(s.id)));
    /* Tabs are the plant's records. Removing one is not something a stray
       click in the sheet editor may do. */
    if (mine.some((t) => !ids.has(this.sheetId(t)))) throw new BridgeError('sheet_delete_forbidden');
    if (baseVersion === null || Number(baseVersion) !== this.version(book) || this.unpublished(book)) throw new BridgeError('conflict');

    const origin: Origin = { clientId, book, sent: new Map(), replaced: new Set() };
    const changes: Change[] = [];
    sheets.forEach((sheet, i) => {
      let tab = this.tabBySheet(book, String(sheet.id));
      if (!tab) {
        if (book === LOG_BOOK) return;
        const home = this.storeBook(book);
        let name = String(sheet.name || 'Sheet').trim() || 'Sheet';
        for (let n = 2; this.wb.rawTab(name, home); n++) name = String(sheet.name || 'Sheet') + ' ' + n;
        tab = this.wb.createTab(name, home);
        tab.mono.id = String(sheet.id);
        changes.push({ tab: name, row: 0, col: 0, old: '', neu: 'tab added' });
      }
      this.applyWhole(tab, sheet, changes, origin);
      if (book !== LOG_BOOK && tab.position !== i) { tab.position = i; tab.dirtyMeta = true; }
    });
    this.keepBookMeta(book, json);
    this.origin = origin;
    return changes;
  }

  /* ------------------------------------------------ per-person settings -- */

  /** Which sheets a person lets feed Mono's own dashboard: follows the account, as Mono Sheets expects. */
  feedOf(username: string): Record<string, unknown> | undefined {
    try { const v = this.wb.kvGet(KV_SCOPE, 'feed.' + username.toLowerCase()); return v ? JSON.parse(v) : undefined; } catch { return undefined; }
  }
  setFeed(username: string, feed: unknown): void {
    const clean = feed && typeof feed === 'object' && !Array.isArray(feed) ? feed : {};
    const text = JSON.stringify(clean);
    if (text.length > 64 * 1024) return;
    if (this.wb.kvGet(KV_SCOPE, 'feed.' + username.toLowerCase()) !== text) this.wb.kvSet(KV_SCOPE, 'feed.' + username.toLowerCase(), text);
  }
}
