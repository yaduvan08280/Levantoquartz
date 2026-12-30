// ============================================================
//  Mono Sheets — editable grid UI (Phase 2.5)
//  Range/header selection, Ctrl/Shift+Arrow nav, clipboard with
//  relative-formula adjust, insert/delete rows/cols (ref-shifting),
//  undo/redo, right-click menu, menu+tool bar, formula autocomplete,
//  and in-formula range-picking (cross-tab + foreign IMPORTRANGE hook).
// ============================================================
import { colToLetters, addrToA1, MonoWorkbook, MonoSheet, isNumericRaw, canonicalJson, collapsedIndexes, groupsOf, normalizeGroups } from './model/workbook.js';
import { UndoJournal, applyInverse, setActiveJournal, setStrictJournal, setOrphanHandler, orphanHandler, untracked, META_KEYS } from './model/undoJournal.js';
import { widgetFor } from './views/grid/cellWidgets.js';
import * as gridRenderer from './views/grid/renderer.js';
import { getViewKind } from './views/registry.js';
import { makeHost } from './views/host.js';
import { materialize } from './views/materialize.js';
import * as viewTabs from './views/viewTabs.js';
import { Engine } from './engine/engine.js';
import { FormulaAutocomplete } from './autocomplete.js';
import * as menus from './menus.js';
import { withDecimals } from './engine/numberFormat.js';
import { cfStyleFor, filterPasses, bandFill } from './features/conditionalFormat.js';
import { chartTable, chartSeries, chartJsConfig, chartKey, tableChartHtml, DEFAULT_SIZE } from './features/sheetCharts.js';
import { themeOf, resolveColor, accentPalette, THEME_TYPES, STANDARD_THEME } from './features/theme.js';
import { isImageValue } from './engine/builtins_misc.js';
// The image inside a cell; https images come through Mono (CSP: same origin only).
function cellImageHtml(v) {
  const src = /^data:/i.test(v.url) ? v.url : '/api/image?url=' + encodeURIComponent(v.url);
  const size = v.mode === 4 ? `width:${v.w}px;height:${v.h}px` : '';
  return `<img class="ms-cellimg m${v.mode}" src="${escH(src)}" alt="" loading="lazy" draggable="false" style="${size}">`;
}
const SHEET_IMAGE_MAX = 2 * 1024 * 1024;   // bytes; images live inside the workbook
import { parseA1 } from './scripts/api.js';
import { readPivotFormula, writePivotFormula, parsePivotSpec, SUMMARIZE, DATE_RULES } from './engine/pivot.js';
import { toast } from '../ui/toast.js';
import { registerCommands } from '../ui/commandRegistry.js';
import { icon } from '../ui/icons.js';
import { importFileImage, appendImageSheets } from './import/index.js';

const escH = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const hx = (h) => { h = String(h).replace('#', ''); if (h.length === 3) h = h.split('').map((c) => c + c).join(''); return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; };
const compare2 = (a, b) => { if (typeof a === 'number' && typeof b === 'number') return a - b; const x = String(a ?? ''), y = String(b ?? ''); return x < y ? -1 : x > y ? 1 : 0; };
function lerpHex(a, b, t) { const pa = hx(a), pb = hx(b); t = Math.max(0, Math.min(1, t)); const ch = (i) => Math.round(pa[i] + (pb[i] - pa[i]) * t).toString(16).padStart(2, '0'); return '#' + ch(0) + ch(1) + ch(2); }

/* Legacy style dialect written by the xlsx importer before it spoke the
   app's own names: l|c|r and t|m|b went straight into a style attribute as
   "text-align:c", which no browser accepts. */
const HA = { l: 'left', c: 'center', r: 'right' };
const VA = { t: 'top', m: 'middle', b: 'bottom' };

export class MonoGrid {
  /* Commands still allowed in Comment/View mode (UI Plan v3 §5): reading,
     copying out, printing/exporting, help, comments. Everything else is
     filtered from the toolbar (CSS), the palette (registration) and blocked
     here as the final chokepoint. */
  static RO_COMMANDS = new Set(['copy', 'print', 'exportCSV', 'csv', 'shortcutsHelp', 'insertComment', 'zoomIn', 'zoomOut']);

  /* C1 (performance_resolution_report.md): virtual scrolling thresholds.
     Sheets with ≤ VIRT_MIN_ROWS visible rows always render fully — zero
     behavior change for typical sheets; only big sheets get windowed. */
  /* Undo depth. Entries are deltas now, so this costs almost nothing. */
  static UNDO_DEPTH = 200;

  /* C1b: columns are windowed exactly like rows. A spreadsheet pasted out to
     Excel's last column (XFD = 16,384) emitted 16,384 <td> PER ROW, so a
     viewport of 40 rows meant ~655,000 nodes and the tab simply stopped
     responding. Real user data lives out there, so the answer is to render a
     window of it rather than to throw the columns away. */
  static VIRT_MIN_COLS = 80;         // below this, render every column
  static VIRT_BUFFER_COLS = 12;      // columns rendered beyond the viewport, each side
  static VIRT_SLACK_COL_PX = 300;    // horizontal scroll before re-windowing

  static VIRT_MIN_ROWS = 300;
  // A selection at or below this many cells is painted by looking those cells
  // up directly; above it, one pass over the rendered cells is cheaper. A
  // rendered viewport is ~2,600 cells, so the common one-cell selection skips
  // the full walk while Select All still takes the bounded path.
  static SEL_DIRECT_MAX = 256;
  static VIRT_BUFFER_ROWS = 40;   // rows rendered beyond the viewport, each side
  static VIRT_SLACK_PX = 400;     // scrolled distance before re-windowing

  constructor(host, engine, { onChange } = {}) {
    this.host = host;
    this.engine = engine;
    this.wb = engine.wb;
    this.onChange = onChange || (() => {});
    this.active = { r: 0, c: 0 };
    this.anchor = { r: 0, c: 0 };
    this.selKind = 'cell';                 // 'cell' | 'cols' | 'rows' | 'all'
    this.editing = false; this.editOrigin = null; this.crossSheet = false;
    this.point = null;                     // {start,end,input} span of an inserted ref
    this.picking = null; this.dragging = false; this.dragKind = null;
    this.clip = null;
    // Undo history belongs to the WORKBOOK, not to this grid. A grid is thrown
    // away and rebuilt when you switch to the Dashboard and back, or to
    // another open workbook and back; the history used to go with it, so the
    // first Ctrl+Z after coming back did nothing. (A workbook reloaded from
    // the server is a new object and rightly starts with none: the recorded
    // steps describe the copy that was replaced.)
    const kept = this.wb._history;
    this.undoStack = kept ? kept.undo : []; this.redoStack = kept ? kept.redo : [];
    // Undo self-check. Add ?verifyUndo=1 to the URL (or call
    // grid.setVerifyUndo(true)) and every action is checked against a real
    // snapshot, with any cell changed outside a transaction reported the
    // moment it happens. Off by default - it doubles the cost of an edit.
    try { if (typeof location !== 'undefined' && /[?&]verifyUndo=1/.test(location.search)) { this.setVerifyUndo(true); window.__monoGrid = this; } } catch {} this.scripts = null; this.onUseInDashboard = null; this.onSheetListChange = null; this.onImportImage = null; // P20: import-as-new-workbook hook
    // Multi-user (UI Plan v3 §5): role-derived UI mode. monoSheets.js
    // overwrites this right after construction; the default keeps the
    // local/offline single-user build behaving exactly as before.
    this.access = { role: 'owner', isOwner: true, canEdit: true, canComment: true };
    this.commentApi = null;            // server-backed comments (Commenter role) when signed in
    this.onSaveConflict = null;
    this.paintClip = null; // Paint format (format painter) one-shot clipboard: {st, nf}
    this._lastPointer = null; this._scrollRAF = null; // drag-select auto-scroll (see startAutoScroll)
    this._colResize = null; this._rowResize = null;   // mouse column/row resize state (see startColResize/startRowResize)
    this._virt = null; this._gridCtx = null; this._scrollWin = null; this._printAll = false; // C1 virtualization state
    this._fontCache = null;                           // M8: per-sheet font sets (see _fontsForSheet)
    // C1: the browser's print path must see ALL rows — the virtualized grid
    // renders only the viewport window, so print renders fully, then restores.
    // Window/document listeners live as long as this grid: destroy() aborts
    // them. A replaced grid used to keep handling every key and mouse-up
    // against the workbook it was built for.
    this._life = new AbortController(); const life = { signal: this._life.signal };
    // The undo safety net (see undoJournal.js): a change to this workbook made
    // with no transaction open - a handler that forgot pushUndo(), or one that
    // writes after an await or an animation frame - opens one here, so it is
    // still undoable. Changes to other workbooks are not this grid's history.
    this._orphan = (sid) => { if (!this.destroyed && this.wb.sheets.some((s) => s.id === sid)) this._openTx(); };
    setOrphanHandler(this._orphan);
    window.addEventListener('beforeprint', () => { if (this._virt) { this._printAll = true; this.render(); } }, life);
    window.addEventListener('afterprint', () => { if (this._printAll) { this._printAll = false; this.render(); } }, life);
    this.ac = new FormulaAutocomplete();
    this.ac.onPick = () => this.syncFromInput(this.editor);
    this.ac.extra = () => (this.scripts && this.scripts.customFunctionDocs ? this.scripts.customFunctionDocs() : []);   // the workbook's own @customfunction help
    this.activeRenderer = gridRenderer;   // P9 — current renderer def
    this.activeViewSpec = null;           // P9 — active ViewSpec or null (null = default grid)
    document.addEventListener('mousemove', (e) => this.onDocMove(e), life);
    document.addEventListener('mouseup', () => {
      if (this.dragKind === 'fill') this.commitFill();
      else if (this.dragKind === 'colmove' || this.dragKind === 'rowmove') this.commitHeaderMove();
      if (this.paintClip && this.dragKind && this.dragKind !== 'pick') this.applyPaintFormat();
      this.dragging = false; this.dragKind = null; this.picking = null;
      this.stopAutoScroll();
      this.endColResize(); this.endRowResize();
    }, life);
    document.addEventListener('keydown', (e) => this.onGlobalKey(e), life);
    this.render();
  }

  /** Stop reacting to the page: called when this grid is replaced. */
  destroy() { this._closeTx(); this.wb._history = { undo: this.undoStack, redo: this.redoStack }; if (orphanHandler() === this._orphan) setOrphanHandler(null); if (this._life) this._life.abort(); this.scripts = null; this.destroyed = true; this._fxPop?.remove(); }
  sheet() { return this.wb.active; }
  sid() { return this.wb.active.id; }

  /* ---------- P9: view switching ---------- */

  /**
   * Switch the active renderer to the given kind + optional ViewSpec.
   * @param {string} kind   — 'grid'|'kanban'|'calendar'|'gallery'|'form'
   * @param {ViewSpec|null} spec — the ViewSpec to activate (null = default grid)
   */
  switchToViewKind(kind, spec = null) {
    const def = getViewKind(kind);
    if (!def) { console.warn('switchToViewKind: unknown kind', kind); return; }
    this.activeRenderer = def;
    this.activeViewSpec = spec;
    this.render();
  }

  /* ---------- render ---------- */
  render() { try { return this._renderNow(); } finally { this._rebaseMeta(); } }
  _renderNow() {
    const sh = this.sheet();
    // Save scroll position before rebuilding DOM — restored below so that
    // formatting actions (font size, bold, etc.) don't jump the viewport.
    const _savedScrollTop  = this.scrollEl?.scrollTop  ?? 0;
    const _savedScrollLeft = this.scrollEl?.scrollLeft ?? 0;
    // Formula bar is its own row (name box + fx + input), directly under the
    // toolbar — like Sheets. It used to be crammed into the toolbar's own
    // flex row via a stretchy center slot, which is what produced the big
    // empty gap and made the toolbar not match the reference screenshot.
    const fxHTML = `<button class="ms-mtools" id="msMTools" title="Show tools" aria-label="Show menus and toolbar">${icon('chevron-down', { size: 16 })}</button><span class="ms-ref mono" id="msRef">${addrToA1(this.active.r, this.active.c)}</span><span class="ms-fx">fx</span><input class="ms-fxinput" id="msFx" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" data-lpignore="true" data-form-type="other" name="ms-fx-${Math.random().toString(36).slice(2, 8)}" placeholder="${this.access && !this.access.canEdit ? 'read-only — select cells to inspect' : 'value, text, or =formula'}" ${this.access && !this.access.canEdit ? 'disabled' : ''} /><div id="msCellBadges" class="ms-cell-badges"></div>`;
    const activeSt = sh.getStyle(this.active.r, this.active.c) || {};
    // The find bar is a child of .ms, so the innerHTML below takes it with it,
    // and every sheet tab and view tab goes through here. Note it now and put
    // it back at the end: a find closes when you close it, not when you look
    // at another tab. Focus has to be noted too, or the rebuilt bar loses the
    // caret and Enter stops stepping through the matches.
    const findOn = !!(this._find && this._find.on);
    const findFocused = findOn && !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('#msFindBar'));
    const _ro = this.access && !this.access.canEdit;
    const _banner = !_ro ? '' : `<div class="ms-role-banner">${icon(this.access.role === 'commenter' ? 'message-square' : 'eye', { size: 13 })}<span>${this.access.role === 'commenter'
      ? '<b>Comment access</b> — you can view, comment, and ask AI.'
      : '<b>View only</b> — you can ask AI about this data.'}</span></div>`;
    this.host.innerHTML = `
      <div class="ms${_ro ? ' ms-readonly' : ''}">
        <div class="ms-menubar-row" id="msMenuBar">${menus.menuBarHTML()}</div>
        ${menus.barsHTML(activeSt)}
        ${_banner}
        <div class="ms-formulabar">${fxHTML}</div>
        <div class="ms-viewtabs" id="msViewTabs"></div>
        <div class="ms-scroll" id="msScroll"></div>
      </div>`;
    this.scrollEl = this.host.querySelector('#msScroll');
    // NOTE: scroll restore is deferred to AFTER the table is materialized into
    // #msScroll (see below, just before applySelection). Setting scrollTop here
    // is a no-op because #msScroll has no scrollable content yet — the browser
    // clamps it to 0 — which is what caused the viewport to jump on every
    // render (backspace, font-size change, etc.).
    // Ctrl+F1 chrome toggle must survive re-renders (render() rebuilds .ms).
    if (this._chromeHidden) this.host.querySelector('.ms')?.classList.add('ms-chrome-hidden');
    // Phones: menus/toolbar/view tabs stay folded away until the ⌄ button asks for them.
    if (this._mTools) this.host.querySelector('.ms')?.classList.add('ms-tools-open');
    this.host.querySelector('#msMTools')?.addEventListener('click', () => this.setPhoneTools(!this._mTools));
    this.scrollEl.style.zoom = (sh.zoom || 100) / 100;
    this.fx = this.host.querySelector('#msFx');
    this.refEl = this.host.querySelector('#msRef');
    menus.wireBars(this, this.host);
    menus.wireMenuBar(this, this.host);
    // Lazy-load any Google Fonts referenced by cells in this sheet.
    // M8 (performance_resolution_report.md): the full-cell scan used to run
    // on EVERY render; the font set is now cached per sheet and rescanned
    // only after a mutation (pushUndo/restore invalidate it).
    for (const _ff of this._fontsForSheet(sh)) menus.loadGoogleFont(_ff);
    this.renderExtMenus();
    // P9: render view tabs strip
    viewTabs.renderTabs(this, this.host.querySelector('#msViewTabs'));
    // P9: build host, materialize the active spec, delegate to active renderer
    const _host = makeHost(this);
    // Materialising is what Kanban/Calendar/Gallery/Form consume - the GRID
    // renderer never touches it. Computing it eagerly meant every grid render
    // built rows x columns of view data and threw it away: on a sheet pasted
    // out to Excel's last column that was 21.6 SECONDS of pure waste per
    // render. Lazy, so only the renderers that need it pay for it.
    Object.defineProperty(_host, 'materialized', {
      configurable: true,
      get: () => {
        if (_host._mat === undefined) _host._mat = materialize(this.engine, this.sid(), this.activeViewSpec || {});
        return _host._mat;
      },
    });
    // C1: gridHTML must window the rows around the scroll position we are
    // about to RESTORE (the fresh #msScroll is still at 0 while it renders).
    this._pendingScrollTop = _savedScrollTop;
    this._pendingScrollLeft = _savedScrollLeft;
    this.activeRenderer.render(_host, this.scrollEl);
    this._pendingScrollTop = null;
    this._pendingScrollLeft = null;
    // C1: re-window the virtualized grid on scroll. The listener is attached
    // to the freshly created #msScroll each render, so it never stacks; it is
    // a cheap no-op while the grid isn't virtualized or a view is active.
    if (this.tableEl) this.scrollEl.addEventListener('scroll', () => this.onViewportScroll(), { passive: true });
    this._lastY = this.scrollEl.scrollTop;
    this.scrollEl.addEventListener('scroll', () => this.phoneFocusOnScroll(), { passive: true });
    // Restore scroll position now that #msScroll actually contains the table
    // (and after style.zoom has been applied, so the scroll metrics are in the
    // correct scale). applySelection() below then only scrolls if the active
    // cell is genuinely outside this restored viewport.
    this.scrollEl.scrollTop  = _savedScrollTop;
    this.scrollEl.scrollLeft = _savedScrollLeft;
    this.applySelection();
    this.renderSheetCharts();
    {
      const ro = this.access && !this.access.canEdit;
      const meta = menus.allCommandMeta().filter((m) => !ro || MonoGrid.RO_COMMANDS.has(m.cmd));
      registerCommands('Sheet', meta.map((m) => ({ id: 'sheet:' + m.cmd, label: m.label, icon: m.icon, kbd: m.kbd, run: () => this.command(m.cmd) })));
    }
    // render() replaces #msScroll's entire DOM subtree on nearly every
    // command, which silently drops keyboard focus — the bug where you
    // have to click a cell again before typing works. Put focus back
    // unless the fx/cell-editor input is (or is about to be) focused.
    if (!this.editing) this.focusGrid();
    // ...which is also why this comes after focusGrid(): the bar takes focus
    // back only if it had it.
    if (findOn) this.openFindBar({ rebuild: true, focus: findFocused });
  }

  /* Which columns to actually emit. Mirrors the row window: everything for a
     normal sheet, and for a very wide one the viewport plus a buffer, with the
     skipped width replaced by filler cells so the scrollbar geometry, sticky
     headers and frozen panes are all unchanged. A merge that straddles an edge
     widens the window, so a merge never renders half of itself. */
  colWindow(sh, visCols, cLeft, colW) {
    const total = visCols.length;
    const fr = sh.frozen || { rows: 0, cols: 0 };
    if (total <= MonoGrid.VIRT_MIN_COLS) return { on: false, first: 0, last: sh.cols - 1, left: 0, right: 0, emit: visCols, renderedAt: 0 };

    // render() rebuilds #msScroll, so while this runs the fresh element is
    // still at 0 - the same trap the row window documents. Use the position we
    // are about to restore, or the window lands on column A every time and you
    // can never scroll right into your data.
    const scrollLeft = this._pendingScrollLeft != null
      ? this._pendingScrollLeft
      : (this.scrollEl ? this.scrollEl.scrollLeft : 0);
    const width = (this.scrollEl && this.scrollEl.clientWidth) || 1200;
    const from = scrollLeft, to = scrollLeft + width;

    let i0 = 0, i1 = total - 1;
    for (let i = 0; i < total; i++) { if (cLeft(visCols[i]) + colW(visCols[i]) >= from) { i0 = i; break; } }
    for (let i = i0; i < total; i++) { i1 = i; if (cLeft(visCols[i]) > to) break; }
    i0 = Math.max(0, i0 - MonoGrid.VIRT_BUFFER_COLS);
    i1 = Math.min(total - 1, i1 + MonoGrid.VIRT_BUFFER_COLS);

    let first = visCols[i0], last = visCols[i1];
    // never split a merge across the edge
    for (const m of (sh.merges || [])) {
      if (m.c1 < first && m.c2 >= first) first = m.c1;
      if (m.c2 > last && m.c1 <= last) last = m.c2;
    }
    // frozen columns are always drawn, so they must not also be padded over
    if (fr.cols > 0 && first < fr.cols) first = 0;

    let left = 0, right = 0;
    const emit = [];
    for (const c of visCols) {
      if (c < fr.cols) { emit.push(c); continue; }          // frozen: always drawn
      if (c < first) { left += colW(c); continue; }
      if (c > last) { right += colW(c); continue; }
      emit.push(c);
    }
    return { on: true, first, last, left, right, emit, renderedAt: scrollLeft };
  }

  gridHTML(sh) {
    const sid = sh.id; this._csCache = {};
    const fr = sh.frozen || { rows: 0, cols: 0 };
    const flt = sh.filter; const hiddenRows = this.hiddenRowSet(sh); const hiddenCols = new Set(sh.hiddenCols || []);
    for (const c of collapsedIndexes(sh.colGroups)) hiddenCols.add(c);
    const covered = new Set(); const span = new Map();
    for (const m of (sh.merges || [])) for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) { if (r === m.r1 && c === m.c1) span.set(r + ',' + c, { rs: m.r2 - m.r1 + 1, cs: m.c2 - m.c1 + 1 }); else covered.add(r + ',' + c); }
    // Column/row sizing: cumulative offsets built from each column's/row's
    // actual (possibly mouse-resized, see startColResize/startRowResize)
    // width/height instead of the old flat "every column is 92px, every row
    // is 30px" assumption — that hardcoding is *why* resize had nowhere to
    // persist to before. Offsets still only count visible (non-hidden) rows
    // and columns, same as before.
    const colW = (c) => sh.getColWidth(c), rowH = (r) => sh.getRowHeight(r);
    const colLeftMap = new Map(); { let acc = 46; for (let c = 0; c < sh.cols; c++) { if (hiddenCols.has(c)) continue; colLeftMap.set(c, acc); acc += colW(c); } }
    const rowTopMap = new Map(); { let acc = 30; for (let r = 0; r < sh.rows; r++) { if (hiddenRows.has(r)) continue; rowTopMap.set(r, acc); acc += rowH(r); } }
    const cLeft = (c) => colLeftMap.get(c) ?? 46, rTop = (r) => rowTopMap.get(r) ?? 30;
    // C1: geometry context, reused by scroll-driven re-windowing. Anything
    // that changes geometry (resize, hide, merge, edit…) goes through
    // render(), which rebuilds this object.
    const visRows = []; for (let r = 0; r < sh.rows; r++) if (!hiddenRows.has(r)) visRows.push(r);
    const visCols = []; for (let c = 0; c < sh.cols; c++) if (!hiddenCols.has(c)) visCols.push(c);
    const visColCount = visCols.length;
    const cw = this.colWindow(sh, visCols, cLeft, colW);
    this._gridCtx = { sid, fr, flt, hiddenRows, hiddenCols, covered, span, colW, rowH, cLeft, rTop, visRows, visCols, visColCount, cw };
    // The last frozen column / row that is showing carries the freeze divider.
    this._gridCtx.lastFc = MonoGrid.lastShowing(fr.cols, hiddenCols); this._gridCtx.lastFr = MonoGrid.lastShowing(fr.rows, hiddenRows);
    // A workbook with a theme draws its default font and colours from it.
    const th = this.wb.theme ? themeOf(this.wb) : null;
    const thStyle = th ? ` style="font-family:${escH(th.font)},var(--font-sans,sans-serif);color:${escH(th.colors.TEXT)};background:${escH(th.colors.BACKGROUND)}"` : '';
    return `<table class="ms-table${sh.gridlines === false ? ' ms-no-gridlines' : ''}" id="msTable"${thStyle}><thead>${this._theadHTML(sh, this._gridCtx)}</thead><tbody>${this._tbodyHTML(sh, this._gridCtx)}</tbody></table>`;
  }

  /** The run of hidden indexes that starts next to `i` on side `dir` (-1 / +1),
      as [first, last], or null when the neighbour is showing. */
  static hiddenRun(hidden, i, dir, count) {
    let j = i + dir; if (j < 0 || j >= count || !hidden.has(j)) return null;
    while (j + dir >= 0 && j + dir < count && hidden.has(j + dir)) j += dir;
    return dir < 0 ? [j, i - 1] : [i + 1, j];
  }
  /** Small arrows on a header whose neighbour is hidden (View > Hide, not a
      filter or a collapsed group): the only on-sheet way to bring it back. */
  _unhideBtns(axis, i, sh) {
    const list = axis === 'col' ? sh.hiddenCols : sh.hiddenRows;
    if (!list || !list.length) return '';
    const set = this._hidSet && this._hidSet.list === list ? this._hidSet.set : (this._hidSet = { list, set: new Set(list) }).set;
    const name = (n) => (axis === 'col' ? colToLetters(n) : String(n + 1));
    let out = '';
    for (const dir of [-1, 1]) {
      const run = MonoGrid.hiddenRun(set, i, dir, axis === 'col' ? sh.cols : sh.rows); if (!run) continue;
      const what = (axis === 'col' ? 'column' : 'row') + (run[0] === run[1] ? ' ' + name(run[0]) : 's ' + name(run[0]) + '–' + name(run[1]));
      out += `<span class="ms-unhide ms-unhide-${axis} ${dir < 0 ? 'before' : 'after'}" data-unhide="${axis}:${run[0]}:${run[1]}" title="Unhide ${what}" role="button" aria-label="Unhide ${what}">${axis === 'col' ? (dir < 0 ? '◂' : '▸') : (dir < 0 ? '▴' : '▾')}</span>`;
    }
    return out;
  }
  unhideRun(axis, from, to) {
    const list = []; for (let i = from; i <= to; i++) list.push(i);
    this.pushUndo(); if (axis === 'col') this.sheet().showCols(list); else this.sheet().showRows(list);
    this.save(); this.render();
  }
  _theadHTML(sh, ctx) {
    const { fr, hiddenCols, colW, cLeft, cw } = ctx;
    let head = `<tr><th class="ms-corner" id="msCorner"></th>`;
    // Walk ONLY the columns being emitted. Looping 0..sh.cols and skipping
    // meant 16,384 iterations per row on a wide sheet - which is what made
    // re-windowing cost seconds instead of milliseconds.
    for (const c of cw.emit) {
      if (cw.on && c === cw.first && cw.left > 0) head += `<th class="ms-pad" style="width:${cw.left}px;min-width:${cw.left}px"></th>`;
      const style = `width:${colW(c)}px;min-width:${colW(c)}px` + (c < fr.cols ? `;position:sticky;left:var(--fz${c},${cLeft(c)}px);z-index:7` : '');
      head += `<th class="ms-colh${c < fr.cols ? ' ms-frz' : ''}" data-c="${c}" style="${style}"><span class="ms-colh-label">${colToLetters(c)}</span>${this._unhideBtns('col', c, sh)}<span class="ms-col-resize" data-resize-c="${c}" title="Drag to resize · double-click to fit"></span></th>`;
    }
    if (cw.on && cw.right > 0) head += `<th class="ms-pad" style="width:${cw.right}px;min-width:${cw.right}px"></th>`;
    head += `</tr>`;
    return head;
  }

  /* Horizontal re-windowing. A full render() tears down and rebuilds #msScroll,
     which at ~340ms per 300px of scroll makes a wide sheet feel broken. Only
     the table's contents change when the column window moves, so rebuild just
     that - the scroll container, its position and its listeners all survive. */
  _renderColumnWindow() {
    const ctx = this._gridCtx; if (!ctx || !this.tableEl || !this.scrollEl) return;
    const sh = this.sheet(); if (!sh || sh.id !== ctx.sid) return;
    ctx.cw = this.colWindow(sh, ctx.visCols, ctx.cLeft, ctx.colW);
    this.tableEl.innerHTML = `<thead>${this._theadHTML(sh, ctx)}</thead><tbody>${this._tbodyHTML(sh, ctx)}</tbody>`;
    this.applySelection({ scroll: false });
  }

  /* C1 (performance_resolution_report.md, Phase 1): windowed tbody.
     Sheets with ≤ VIRT_MIN_ROWS visible rows render every row — output is
     byte-identical to the pre-virtualization builder. Bigger sheets render
     the viewport ± VIRT_BUFFER_ROWS inside height-preserving filler rows, so
     scrollbar geometry, sticky headers and frozen panes are unchanged.
     Frozen rows are ALWAYS rendered; a merge straddling a window edge
     extends the window so merges never render partially. Copy, find, CSV
     export and column autofit read the data model — not the DOM — so they
     are unaffected; browser print re-renders fully via the beforeprint hook. */
  /* Which rows the tbody should contain right now. Also (re)sets this._virt,
     which onViewportScroll reads to decide whether the view has drifted far
     enough to repaint. Split out of _tbodyHTML so _patchRows can ask the same
     question without building any HTML. */
  _rowWindow(sh, ctx) {
    const { fr, rowH, rTop, visRows } = ctx;
    let winStart = 0, winEnd = sh.rows - 1;
    this._virt = null;
    if (!this._printAll && visRows.length > MonoGrid.VIRT_MIN_ROWS && this.scrollEl) {
      const zoom = (sh.zoom || 100) / 100;
      // scrollTop is in content units (same coordinate space as rTop — the
      // same convention as positionFillHandle/beginEdit); clientHeight needs
      // the zoom divided out.
      const stTop = this._pendingScrollTop != null ? this._pendingScrollTop : this.scrollEl.scrollTop;
      const vh = (this.scrollEl.clientHeight || 600) / zoom;
      const B = MonoGrid.VIRT_BUFFER_ROWS;
      let lo = 0, hi = visRows.length - 1, i0 = visRows.length - 1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; const r = visRows[mid]; if (rTop(r) + rowH(r) >= stTop) { i0 = mid; hi = mid - 1; } else lo = mid + 1; }
      lo = 0; hi = visRows.length - 1; let i1 = 0;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (rTop(visRows[mid]) <= stTop + vh) { i1 = mid; lo = mid + 1; } else hi = mid - 1; }
      i0 = Math.max(0, i0 - B); i1 = Math.min(visRows.length - 1, i1 + B);
      winStart = visRows[i0]; winEnd = visRows[i1];
      for (const m of (sh.merges || [])) {           // never split a merge across the window edge
        if (m.r1 < winStart && m.r2 >= winStart) winStart = m.r1;
        if (m.r1 <= winEnd && m.r2 > winEnd) winEnd = m.r2;
      }
      this._virt = { renderedAt: stTop, winStart, winEnd };
    }
    return { winStart, winEnd };
  }

  _tbodyHTML(sh, ctx) {
    const cw = ctx.cw || { on: false, first: 0, last: sh.cols - 1, left: 0, right: 0 };
    const { fr, hiddenRows, rowH, visColCount } = ctx;
    const { winStart, winEnd } = this._rowWindow(sh, ctx);
    let body = ''; let pad = 0;
    const flushPad = () => { if (pad > 0) { body += `<tr class="ms-vfill" style="height:${pad}px"><td colspan="${visColCount + 1}"></td></tr>`; pad = 0; } };
    for (let r = 0; r < sh.rows; r++) {
      if (hiddenRows.has(r)) continue;
      if (this._virt && r >= fr.rows && (r < winStart || r > winEnd)) { pad += rowH(r); continue; }
      flushPad();
      body += this._rowHTML(sh, ctx, cw, r);
    }
    flushPad();
    return body;
  }

  /* One <tr>. Carries data-r so _patchRows can tell which rows the tbody
     already holds by reading the DOM rather than trusting a cache. */
  _rowHTML(sh, ctx, cw, r) {
    const { sid, fr, flt, covered, span, rowH, cLeft, rTop } = ctx;
    let body = '';
      const rowStyle = `height:${rowH(r)}px` + (r < fr.rows ? `;position:sticky;top:var(--ft${r},${rTop(r)}px);z-index:6` : '');
      body += `<tr data-r="${r}"><th class="ms-rowh${r < fr.rows ? ' ms-frz' : ''}" data-r="${r}" style="${rowStyle}"><span class="ms-rowh-label">${r + 1}</span>${this._unhideBtns('row', r, sh)}<span class="ms-row-resize" data-resize-r="${r}" title="Drag to resize · double-click to fit"></span></th>`;
      for (const c of cw.emit) {
        if (cw.on && c === cw.first && cw.left > 0) body += `<td class="ms-pad" style="width:${cw.left}px;min-width:${cw.left}px"></td>`;
        if (covered.has(r + ',' + c)) continue;
        const sp = span.get(r + ',' + c);
        const note = sh.getNote(r, c); const cms = sh.getComments(r, c); const prot = sh.isProtected(r, c);
        const stObj = sh.getStyle(r, c);
        // H9: frozen-pane position/z-index live in CSS classes (ms-frzc /
        // ms-frzr) — only the per-column/per-row pixel offset stays inline.
        let cls = 'ms-cell' + (this.engine.isNumberAt(sid, r, c) ? ' ms-num' : '') + (this.engine.isErrorAt(sid, r, c) ? ' ms-err' : '') + (this.engine.isSpillCell(sid, r, c) ? ' ms-spill' : '') + (this.engine.isSpillAnchor(sid, r, c) ? ' ms-spill-anchor' : '') + (prot ? ' ms-protected' : '') + (stObj && stObj.bdg ? ' ms-bd-glow' : '');
        let style = this.cellStyleAttr(sid, r, c, stObj || undefined);
        const cs = this.colorScaleBg(sid, r, c); if (cs) style += (style ? ';' : '') + 'background:' + cs;
        const db = this.dataBarBg(sid, r, c); if (db) style += (style ? ';' : '') + 'background:' + db;
        if (c < fr.cols) { cls += c === ctx.lastFc ? ' ms-frzc ms-frzc-last' : ' ms-frzc'; style += (style ? ';' : '') + 'left:var(--fz' + c + ',' + cLeft(c) + 'px)'; }
        if (r < fr.rows) { cls += r === ctx.lastFr ? ' ms-frzr ms-frzr-last' : ' ms-frzr'; style += (style ? ';' : '') + 'top:var(--ft' + r + ',' + rTop(r) + 'px)'; }
        const inner = this.cellInnerHtml(sid, r, c, { sh, note, cms, stObj, flt });
        const spanAttr = sp ? ` colspan="${sp.cs}" rowspan="${sp.rs}"` : '';
        body += `<td class="${cls}" data-r="${r}" data-c="${c}"${spanAttr}${style ? ` style="${style}"` : ''}>${inner}</td>`;
      }
      if (cw.on && cw.right > 0) body += `<td class="ms-pad" style="width:${cw.right}px;min-width:${cw.right}px"></td>`;
      body += `</tr>`;
    return body;
  }

  /* C1: scroll handler — re-windows the tbody at most once per animation
     frame, and only after the viewport left the rendered buffer. */
  /* ---- phones: give the grid the screen ---- */
  setPhoneTools(open) {
    this._mTools = !!open;
    this.host.querySelector('.ms')?.classList.toggle('ms-tools-open', this._mTools);
    if (open) document.body.classList.remove('m-focus');
  }
  // Scrolling down tucks the topbar + tools away (like a phone browser's address
  // bar); scrolling back up, or reaching the top, brings the topbar back.
  phoneFocusOnScroll() {
    if (!globalThis.matchMedia?.('(max-width:760px)').matches) return;
    const y = this.scrollEl.scrollTop, dy = y - (this._lastY || 0);
    if (Math.abs(dy) < 24 && y > 8) return;
    this._lastY = y;
    const down = dy > 0 && y > 8;
    document.body.classList.toggle('m-focus', down);
    if (down && this._mTools) this.setPhoneTools(false);
  }

  onViewportScroll() {
    const wide = this._gridCtx && this._gridCtx.cw && this._gridCtx.cw.on;
    if ((!this._virt && !wide) || this._scrollWin) return;
    this._scrollWin = requestAnimationFrame(() => {
      this._scrollWin = null;
      if (!this.scrollEl) return;
      const movedDown = this._virt && Math.abs(this.scrollEl.scrollTop - this._virt.renderedAt) >= MonoGrid.VIRT_SLACK_PX;
      // A very wide sheet re-windows on HORIZONTAL scroll as well - without
      // this you would scroll right into an empty expanse instead of your data.
      const cwNow = this._gridCtx && this._gridCtx.cw;
      const movedAcross = cwNow && cwNow.on && Math.abs(this.scrollEl.scrollLeft - cwNow.renderedAt) >= MonoGrid.VIRT_SLACK_COL_PX;
      if (!movedDown && !movedAcross) return;
      if (movedAcross) { this._renderColumnWindow(); return; }   // cheap: only the table changes
      this._renderViewport();
    });
  }
  /* A scroll repaint changes only the rows that crossed the window edge - a
     400px scroll is ~13 rows out of ~110 rendered. Replacing the whole tbody
     made the browser restyle and lay out every rendered cell: measured on the
     production workbook, 12.9 ms of style+layout per repaint for 2,678 cells,
     on top of 7.4 ms building the HTML and 3.8 ms parsing it. Rows still in
     the window are never detached here, so they keep their computed style and
     their layout boxes, and only the arriving rows cost anything.

     Which rows the tbody holds is read back from the DOM (data-r on each
     <tr>) rather than from a cache, so an edit or a full render between two
     scroll frames cannot desynchronise it. Returns false whenever the tbody
     is not the shape this expects - first paint, a window disjoint from the
     previous one, a sheet that is not virtualized - and the caller then
     rebuilds the whole tbody, which is always correct, just slower. */
  _patchRows(tb, sh, ctx) {
    const prev = this._virt;
    if (!prev || !tb.firstChild || !ctx.cw || !ctx.cw.emit) return false;
    const { winStart, winEnd } = this._rowWindow(sh, ctx);
    if (!this._virt) return false;                                       // no longer windowed
    if (winStart > prev.winEnd || winEnd < prev.winStart) return false;  // disjoint: a rebuild is cheaper
    const { fr, hiddenRows, rowH, visColCount, cw } = ctx;
    // Drop the rows that left the window, and the height fillers, which are
    // rebuilt below at their new sizes.
    for (const tr of [...tb.children]) {
      const a = tr.getAttribute('data-r');
      if (a === null) { tr.remove(); continue; }                         // tr.ms-vfill
      const r = +a;
      if (r >= fr.rows && (r < winStart || r > winEnd)) tr.remove();
    }
    const tpl = document.createElement('template');
    const node = (html) => { tpl.innerHTML = html; return tpl.content.firstChild; };
    let cursor = tb.firstChild, pad = 0;
    const flushPad = () => {
      if (pad > 0) { tb.insertBefore(node(`<tr class="ms-vfill" style="height:${pad}px"><td colspan="${visColCount + 1}"></td></tr>`), cursor); pad = 0; }
    };
    for (let r = 0; r < sh.rows; r++) {
      if (hiddenRows.has(r)) continue;
      if (r >= fr.rows && (r < winStart || r > winEnd)) { pad += rowH(r); continue; }
      flushPad();
      if (cursor && cursor.nodeType === 1 && cursor.getAttribute('data-r') === String(r)) { cursor = cursor.nextSibling; continue; }
      tb.insertBefore(node(this._rowHTML(sh, ctx, cw, r)), cursor);
    }
    flushPad();
    while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
    return true;
  }
  _renderViewport() {
    const tb = this.tableEl && this.tableEl.querySelector('tbody');
    if (!tb || !this._gridCtx) return;
    const sh = this.sheet();
    if (!this._patchRows(tb, sh, this._gridCtx)) tb.innerHTML = this._tbodyHTML(sh, this._gridCtx);
    // Repaint selection classes on the fresh rows WITHOUT scroll-into-view —
    // snapping back to the active cell mid-scroll would fight the user.
    this.applySelection({ scroll: false });
  }

  /* M8: per-sheet font set, cached; invalidated on mutation (pushUndo/restore). */
  _fontsForSheet(sh) {
    this._fontCache ||= new Map();
    let set = this._fontCache.get(sh.id);
    if (!set) {
      set = new Set();
      // ponytail: O(cells) scan, cached per sheet so it is paid once — 58 ms
      // at 600,000 cells, but linear, so ~10 s at 10 crore and that IS a
      // freeze. Upgrade path: only a cell carrying .st can contribute a font,
      // and in a tiled CellStore those all live in the sparse overlay, so ask
      // the store for just those rather than walking every value.
      for (const c of sh.cells.values()) if (c.st?.ff) set.add(c.st.ff);
      this._fontCache.set(sh.id, set);
    }
    return set;
  }
  // Insert link [Ctrl+K] writes =HYPERLINK("url","label") — detect it for
  // click-through rendering. Only literal string-URL calls are recognised
  // (matches the common case of typing/pasting a real link); formula-driven
  // URLs still *evaluate* correctly via the HYPERLINK() builtin, they just
  // won't render as a clickable <a> since the URL isn't known until runtime.
  hyperlinkUrlFor(raw) { if (!raw || raw[0] !== '=') return null; const m = /^=\s*HYPERLINK\s*\(\s*"((?:[^"\\]|\\.)*)"/i.exec(raw); return m ? m[1] : null; }
  tabsHTML() {
    return this.wb.sheets.map((s) => `<button class="ms-tab ${s.id === this.wb.activeSheetId ? 'active' : ''}" data-id="${s.id}">${escH(s.name)}</button>`).join('')
      + `<button class="ms-tab ms-addtab" data-act="addsheet" title="Add sheet">${icon('plus', { size: 13 })}</button>`;
  }

  /* ---------- events ---------- */
  bind() {
    this.tableEl.addEventListener('mousedown', (e) => {
      // Column/row resize handles sit *inside* th.ms-colh/th.ms-rowh, so they
      // must be checked before the header-select logic below (closest('th')
      // would otherwise match the handle too and start a column/row select
      // drag instead of a resize).
      const uh = e.target.closest('.ms-unhide'); if (uh) { e.preventDefault(); e.stopPropagation(); if (e.button === 0) { const [ax, a, b] = uh.dataset.unhide.split(':'); this.unhideRun(ax, +a, +b); } return; }
      const colRz = e.target.closest('.ms-col-resize'); if (colRz) { e.preventDefault(); e.stopPropagation(); return this.startColResize(+colRz.dataset.resizeC, e.clientX); }
      const rowRz = e.target.closest('.ms-row-resize'); if (rowRz) { e.preventDefault(); e.stopPropagation(); return this.startRowResize(+rowRz.dataset.resizeR, e.clientY); }
      const colh = e.target.closest('th.ms-colh'); const rowh = e.target.closest('th.ms-rowh'); const corner = e.target.closest('#msCorner');
      // Dragging across cells to build a range selection was also starting the
      // *browser's* native text-selection drag (bleeding into the sidebar, row
      // numbers, toolbar text, etc., and popping the browser's selection mini
      // toolbar). preventDefault() on the initiating mousedown stops native
      // selection from ever starting, without disabling normal clicks on real
      // interactive controls (checkbox/dropdown/link) inside a cell.
      if (!e.target.closest('input, button, a, .ms-dv, .ms-filt')) e.preventDefault();
      if (corner) { this.commitIfEditing(); this.selKind = 'all'; this.anchor = { r: 0, c: 0 }; this.active = { r: 0, c: 0 }; this.applySelection(); this.focusGrid(); return; }
      if (colh) return this.onHeadDown('col', +colh.dataset.c, e);
      if (rowh) return this.onHeadDown('row', +rowh.dataset.r, e);
      const td = e.target.closest('td.ms-cell'); if (!td) return;
      // Right-click on a cell already inside the current selection → preserve the
      // selection so the context menu can operate on the whole range.
      if (e.button === 2 && this.inSel(+td.dataset.r, +td.dataset.c)) return;
      // Touch: double-tap is unreliable on phones, so tapping the already-selected
      // cell starts editing it (opens the keyboard).
      if (globalThis.matchMedia?.('(pointer:coarse)').matches && !this.editing && this.selKind === 'cell' && this.anchor.r === this.active.r && this.anchor.c === this.active.c && this.active.r === +td.dataset.r && this.active.c === +td.dataset.c) return this.beginEdit();
      this.onCellDown(+td.dataset.r, +td.dataset.c, e);
    });
    this.tableEl.addEventListener('dblclick', (e) => {
      const colRz = e.target.closest('.ms-col-resize'); if (colRz) { e.stopPropagation(); return this.autoFitCol(+colRz.dataset.resizeC); }
      const rowRz = e.target.closest('.ms-row-resize'); if (rowRz) { e.stopPropagation(); return this.autoFitRow(+rowRz.dataset.resizeR); }
      const td = e.target.closest('td.ms-cell'); if (td) { this.select(+td.dataset.r, +td.dataset.c); this.beginEdit(); }
    });
    // Long-press = right-click on touch screens. iOS Safari never fires
    // 'contextmenu', so synthesise one after 550ms of a still finger.
    let lp = null;
    const lpCancel = () => { clearTimeout(lp); lp = null; };
    this.tableEl.addEventListener('touchstart', (e) => {
      lpCancel(); if (e.touches.length !== 1) return;
      const t = e.touches[0], target = e.target;
      lp = setTimeout(() => { lp = null; target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: t.clientX, clientY: t.clientY })); }, 550);
    }, { passive: true });
    ['touchmove', 'touchend', 'touchcancel'].forEach((ev) => this.tableEl.addEventListener(ev, lpCancel, { passive: true }));
    this.tableEl.addEventListener('contextmenu', (e) => {
      if (e.isTrusted) lpCancel();          // Android fired its own — don't open twice
      e.preventDefault();
      // Right-click reacts differently depending on what was clicked — a
      // plain cell, a row number, or a column letter — matching Google
      // Sheets' three distinct context-menu variants (§12/12.1/12.2).
      const colh = e.target.closest('th.ms-colh');
      if (colh) {
        const c = +colh.dataset.c;
        if (!(this.selKind === 'cols' && this.inSel(0, c))) { this.anchor = { r: 0, c }; this.active = { r: 0, c }; this.selKind = 'cols'; this.applySelection(); }
        return menus.showContextMenu(this, e.clientX, e.clientY, 'col');
      }
      const rowh = e.target.closest('th.ms-rowh');
      if (rowh) {
        const r = +rowh.dataset.r;
        if (!(this.selKind === 'rows' && this.inSel(r, 0))) { this.anchor = { r, c: 0 }; this.active = { r, c: 0 }; this.selKind = 'rows'; this.applySelection(); }
        return menus.showContextMenu(this, e.clientX, e.clientY, 'row');
      }
      const td = e.target.closest('td.ms-cell');
      if (td) { const r = +td.dataset.r, c = +td.dataset.c; if (!this.inSel(r, c)) this.select(r, c); }
      menus.showContextMenu(this, e.clientX, e.clientY, 'cell');
    });
    this.tableEl.addEventListener('change', (e) => { const chk = e.target.closest('input.ms-chk'); if (chk) { const td = chk.closest('td.ms-cell'); const r = +td.dataset.r, c = +td.dataset.c; if (this.guardProtected(r, c)) { chk.checked = !chk.checked; return; } this.pushUndo(); this.engine.setRaw(this.sid(), r, c, chk.checked ? 'TRUE' : 'FALSE'); this.save(); this.render(); } });
    this.tableEl.addEventListener('click', (e) => {
      const dv = e.target.closest('.ms-dv'); if (dv) { const td = dv.closest('td.ms-cell'); this.openListDropdown(+td.dataset.r, +td.dataset.c, td); return; }
      const ft = e.target.closest('.ms-filt'); if (ft) { const td = ft.closest('td.ms-cell'); this.openFilterMenu(+td.dataset.c, ft); return; }
      const flag = e.target.closest('.ms-note-flag,.ms-comment-flag'); if (flag) { const td = flag.closest('td.ms-cell'); this.openCellFlag(+td.dataset.r, +td.dataset.c); return; }
    });
    this.fx.addEventListener('focus', () => { if (!this.editing) { this.editing = true; this.editOrigin = { sid: this.sid(), r: this.active.r, c: this.active.c }; this.point = null; } });
    this.fx.addEventListener('input', () => { if (this.editing) { this.point = null; this.syncFromInput(this.fx); this.ac.update(this.fx, this.fx.getBoundingClientRect()); } });
    this.fx.addEventListener('keydown', (e) => this.onEditorKey(e, this.fx));
    this.fx.addEventListener('blur', () => setTimeout(() => { if (this.editing && !this.picking && document.activeElement !== this.editor && !this.ac.visible()) this.commitEdit(); }, 0));

    this.editor.addEventListener('input', () => { this.point = null; this.syncFromInput(this.editor); this.ac.update(this.editor, this.editor.getBoundingClientRect()); });
    this.editor.addEventListener('keydown', (e) => this.onEditorKey(e, this.editor));
    this.editor.addEventListener('blur', () => setTimeout(() => { if (this.editing && !this.picking && document.activeElement !== this.fx && !this.ac.visible()) this.commitEdit(); }, 0));

    this.scrollEl.tabIndex = 0;
    this.scrollEl.addEventListener('keydown', (e) => this.onKey(e));
    this.scrollEl.addEventListener('paste', (e) => this.onPasteEvent(e));
  }

  focusGrid() { this.scrollEl.focus({ preventScroll: true }); }
  _activeInput() { return (this.editing && this.editor.style.display !== 'none' && document.activeElement === this.editor) ? this.editor : this.fx; }

  /* ---------- mouse ---------- */
  onCellDown(r, c, e) {
    if (this.editing && this.canInsertRef()) { this.startPick(r, c); e.preventDefault(); return; }
    this.commitIfEditing();
    this.dragging = true; this.dragKind = 'cell';
    if (e.shiftKey) this.active = { r, c }; else { this.anchor = { r, c }; this.active = { r, c }; }
    this.selKind = 'cell'; this.applySelection(); this.focusGrid();
  }
  onHeadDown(kind, idx, e) {
    if (this.editing && this.canInsertRef()) { this.startPickAxis(kind, idx); e.preventDefault?.(); return; }
    this.commitIfEditing();
    // Mousedown on a header already inside the current col/row selection starts
    // a reorder-drag (Google Sheets behaviour); otherwise it starts a select.
    const selK = kind === 'col' ? 'cols' : 'rows';
    const inThisSel = this.selKind === selK && this.inSel(kind === 'col' ? 0 : idx, kind === 'col' ? idx : 0);
    // Right-click on one of several selected columns/rows: the menu is for all
    // of them. Falling through to the select below collapsed it to one.
    if (inThisSel && e.button === 2) return;
    if (inThisSel && !e.shiftKey && e.button !== 2) {
      const s = this.rect();
      this._headerMove = { kind, from: kind === 'col' ? s.c1 : s.r1, count: kind === 'col' ? (s.c2 - s.c1 + 1) : (s.r2 - s.r1 + 1), hover: null };
      this.dragging = true; this.dragKind = kind === 'col' ? 'colmove' : 'rowmove';
      this.focusGrid(); return;
    }
    if (e.button !== 2) { this.dragging = true; this.dragKind = kind; }
    const a = kind === 'col' ? { r: 0, c: idx } : { r: idx, c: 0 };
    if (e.shiftKey) this.active = a; else { this.anchor = a; this.active = a; }
    this.selKind = selK;
    this.applySelection(); this.focusGrid();
  }
  updateHeaderMoveTarget(axis, idx) {
    const m = this._headerMove; if (!m || m.kind !== axis) return;
    m.hover = idx; this.showHeaderMoveIndicator(axis, idx);
  }
  // Drop-position: block goes before `hover` if left/above it, else after.
  _headerMoveTo(m) {
    const h = m.hover; if (h == null) return null;
    if (h < m.from) return h;
    if (h >= m.from + m.count) return h + 1;
    return null; // inside the moving block → no-op
  }
  showHeaderMoveIndicator(axis, hover) {
    if (!this.scrollEl) return;
    let ind = this.scrollEl.querySelector('#msMoveInd');
    if (!ind) { ind = document.createElement('div'); ind.id = 'msMoveInd'; ind.className = 'ms-move-ind'; this.scrollEl.appendChild(ind); }
    const m = this._headerMove; const to = this._headerMoveTo(m);
    if (to == null) { ind.style.display = 'none'; return; }
    const zoom = (this.sheet().zoom || 100) / 100;
    const cRect = this.scrollEl.getBoundingClientRect();
    if (axis === 'col') {
      const before = to < this.sheet().cols;
      const th = this.tableEl.querySelector(`th.ms-colh[data-c="${before ? to : this.sheet().cols - 1}"]`); if (!th) { ind.style.display = 'none'; return; }
      const tr = th.getBoundingClientRect();
      const x = ((before ? tr.left : tr.right) - cRect.left) / zoom + this.scrollEl.scrollLeft;
      Object.assign(ind.style, { display: 'block', left: (x - 1) + 'px', top: this.scrollEl.scrollTop + 'px', width: '2px', height: this.tableEl.offsetHeight + 'px' });
    } else {
      const before = to < this.sheet().rows;
      const th = this.tableEl.querySelector(`th.ms-rowh[data-r="${before ? to : this.sheet().rows - 1}"]`); if (!th) { ind.style.display = 'none'; return; }
      const tr = th.getBoundingClientRect();
      const y = ((before ? tr.top : tr.bottom) - cRect.top) / zoom + this.scrollEl.scrollTop;
      Object.assign(ind.style, { display: 'block', top: (y - 1) + 'px', left: this.scrollEl.scrollLeft + 'px', height: '2px', width: this.tableEl.offsetWidth + 'px' });
    }
  }
  hideHeaderMoveIndicator() { const ind = this.scrollEl?.querySelector('#msMoveInd'); if (ind) ind.style.display = 'none'; }
  commitHeaderMove() {
    const m = this._headerMove; this._headerMove = null; this.hideHeaderMoveIndicator();
    if (!m) return;
    const to = this._headerMoveTo(m); if (to == null || to === m.from) return;
    const sid = this.sid();
    this.pushUndo();
    if (m.kind === 'col') this.engine.moveCols(sid, m.from, m.count, to);
    else this.engine.moveRows(sid, m.from, m.count, to);
    const dest = to > m.from ? to - m.count : to;   // new start of the moved block
    if (m.kind === 'col') { this.selKind = 'cols'; this.anchor = { r: 0, c: dest }; this.active = { r: 0, c: dest + m.count - 1 }; }
    else { this.selKind = 'rows'; this.anchor = { r: dest, c: 0 }; this.active = { r: dest + m.count - 1, c: 0 }; }
    this.save(); this.render();
  }
  onDocMove(e) {
    if (this._colResize) return this.moveColResize(e);
    if (this._rowResize) return this.moveRowResize(e);
    if (!this.dragging) return;
    this._lastPointer = { x: e.clientX, y: e.clientY };
    this.updateDragTarget(e.clientX, e.clientY);
    this.startAutoScroll();
  }
  // Shared by onDocMove (live mousemove) and the auto-scroll loop below
  // (synthetic "the view scrolled under a stationary pointer" updates) —
  // both need to re-resolve which cell/row/col is now under the last known
  // pointer position and extend the selection/range-pick to it.
  updateDragTarget(x, y) {
    const el = document.elementFromPoint(x, y); if (!el || !el.closest) return;
    if (this.dragKind === 'pick') { const td = el.closest('td.ms-cell'); if (td) this.extendPick(+td.dataset.r, +td.dataset.c); return; }
    if (this.dragKind === 'fill') { const td = el.closest('td.ms-cell'); if (td) this.updateFillTarget(+td.dataset.r, +td.dataset.c); return; }
    if (this.dragKind === 'colmove') { const th = el.closest('th.ms-colh'); if (th) this.updateHeaderMoveTarget('col', +th.dataset.c); return; }
    if (this.dragKind === 'rowmove') { const th = el.closest('th.ms-rowh'); if (th) this.updateHeaderMoveTarget('row', +th.dataset.r); return; }
    if (this.dragKind === 'cell') { const td = el.closest('td.ms-cell'); if (td) { this.active = { r: +td.dataset.r, c: +td.dataset.c }; this.applySelection(); } }
    else if (this.dragKind === 'col') { const th = el.closest('th.ms-colh'); if (th) { this.active = { r: 0, c: +th.dataset.c }; this.applySelection(); } }
    else if (this.dragKind === 'row') { const th = el.closest('th.ms-rowh'); if (th) { this.active = { r: +th.dataset.r, c: 0 }; this.applySelection(); } }
  }
  // Drag-select auto-scroll — holding (or dragging) the pointer at/past the
  // edge of #msScroll while selecting a range used to do nothing: plain
  // mousemove-driven selection only runs when a mousemove event actually
  // fires, so once the pointer left the scrollable area (or just stopped
  // moving right at the edge) the selection could never grow further and
  // the view never scrolled — the reported "can't drag-select across the
  // sheet" bug. This runs on its own requestAnimationFrame loop, independent
  // of mousemove, scrolling #msScroll toward the pointer at a speed that
  // ramps up the further past the edge it is, and re-derives the selection
  // target after every scroll step since the content just moved under an
  // unmoving pointer.
  static headerDragAxis(kind, dx, dy) { return kind === 'col' || kind === 'colmove' ? [dx, 0] : kind === 'row' || kind === 'rowmove' ? [0, dy] : [dx, dy]; }
  startAutoScroll() {
    if (this._scrollRAF || !this.scrollEl) return;
    const EDGE = 32, MAXSPEED = 26;
    const step = () => {
      this._scrollRAF = null;
      if (!this.dragging || !this._lastPointer || !this.scrollEl) return;
      const rect = this.scrollEl.getBoundingClientRect();
      const { x, y } = this._lastPointer;
      let dx = 0, dy = 0;
      if (x < rect.left + EDGE) dx = -MAXSPEED * (1 - Math.max(0, x - rect.left) / EDGE);
      else if (x > rect.right - EDGE) dx = MAXSPEED * (1 - Math.max(0, rect.right - x) / EDGE);
      if (y < rect.top + EDGE) dy = -MAXSPEED * (1 - Math.max(0, y - rect.top) / EDGE);
      else if (y > rect.bottom - EDGE) dy = MAXSPEED * (1 - Math.max(0, rect.bottom - y) / EDGE);
      // A drag along the column letters sits ON the top edge, and one along the
      // row numbers on the left edge: that is where those headers are, not a
      // request to scroll. Without this, selecting columns crept the sheet up.
      [dx, dy] = MonoGrid.headerDragAxis(this.dragKind, dx, dy);
      if (dx || dy) {
        const before = { l: this.scrollEl.scrollLeft, t: this.scrollEl.scrollTop };
        this.scrollEl.scrollLeft += dx; this.scrollEl.scrollTop += dy;
        if (this.scrollEl.scrollLeft !== before.l || this.scrollEl.scrollTop !== before.t) this.updateDragTarget(x, y);
      }
      this._scrollRAF = requestAnimationFrame(step);
    };
    this._scrollRAF = requestAnimationFrame(step);
  }
  stopAutoScroll() { if (this._scrollRAF) { cancelAnimationFrame(this._scrollRAF); this._scrollRAF = null; } }

  /* ---------- Mouse column width / row height resize ----------
   * Right-click header → Resize column/row (menus.js) drive the same
   * underlying sh.setColWidth/setRowHeight as dragging the little edge
   * handle rendered on every header cell (.ms-col-resize/.ms-row-resize,
   * added in gridHTML). Dragging only touches the live DOM (the one header
   * cell's inline width/height — table-layout:fixed recomputes the whole
   * column from that immediately) so it stays smooth even on a big sheet;
   * the model is only written once, on mouseup, which is also when undo
   * gets a checkpoint and sticky frozen-header offsets get trued up via a
   * normal render().
   */
  startColResize(c, clientX) {
    this.commitIfEditing();
    const th = this.tableEl.querySelector(`th.ms-colh[data-c="${c}"]`); if (!th) return;
    this._colResize = { c, startX: clientX, startW: this.sheet().getColWidth(c), th };
    document.body.classList.add('ms-resizing-col');
    this.showResizeGuide('v', clientX);
  }
  moveColResize(e) {
    const rs = this._colResize; if (!rs) return;
    const w = Math.max(24, Math.round(rs.startW + (e.clientX - rs.startX)));
    rs.liveW = w; rs.th.style.width = w + 'px'; rs.th.style.minWidth = w + 'px';
    this.showResizeGuide('v', e.clientX);
  }
  endColResize() {
    const rs = this._colResize; if (!rs) return;
    this._colResize = null; document.body.classList.remove('ms-resizing-col'); this.hideResizeGuide();
    if (rs.liveW != null && rs.liveW !== rs.startW) { this.pushUndo(); this.sheet().setColWidth(rs.c, rs.liveW); this.save(); this.render(); }
  }
  startRowResize(r, clientY) {
    this.commitIfEditing();
    const th = this.tableEl.querySelector(`th.ms-rowh[data-r="${r}"]`); if (!th) return;
    this._rowResize = { r, startY: clientY, startH: this.sheet().getRowHeight(r), th };
    document.body.classList.add('ms-resizing-row');
    this.showResizeGuide('h', clientY);
  }
  moveRowResize(e) {
    const rs = this._rowResize; if (!rs) return;
    const h = Math.max(16, Math.round(rs.startH + (e.clientY - rs.startY)));
    rs.liveH = h; rs.th.style.height = h + 'px';
    this.showResizeGuide('h', e.clientY);
  }
  endRowResize() {
    const rs = this._rowResize; if (!rs) return;
    this._rowResize = null; document.body.classList.remove('ms-resizing-row'); this.hideResizeGuide();
    if (rs.liveH != null && rs.liveH !== rs.startH) { this.pushUndo(); this.sheet().setRowHeight(rs.r, rs.liveH); this.save(); this.render(); }
  }
  showResizeGuide(axis, pos) {
    if (!this.scrollEl) return;
    let g = document.getElementById('msResizeGuide');
    if (!g) { g = document.createElement('div'); g.id = 'msResizeGuide'; g.className = 'ms-resize-guide'; document.body.appendChild(g); }
    const rect = this.scrollEl.getBoundingClientRect();
    if (axis === 'v') Object.assign(g.style, { left: pos + 'px', top: rect.top + 'px', width: '2px', height: rect.height + 'px' });
    else Object.assign(g.style, { left: rect.left + 'px', top: pos + 'px', width: rect.width + 'px', height: '2px' });
  }
  hideResizeGuide() { document.getElementById('msResizeGuide')?.remove(); }
  // Google Sheets' "Resize to fit data" — measure the widest rendered value
  // in the column with a scratch canvas (fast, no DOM layout thrash) and
  // size the column to match. measureFitWidth() is the pure measurement so
  // multi-column fits (resizeColFitSel) can loop it without re-rendering
  // between every column.
  measureFitWidth(c) {
    const sh = this.sheet(); const sid = sh.id;
    const ctx = this._measureCtx || (this._measureCtx = document.createElement('canvas').getContext('2d'));
    ctx.font = '13px Inter, system-ui, sans-serif';
    let max = 0;
    for (let r = 0; r < sh.rows; r++) { const s = this.engine.getDisplay(sid, r, c); if (s) max = Math.max(max, ctx.measureText(String(s)).width); }
    const header = ctx.measureText(colToLetters(c)).width;
    return Math.max(36, Math.min(480, Math.round(Math.max(max, header) + 24)));
  }
  autoFitCol(c) { this.pushUndo(); this.sheet().setColWidth(c, this.measureFitWidth(c)); this.save(); this.render(); }
  // Rows in Mono are single-line by default (Format → Wrap text is what
  // makes a row need extra height) — "fit" for a row without wrap is just
  // its default height; a wrapped row's fit height would need a real
  // layout measurement pass, out of scope here (same class of disclosed
  // simplification as pasteTransposed above).
  autoFitRow(r) { this.pushUndo(); this.sheet().setRowHeight(r, MonoSheet.DEFAULT_ROW_H); this.save(); this.render(); }
  // Right-click header → Resize row/column (menus.js rowHeaderItems/colHeaderItems).
  resizeRowPrompt() {
    const { r1, r2 } = this.rect(); const cur = this.sheet().getRowHeight(r1);
    const v = prompt(r2 > r1 ? `Row height (px) for rows ${r1 + 1}-${r2 + 1}` : `Row height (px) for row ${r1 + 1}`, cur);
    if (v == null) return; const h = Math.max(16, Math.min(500, parseInt(v, 10) || cur));
    this.pushUndo(); const sh = this.sheet(); for (let r = r1; r <= r2; r++) sh.setRowHeight(r, h); this.save(); this.render();
  }
  resizeRowFitSel() { const { r1, r2 } = this.rect(); this.pushUndo(); const sh = this.sheet(); for (let r = r1; r <= r2; r++) sh.setRowHeight(r, MonoSheet.DEFAULT_ROW_H); this.save(); this.render(); }
  resizeColPrompt() {
    const { c1, c2 } = this.rect(); const cur = this.sheet().getColWidth(c1);
    const v = prompt(c2 > c1 ? `Column width (px) for columns ${colToLetters(c1)}-${colToLetters(c2)}` : `Column width (px) for column ${colToLetters(c1)}`, cur);
    if (v == null) return; const w = Math.max(24, Math.min(600, parseInt(v, 10) || cur));
    this.pushUndo(); const sh = this.sheet(); for (let c = c1; c <= c2; c++) sh.setColWidth(c, w); this.save(); this.render();
  }
  resizeColFitSel() { const { c1, c2 } = this.rect(); this.pushUndo(); const sh = this.sheet(); for (let c = c1; c <= c2; c++) sh.setColWidth(c, this.measureFitWidth(c)); this.save(); this.render(); }
  resizeAllColsSel() {
    const { c1 } = this.rect(); const sh = this.sheet(); const cur = sh.getColWidth(c1);
    const v = prompt('Set width (px) for every column', cur); if (v == null) return;
    const w = Math.max(24, Math.min(600, parseInt(v, 10) || cur));
    this.pushUndo(); for (let c = 0; c < sh.cols; c++) sh.setColWidth(c, w); this.save(); this.render();
  }

  /* ---------- selection ---------- */
  rect() {
    const sh = this.sheet(); let r1 = Math.min(this.anchor.r, this.active.r), r2 = Math.max(this.anchor.r, this.active.r), c1 = Math.min(this.anchor.c, this.active.c), c2 = Math.max(this.anchor.c, this.active.c);
    if (this.selKind === 'cols') { r1 = 0; r2 = sh.rows - 1; } else if (this.selKind === 'rows') { c1 = 0; c2 = sh.cols - 1; } else if (this.selKind === 'all') { r1 = 0; c1 = 0; r2 = sh.rows - 1; c2 = sh.cols - 1; }
    return { r1, c1, r2, c2 };
  }
  /** Should the view jump to the active cell when it is off screen? Not for a
      column / row / select-all selection: its "active cell" is row 1 or column
      A by convention, so following it threw the view to the top (or the left)
      while columns were being selected further down the sheet. */
  _followsActive() { return this.selKind !== 'cols' && this.selKind !== 'rows' && this.selKind !== 'all'; }
  inSel(r, c) { const s = this.rect(); return r >= s.r1 && r <= s.r2 && c >= s.c1 && c <= s.c2; }
  cellAt(r, c) { return this.tableEl.querySelector(`td.ms-cell[data-r="${r}"][data-c="${c}"]`); }
  // Inner HTML for one cell — shared by the full table renderer and paintCell.
  // paintCell previously did `td.textContent = display`, which destroyed every
  // child element in the cell (border overlay, note/comment flags, dropdown
  // chevrons, checkboxes, hyperlinks, rich widgets) on the fast repaint path
  // after commitEdit — the "border disappears on double-click / formula-bar
  // enter, reappears on next full render" bug. One builder, no divergence.
  cellInnerHtml(sid, r, c, pre = {}) {
    const sh = pre.sh || this.sheet();
    const note = pre.note !== undefined ? pre.note : sh.getNote(r, c);
    const cms = pre.cms !== undefined ? pre.cms : sh.getComments(r, c);
    const stObj = pre.stObj !== undefined ? pre.stObj : sh.getStyle(r, c);
    const flt = pre.flt !== undefined ? pre.flt : sh.filter;
    const dv = this.validationAt(sid, r, c);
    const raw = this.engine.getRaw(sid, r, c);
    let inner;
    if (sh.showFormulas && raw && raw[0] === '=') inner = escH(raw);
    else inner = escH(this.engine.getDisplay(sid, r, c)).replace(/\n/g, '<br>'); // Alt+Enter in-cell newlines
    // =IMAGE(...) and images placed in cells: draw the picture (raw check first keeps this free for other cells)
    if (!sh.showFormulas && raw && raw[0] === '=' && /IMAGE\s*\(/i.test(raw)) { const v = this.engine.getValue(sid, r, c); if (isImageValue(v)) inner = cellImageHtml(v); }
    if (dv && dv.kind === 'checkbox') inner = `<input type="checkbox" class="ms-chk"${String(this.engine.getValue(sid, r, c)).toUpperCase() === 'TRUE' ? ' checked' : ''}>`;
    else if (dv && dv.kind === 'list') inner += `<span class="ms-dv">${icon('chevron-down', { size: 9 })}</span>`;
    else {
      // P10: check for rich cell type widget (rating, progress, email, url, phone…)
      const ctHtml = !sh.showFormulas ? widgetFor(sh, c, this.engine.getValue(sid, r, c), this.engine) : null;
      if (ctHtml) inner = ctHtml;
      else { const url = this.hyperlinkUrlFor(raw); if (url) inner = `<a href="${escH(url)}" target="_blank" rel="noopener" class="ms-link" onclick="event.stopPropagation()">${inner}</a>`; }
    }
    if (flt && r === flt.range.r1 && c >= flt.range.c1 && c <= flt.range.c2) inner += `<span class="ms-filt${(flt.cols[c] && ((flt.cols[c].hidden || []).length || flt.cols[c].criteria || flt.cols[c].visibleBg || flt.cols[c].visibleFg)) ? ' on' : ''}" data-fc="${c}">${icon('chevron-down', { size: 9 })}</span>`;
    if (note) inner += `<span class="ms-note-flag" title="${escH(note)}"></span>`;
    if (cms && cms.length) inner += `<span class="ms-comment-flag" data-cm="1"></span>`;
    if (stObj) inner += this.borderOverlayHtml(stObj);
    return inner;
  }
  paintCell(r, c) {
    if (this.sheet().charts && this.sheet().charts.length) this.queueChartRefresh();   // images don't depend on cells
    const td = this.cellAt(r, c); if (!td) return; const sid = this.sid();
    const stObj = this.sheet().getStyle(r, c);
    td.innerHTML = this.cellInnerHtml(sid, r, c, { stObj });
    td.classList.toggle('ms-num', this.engine.isNumberAt(sid, r, c));
    td.classList.toggle('ms-err', this.engine.isErrorAt(sid, r, c));
    td.classList.toggle('ms-bd-glow', !!(stObj && stObj.bdg));
  }
  /** The highest index below `count` that is not hidden, or -1. */
  static lastShowing(count, hidden) { for (let i = count - 1; i >= 0; i--) if (!hidden.has(i)) return i; return -1; }
  /** Where each frozen column must stick, from the widths the browser really
      drew: the corner, then each frozen column after the one before it. */
  static frozenOffsets(cornerWidth, widths) {
    const out = []; let acc = cornerWidth;
    for (const w of widths) { out.push(acc); acc += w; }
    return out;
  }
  /** Frozen columns stick at an offset from the left edge. That offset was
      computed from each column's SET width, but the browser draws a column
      wider than its set width when its text needs it (a date with a time in a
      narrow column). The next frozen column then stuck too far left and slid
      over it as soon as the sheet was scrolled sideways. So: measure, and hand
      the real offsets to the cells through CSS variables (--fz0, --fz1, ...)
      on the table. One write, however many rows are showing. */
  _syncFrozen() {
    const ctx = this._gridCtx, t = this.tableEl;
    if (!ctx || !t || !ctx.fr || (!ctx.fr.cols && !ctx.fr.rows)) return;
    const corner = t.querySelector('th.ms-corner');
    // A frozen cell is drawn on its own layer. On a whole pixel it is crisp; on
    // a fraction of one the layer is resampled and its 1px gridline smears to
    // nothing. Text-driven column widths are fractional (207.23px), so a frozen
    // column is widened to the next whole pixel before its offset is taken.
    const cols = [], widths = [];
    const scale = (t.offsetWidth && t.getBoundingClientRect().width / t.offsetWidth) || 1;   // sheet zoom
    for (let c = 0; c < ctx.fr.cols; c++) {
      const th = t.querySelector(`th.ms-colh[data-c="${c}"]`); if (!th) continue;
      const w = MonoGrid.wholePixels(th.getBoundingClientRect().width, th.offsetWidth, scale);
      if (w !== th.offsetWidth) { th.style.width = w + 'px'; th.style.minWidth = w + 'px'; }
      cols.push(c); widths.push(w);
    }
    const lefts = MonoGrid.frozenOffsets(corner ? corner.offsetWidth : 46, widths);
    cols.forEach((c, i) => t.style.setProperty('--fz' + c, lefts[i] + 'px'));
    // Frozen rows, the same way: each sticks below the header and the frozen
    // rows above it, at the heights they were really drawn.
    const rows = [], heights = [];
    for (let r = 0; r < ctx.fr.rows; r++) { const th = t.querySelector(`th.ms-rowh[data-r="${r}"]`); if (th) { rows.push(r); heights.push(th.offsetHeight); } }
    const tops = MonoGrid.frozenOffsets(corner ? corner.offsetHeight : 30, heights);
    rows.forEach((r, i) => t.style.setProperty('--ft' + r, tops[i] + 'px'));
  }
  /** A drawn width in whole layout pixels, rounded UP when the browser gave
      it a fraction: offsetWidth alone rounds 207.23 down to 207, which is
      narrower than the column really is. `scale` is the sheet zoom. */
  static wholePixels(rectWidth, offsetWidth, scale = 1) {
    const exact = rectWidth / (scale || 1);
    return Math.abs(exact - Math.round(exact)) > 0.02 ? Math.ceil(exact) : offsetWidth;
  }
  /** How far to scroll so a cell is fully in view: not under the headers, and
      not under the frozen rows and columns either. `pin` is where free space
      starts (the right edge of the last frozen column, the bottom of the last
      frozen row), or the header edge when the cell itself is frozen.
      Returns { dx, dy } to add to scrollLeft / scrollTop. */
  static scrollIntoViewDelta(cell, view, pin) {
    let dx = 0, dy = 0;
    if (cell.bottom > view.bottom) dy = cell.bottom - view.bottom;
    else if (cell.top < pin.top) dy = cell.top - pin.top;
    if (cell.right > view.right) dx = cell.right - view.right;
    else if (cell.left < pin.left) dx = cell.left - pin.left;
    return { dx, dy };
  }
  /** Where free (unfrozen) space starts on screen, for the cell at r,c. */
  _pinEdges(r, c) {
    const t = this.tableEl, fr = (this._gridCtx && this._gridCtx.fr) || { rows: 0, cols: 0 };
    const corner = t.querySelector('th.ms-corner').getBoundingClientRect();
    let left = corner.right, top = corner.bottom;
    if (c >= fr.cols) for (let k = fr.cols - 1; k >= 0; k--) { const th = t.querySelector(`th.ms-colh[data-c="${k}"]`); if (th) { left = th.getBoundingClientRect().right; break; } }
    if (r >= fr.rows) for (let k = fr.rows - 1; k >= 0; k--) { const th = t.querySelector(`th.ms-rowh[data-r="${k}"]`); if (th) { top = th.getBoundingClientRect().bottom; break; } }
    return { left, top };
  }
  applySelection(opts = {}) {
    if (!this.tableEl) return; // non-grid renderer active — no table to update
    this.tableEl.querySelectorAll('.insel,.sel,.hl,.sel-row,.fmatch').forEach((el) => el.classList.remove('insel', 'sel', 'hl', 'sel-row', 'fmatch'));
    const aa = this.mergeAnchor(this.active.r, this.active.c) || this.active;
    // C1: with a virtualized grid the active cell may be OUTSIDE the rendered
    // window (Ctrl+End, Ctrl+arrow, Name-box jump…). Scroll it in and
    // re-window BEFORE painting so the classes land on real nodes. Skipped
    // for scroll-driven repaints (opts.scroll === false) — yanking the view
    // back to the active cell mid-scroll would fight the user.
    const windowed = this._virt || !!(this._gridCtx && this._gridCtx.cw && this._gridCtx.cw.on);
    if (opts.scroll !== false && windowed && this._gridCtx && this._followsActive() && !this.cellAt(aa.r, aa.c)) {
      const zoom = (this.sheet().zoom || 100) / 100;
      const vh = (this.scrollEl?.clientHeight || 600) / zoom;
      this.scrollEl.scrollTop = Math.max(0, this._gridCtx.rTop(aa.r) - vh / 2);
      const tb = this.tableEl.querySelector('tbody');
      if (tb) tb.innerHTML = this._tbodyHTML(this.sheet(), this._gridCtx);
    }
    this._syncFrozen();     // every render and re-window ends here, with the table laid out
    const { r1, c1, r2, c2 } = this.rect();
    // Always walk the RENDERED cells, never the selected range. Only rendered
    // cells can carry a class, so this is equivalent - and it is the only
    // version that is bounded. The old code took this path only when ROW
    // virtualization was on, so a 261-row x 16,384-column sheet (rows below
    // the row threshold, columns far above it) fell into the range loop and
    // did 4.28 MILLION cellAt() lookups on Select All. The tab locked up hard
    // enough that DevTools could not be opened.
    // Walk whichever side is smaller, same rule as getBadgesForSelection.
    //
    // Walking every rendered cell is what keeps Select All bounded (see the
    // note above), but it is also what runs on EVERY SCROLL FRAME, because
    // _renderViewport replaces the tbody and repaints the selection onto the
    // fresh nodes. Measured on a real scroll: applySelection was 367 ms of a
    // 745 ms _renderViewport — more than building the HTML — spent reading
    // td.dataset.r/.c on ~2,600 cells to find the ONE that is selected.
    // dataset is a DOMStringMap proxy, so that is 5,200 slow property reads
    // a frame. A selection is almost always one cell.
    const selCount = (r2 - r1 + 1) * (c2 - c1 + 1);
    if (selCount <= MonoGrid.SEL_DIRECT_MAX) {
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
        const td = this.cellAt(r, c);
        if (td) td.classList.add('insel');
      }
    } else {
      this.tableEl.querySelectorAll('td.ms-cell').forEach((td) => {
        const r = +td.getAttribute('data-r'), c = +td.getAttribute('data-c');
        if (r >= r1 && r <= r2 && c >= c1 && c <= c2) td.classList.add('insel');
      });
    }
    const at = this.cellAt(aa.r, aa.c);
    if (at) {
      at.classList.add('sel');
      if (opts.scroll !== false) {
        // Scroll only within ms-scroll — never the page — so the topbar stays visible.
        // scrollIntoView() picks the nearest scrollable ancestor which can be the page
        // body when ms-scroll is sized to show all rows (height:auto before the flex
        // constraint kicks in, or after a sync render resets the layout).
        const cr = at.getBoundingClientRect(), sr = this.scrollEl.getBoundingClientRect();
        // Free space starts after the headers AND after any frozen rows and
        // columns: stopping at the headers left the active cell hidden under
        // the frozen pane when arrowing back towards it.
        const d = MonoGrid.scrollIntoViewDelta(cr, sr, this._pinEdges(aa.r, aa.c));
        // Follow the active cell only along the axis the selection moves on: a
        // column selection's active cell is in row 1, a row selection's in column A.
        const kind = this.selKind, vert = kind !== 'cols' && kind !== 'all', horiz = kind !== 'rows' && kind !== 'all';
        if (vert && d.dy) this.scrollEl.scrollTop += d.dy;
        if (horiz && d.dx) this.scrollEl.scrollLeft += d.dx;
      }
    }
    // Highlight the entire active row with sel-row (keyboard-driven, distinct from mouse hover)
    const sh = this.sheet();
    this.tableEl.querySelectorAll(`td.ms-cell[data-r="${this.active.r}"]`).forEach((td) => td.classList.add('sel-row'));
    // Find-bar matches. Walks the RENDERED cells, not the hit list, for the
    // same reason the selection does: a one-letter query can match every cell
    // on the sheet, but only what is on screen can carry a class. Costs
    // nothing when the find bar is closed.
    if (this._findHits && this._findHits.size) {
      const fh = this._findHits, cols = sh.cols;
      this.tableEl.querySelectorAll('td.ms-cell').forEach((td) => {
        if (fh.has(+td.getAttribute('data-r') * cols + +td.getAttribute('data-c'))) td.classList.add('fmatch');
      });
    }
    // Same rule as the cells above: walk the RENDERED headers, never the
    // selected range. Select All on a 16,384-column sheet meant 16,384
    // querySelector calls for the column headers alone.
    this.tableEl.querySelectorAll('th.ms-colh').forEach((th) => { const c = +th.dataset.c; if (c >= c1 && c <= c2) th.classList.add('hl'); });
    this.tableEl.querySelectorAll('th.ms-rowh').forEach((th) => { const r = +th.dataset.r; if (r >= r1 && r <= r2) th.classList.add('hl'); });
    this.refEl.textContent = (r1 === r2 && c1 === c2) ? addrToA1(r1, c1) : addrToA1(r1, c1) + ':' + addrToA1(r2, c2);
    // onSelectionChange: only when the selection really moved, never on the
    // first paint or a redraw of the same selection.
    if (this.scripts && this.scripts.fireSelection) {
      const key = this.sid() + '|' + r1 + ',' + c1 + ':' + r2 + ',' + c2;
      if (key !== this._lastSelKey) { const first = this._lastSelKey == null; this._lastSelKey = key; if (!first) this.scripts.fireSelection({ sid: this.sid(), r1, c1, r2, c2 }); }
      if (this.scripts.recording && this._recSel !== key) { this._recSel = key; this.scripts.record({ code: "spreadsheet.getRange('" + ((r1 === r2 && c1 === c2) ? addrToA1(r1, c1) : addrToA1(r1, c1) + ':' + addrToA1(r2, c2)) + "').activate();" }); }
    }
    if (!this.editing) this.fx.value = this.engine.getRaw(this.sid(), aa.r, aa.c);
    this.refreshBadges();
    this.positionFillHandle();
    // Sync font family button + size input with active cell's style
    { const _st = sh.getStyle(this.active.r, this.active.c) || {};
      const _btn = this.host?.querySelector('#cbFontFamilyBtn');
      if (_btn) { const _ff = _st.ff || ''; _btn.textContent = _ff || 'Default'; _btn.style.fontFamily = _ff ? `'${_ff}',sans-serif` : ''; _btn.dataset.ff = _ff; }
      const _fs = this.host?.querySelector('#cbFontSize');
      if (_fs && document.activeElement !== _fs) _fs.value = _st.fs || 12; }
  }
  select(r, c, extend) { const sh = this.sheet(); r = clamp(r, 0, sh.rows - 1); c = clamp(c, 0, sh.cols - 1); this.active = { r, c }; if (!extend) { this.anchor = { r, c }; this.selKind = 'cell'; } this.applySelection(); }

  /* ---------- keyboard ---------- */
  onGlobalKey(e) {
    if (this.editing) return;
    if (this.scripts && this.scripts.handleKey && this.scripts.handleKey(e)) return;   // Ctrl+Alt+Shift+N macros
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') && e.target.id !== 'msScroll') return;
    const k = e.key, ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && (k === 'z' || k === 'Z')) { e.preventDefault(); return this.undo(); }
    if (ctrl && (k === 'y' || k === 'Y')) { e.preventDefault(); return this.redo(); }
    // Ctrl+S anywhere — force a save and suppress the browser's Save dialog.
    if (ctrl && !e.shiftKey && (k === 's' || k === 'S')) { e.preventDefault(); this.save(); toast('Workbook saved'); return; }
  }

  // ============================================================
  //  Excel-parity keyboard map (MONOSHEETS_Shortcuts_Complete_Guide).
  //  Ordering matters: Ctrl+Shift+<key> combos are checked BEFORE their
  //  plain Ctrl+<key> siblings (e.g. Ctrl+Shift+X clear-formatting must
  //  win over Ctrl+X cut). Browser-reserved chords (Ctrl+N/O/W, Alt+F4,
  //  Ctrl+F9/F10) are intentionally left to the browser.
  // ============================================================
  onKey(e) {
    if (this.editing) return;
    const k = e.key, ctrl = e.ctrlKey || e.metaKey, shift = e.shiftKey, alt = e.altKey, code = e.code;

    /* ---- Alt ribbon chords: a sequence is pending (Alt+H, O, I …) ---- */
    if (this._chordNode) {
      e.preventDefault();
      if (k === 'Escape') return this.clearChord();
      const K = k.length === 1 ? k.toUpperCase() : k;
      const next = this._chordNode[K];
      if (next == null) { const path = [...this._chordKeys, K].join(', '); this.clearChord(); toast('No command for Alt+' + path); return; }
      this._chordKeys.push(K);
      if (typeof next === 'string') { this.clearChord(); return this.runChord(next); }
      this._chordNode = next; this.showChordHint(); return;
    }

    /* ---- Alt+Down: open the active cell's dropdown / filter menu ---- */
    if (alt && !ctrl && k === 'ArrowDown') { e.preventDefault(); return this.openActiveDropdown(); }

    /* ---- arrows: move · Ctrl jumps to data edge · Shift extends ---- */
    const D = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (k in D) { e.preventDefault(); const [dr, dc] = D[k]; if (ctrl) this.jumpEdge(dr, dc, shift); else this.moveActive(dr, dc, shift); return; }

    /* ---- Page keys: one screen at a time · Alt = sideways · Shift extends ---- */
    if (k === 'PageDown' || k === 'PageUp') { e.preventDefault(); const dir = k === 'PageDown' ? 1 : -1; return alt ? this.movePage(0, dir, shift) : this.movePage(dir, 0, shift); }

    /* ---- selection ---- */
    if (ctrl && shift && (k === ' ' || code === 'Space')) { e.preventDefault(); return this.selectDataRegion(); }
    if (!ctrl && !alt && shift && k === ' ') { e.preventDefault(); return this.selectEntireRow(); }
    if (ctrl && !alt && k === ' ') { e.preventDefault(); return this.selectEntireCol(); }
    if (ctrl && (k === 'a' || k === 'A')) { e.preventDefault(); this.selKind = 'all'; this.anchor = { r: 0, c: 0 }; this.active = { r: 0, c: 0 }; this.applySelection(); return; }

    /* ---- Ctrl+Shift combos that must beat their plain-Ctrl siblings ---- */
    if (ctrl && shift && (k === 'x' || k === 'X')) { e.preventDefault(); return this.clearFormatting(); }      // Excel: remove all formatting
    if (ctrl && shift && (k === 'v' || k === 'V')) { e.preventDefault(); return this.openPasteSpecial(); }     // Excel: Paste Special dialog
    if (ctrl && shift && (k === 'f' || k === 'F')) { e.preventDefault(); return this.openFindBar({ expand: true }); } // find & replace, expanded
    if (ctrl && shift && (k === 'p' || k === 'P')) { e.preventDefault(); return this.printSheet(); }           // print preview
    if (ctrl && shift && (k === 'l' || k === 'L')) { e.preventDefault(); return this.toggleFilter(); }         // toggle AutoFilter
    if (ctrl && shift && (k === 't' || k === 'T')) { e.preventDefault(); return this.createFilter(); }         // create table → filtered range
    if (ctrl && shift && (k === '?' || k === '/')) { e.preventDefault(); return this.openShortcutsHelp(); }

    /* ---- clipboard ---- */
    if (ctrl && alt && (k === 'v' || k === 'V')) { e.preventDefault(); return this.openPasteSpecial(); }       // Alt+Ctrl+V: Paste Special dialog
    if (ctrl && !alt && (k === 'c' || k === 'C')) { e.preventDefault(); return this.copy(); }                  // !alt: Ctrl+Alt+C is Insert comment
    if (ctrl && !alt && (k === 'x' || k === 'X')) { e.preventDefault(); return this.cut(); }
    // Ctrl+V is NOT handled here: the browser's own 'paste' event (bound in
    // bind()) carries what is on the system clipboard, including things copied
    // outside this app. Calling preventDefault() on the key stops that event.
    if (ctrl && !alt && (k === 'v' || k === 'V')) return;

    /* ---- text style ---- */
    if (ctrl && (k === 'b' || k === 'B')) { e.preventDefault(); return this.toggleStyle('b'); }
    if (ctrl && (k === 'i' || k === 'I')) { e.preventDefault(); return this.toggleStyle('i'); }
    if (ctrl && (k === 'u' || k === 'U')) { e.preventDefault(); return this.toggleStyle('u'); }
    if (alt && shift && code === 'Digit5') { e.preventDefault(); return this.toggleStyle('s'); }
    // Sheets: Alt+Shift+→ groups, Alt+Shift+← ungroups (rows, or columns when whole columns are selected)
    if (alt && shift && !ctrl && (k === 'ArrowRight' || k === 'ArrowLeft')) { e.preventDefault(); const { r1, r2 } = this.rect(); const cols = r1 === 0 && r2 >= this.sheet().rows - 1; return this.shiftGroup(cols ? 'col' : 'row', k === 'ArrowRight' ? 1 : -1); }

    /* ---- number formats (Excel Ctrl+Shift+1..6 / ~) + Format cells (Ctrl+1) ---- */
    if (ctrl && shift && code === 'Digit1') { e.preventDefault(); return this.setNumberFormat('number'); }
    if (ctrl && shift && code === 'Digit2') { e.preventDefault(); return this.setNumberFormat('time'); }
    if (ctrl && shift && code === 'Digit3') { e.preventDefault(); return this.setNumberFormat('date'); }
    if (ctrl && shift && code === 'Digit4') { e.preventDefault(); return this.setNumberFormat('currency'); }
    if (ctrl && shift && code === 'Digit5') { e.preventDefault(); return this.setNumberFormat('percent'); }
    if (ctrl && shift && code === 'Digit6') { e.preventDefault(); return this.setNumberFormat('scientific'); }
    if (ctrl && shift && code === 'Backquote') { e.preventDefault(); return this.setNumberFormat('auto'); }    // Ctrl+Shift+~: General
    if (ctrl && shift && code === 'Digit7') { e.preventDefault(); return this.applyBorderPreset('outer', 'thin', '#000000'); } // Ctrl+Shift+&: outline border
    if (ctrl && !shift && !alt && code === 'Digit1') { e.preventDefault(); return this.openNumberFormatDlg(); }               // Ctrl+1: Format cells

    /* ---- hide / unhide rows & columns ---- */
    if (ctrl && shift && code === 'Digit9') { e.preventDefault(); return this.showAllRowsCmd(); }
    if (ctrl && shift && code === 'Digit0') { e.preventDefault(); return this.showAllColsCmd(); }
    if (ctrl && !shift && !alt && code === 'Digit9') { e.preventDefault(); return this.hideSelRows(); }
    if (ctrl && !shift && !alt && code === 'Digit0') { e.preventDefault(); return this.hideSelCols(); }

    /* ---- insert / delete cells dialogs + border removal ---- */
    if (ctrl && shift && (code === 'Minus' || code === 'NumpadSubtract')) { e.preventDefault(); return this.applyBorderPreset('none', 'thin', '#000000'); } // Ctrl+Shift+-: remove borders
    if (ctrl && ((shift && code === 'Equal') || code === 'NumpadAdd')) { e.preventDefault(); return this.insertCellsDialog(); }   // Ctrl+Shift+Plus: Insert dialog
    if (ctrl && (code === 'Minus' || code === 'NumpadSubtract')) { e.preventDefault(); return this.deleteCellsDialog(); }         // Ctrl+Minus: Delete dialog
    if (shift && k === 'Delete') { e.preventDefault(); return this.deleteCellsDialog(); }                                          // Shift+Delete: Delete dialog

    /* ---- quick entry: date/time, copy from above, fill ---- */
    if (ctrl && code === 'Semicolon') { e.preventDefault(); return this.insertToday(shift ? 'time' : 'date'); } // Ctrl+; / Ctrl+Shift+;
    if (ctrl && code === 'Quote') { e.preventDefault(); return this.copyFromAbove(shift); }                     // Ctrl+' formula · Ctrl+" value
    if (ctrl && k === 'Enter') { e.preventDefault(); return this.fillSelectionWithActive(); }                   // fill range with active cell
    if (ctrl && !shift && !alt && (k === 'd' || k === 'D')) { e.preventDefault(); return this.fillDown(); }
    if (ctrl && !shift && !alt && (k === 'r' || k === 'R')) { e.preventDefault(); return this.fillRight(); }
    if (ctrl && alt && (k === 'd' || k === 'D')) { e.preventDefault(); return this.removeDuplicatesSel(); }
    if (alt && !ctrl && (k === '=' || code === 'Equal')) { e.preventDefault(); return this.autosum(); }         // Alt+=: AutoSum

    /* ---- Alt+1..9: quick access — Nth toolbar button ---- */
    if (alt && !ctrl && !shift && /^[1-9]$/.test(k)) { e.preventDefault(); return this.quickAccess(+k); }
    /* ---- Alt+letter: start a ribbon chord (Alt+H,O,I / Alt+D,F,F / …) ---- */
    if (alt && !ctrl && !shift && /^[a-z]$/i.test(k)) { e.preventDefault(); return this.startChord(k.toUpperCase()); }

    /* ---- links / comments / notes ---- */
    if (ctrl && !shift && !alt && (k === 'k' || k === 'K')) { e.preventDefault(); e.stopPropagation(); return this.insertLinkPrompt(); }
    if (ctrl && alt && (k === 'm' || k === 'M' || k === 'c' || k === 'C')) { e.preventDefault(); return this.insertCommentPrompt(); } // Ctrl+Alt+C (Excel) / Ctrl+Alt+M
    if (!ctrl && !alt && shift && k === 'F2') { e.preventDefault(); return this.insertNotePrompt(); }

    /* ---- misc formatting / view toggles ---- */
    if (ctrl && (k === '\\' || code === 'Backslash')) { e.preventDefault(); return this.clearFormatting(); }
    if (ctrl && !shift && (k === '`' || k === '~' || code === 'Backquote')) { e.preventDefault(); return this.toggleShowFormulas(); } // Ctrl+`: show formulas

    /* ---- find / goto ---- */
    if (ctrl && (k === 'f' || k === 'F')) { e.preventDefault(); return this.openFindBar(); }                     // Ctrl+F: find bar
    if (ctrl && (k === 'h' || k === 'H')) { e.preventDefault(); return this.openFindBar({ expand: true }); }    // Ctrl+H: Find & Replace
    if (ctrl && (k === 'g' || k === 'G')) { e.preventDefault(); return this.jumpToCell(); }                     // Ctrl+G: Go To

    /* ---- file ---- */
    if (ctrl && (k === 's' || k === 'S')) { e.preventDefault(); this.save(); toast('Workbook saved'); return; }
    if (ctrl && (k === 'p' || k === 'P')) { e.preventDefault(); return this.printSheet(); }
    if (ctrl && !shift && !alt && (k === 'o' || k === 'O')) { e.preventDefault(); return this.importFilePrompt(); } // Ctrl+O: open/import CSV
    if (ctrl && !shift && !alt && (k === 'n' || k === 'N')) { e.preventDefault(); return this.addSheet(); }         // Ctrl+N: new sheet (browser may reserve)

    /* ---- function keys ---- */
    if (k === 'F1' && ctrl) { e.preventDefault(); return this.toggleToolbarChrome(); }                          // Ctrl+F1: toggle toolbar (ribbon)
    if (k === 'F2' && ctrl) { e.preventDefault(); return this.printSheet(); }                                   // Ctrl+F2: print preview
    if (k === 'F2') { e.preventDefault(); return this.beginEdit(); }
    if (k === 'F3') { e.preventDefault(); return this.openNamedRanges(); }                                      // F3 / Ctrl+F3 / Ctrl+Shift+F3: names
    if (k === 'F5' && !ctrl) { e.preventDefault(); return this.jumpToCell(); }                                  // F5: Go To
    if (k === 'F9') { e.preventDefault(); return this.recalc(); }                                               // F9 / Shift+F9: recalculate
    if (k === 'F10' && shift) { e.preventDefault(); return this.openContextAtActive(); }                        // Shift+F10: context menu
    if (k === 'F11' && shift) { e.preventDefault(); return this.addSheet(); }                                   // Shift+F11: new sheet
    if (k === 'F11' && !ctrl && !alt) { e.preventDefault(); return this.onUseInDashboard && this.onUseInDashboard(); } // F11 / Alt+F1: chart

    /* ---- navigation ---- */
    if (k === 'Home') { e.preventDefault(); return ctrl ? this.moveDocHome(shift) : this.moveHome(shift); }
    if (ctrl && k === 'End') { e.preventDefault(); return this.moveDocEnd(shift); }                             // Ctrl+End: last used cell
    if (ctrl && k === 'Backspace') { e.preventDefault(); return this.scrollToActive(); }                        // Ctrl+Backspace: scroll to active

    /* ---- entry ---- */
    if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); return this.clearSelection(); }
    if (k === 'Enter') { e.preventDefault(); return this.moveActive(shift ? -1 : 1, 0, false); }                // Shift+Enter moves up
    if (k === 'Tab') { e.preventDefault(); return this.moveActive(0, shift ? -1 : 1, false); }
    if (k.length === 1 && !ctrl && !alt) { e.preventDefault(); this.beginEdit(k); }
  }
  moveActive(dr, dc, extend) {
    const sh = this.sheet(); let r = this.active.r + dr, c = this.active.c + dc; let grew = false;
    if (r >= sh.rows) { sh.addRows(1); grew = true; } if (c >= sh.cols) { sh.addCols(1); grew = true; }
    r = clamp(r, 0, sh.rows - 1); c = clamp(c, 0, sh.cols - 1);
    this.active = { r, c }; if (!extend) { this.anchor = { r, c }; } this.selKind = 'cell';
    if (grew) this.render(); else this.applySelection();
  }
  jumpEdge(dr, dc, extend) { const t = this.dataEdge(this.sid(), this.active.r, this.active.c, dr, dc); this.active = t; if (!extend) this.anchor = { ...t }; this.selKind = 'cell'; this.applySelection(); }
  dataEdge(sid, r, c, dr, dc) {
    const sh = this.sheet(); const maxR = sh.rows - 1, maxC = sh.cols - 1;
    const inb = (rr, cc) => rr >= 0 && rr <= maxR && cc >= 0 && cc <= maxC;
    const has = (rr, cc) => this.engine.getRaw(sid, rr, cc) !== '';
    let nr = r, nc = c;
    if (!inb(r + dr, c + dc)) return { r, c };
    if (has(r, c) && has(r + dr, c + dc)) { while (inb(nr + dr, nc + dc) && has(nr + dr, nc + dc)) { nr += dr; nc += dc; } }
    else { nr += dr; nc += dc; while (inb(nr + dr, nc + dc) && !has(nr, nc)) { nr += dr; nc += dc; } }
    return { r: nr, c: nc };
  }

  /* ---------- editing ---------- */
  commitIfEditing() { if (this.editing) this.commitEdit(); }
  beginEdit(initial) {
    if (this.guardEdit()) return;
    const ma = this.mergeAnchor(this.active.r, this.active.c); if (ma) this.active = ma;
    if (this.guardProtected(this.active.r, this.active.c)) return;
    const sid = this.sid(); this.editOrigin = { sid, r: this.active.r, c: this.active.c }; this.editing = true; this.crossSheet = false; this.point = null;
    const td = this.cellAt(this.active.r, this.active.c); if (!td) return;
    const cRect = this.scrollEl.getBoundingClientRect(), tRect = td.getBoundingClientRect();
    const zoom = (this.sheet().zoom || 100) / 100;
    Object.assign(this.editor.style, { display: 'block', left: ((tRect.left - cRect.left) / zoom + this.scrollEl.scrollLeft) + 'px', top: ((tRect.top - cRect.top) / zoom + this.scrollEl.scrollTop) + 'px', width: (tRect.width / zoom) + 'px', height: (tRect.height / zoom) + 'px' });
    const cur = initial != null ? initial : this.engine.getRaw(sid, this.active.r, this.active.c);
    this.editor.value = cur; this.fx.value = cur; this.editor.focus();
    // Multiline content (Alt+Enter newlines) — grow the textarea to fit.
    if (String(cur).includes('\n')) { this.editor.style.height = 'auto'; this.editor.style.height = Math.min(this.editor.scrollHeight + 4, 300) + 'px'; }
    if (initial == null) this.editor.select(); else this.editor.setSelectionRange(cur.length, cur.length);
  }
  syncFromInput(inp) { if (inp === this.editor) this.fx.value = this.editor.value; else if (this.editor.style.display !== 'none') this.editor.value = this.fx.value; }
  onEditorKey(e, inp) {
    if (this.ac.onKeyDown(e)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    // Alt+Enter — newline inside the cell (Excel). Only in the floating cell
    // editor (a textarea); the fx bar stays single-line.
    if (e.key === 'Enter' && e.altKey && !ctrl && inp === this.editor) {
      e.preventDefault();
      const s = inp.selectionStart ?? inp.value.length;
      inp.value = inp.value.slice(0, s) + '\n' + inp.value.slice(inp.selectionEnd ?? s);
      inp.setSelectionRange(s + 1, s + 1);
      inp.style.height = 'auto'; inp.style.height = Math.min(inp.scrollHeight + 4, 300) + 'px'; // grow with content
      this.syncFromInput(inp);
      return;
    }
    if (e.key === 'Enter' && ctrl) { e.preventDefault(); this.commitFillSelection(); this.focusGrid(); }        // Ctrl+Enter: fill whole selection
    else if (e.key === 'Enter') { e.preventDefault(); this.commitEdit(); this.moveActive(e.shiftKey ? -1 : 1, 0, false); this.focusGrid(); } // Shift+Enter moves up
    else if (e.key === 'Tab') { e.preventDefault(); this.commitEdit(); this.moveActive(0, e.shiftKey ? -1 : 1, false); this.focusGrid(); }
    else if (e.key === 'Escape') { e.preventDefault(); this.cancelEdit(); }
    else if (e.key === 'F4' && inp.value.startsWith('=')) { e.preventDefault(); this.cycleAbsRef(inp); }
    else if (ctrl && e.code === 'Semicolon') { e.preventDefault(); this.insertToday(e.shiftKey ? 'time' : 'date'); } // Ctrl+; / Ctrl+Shift+; at the caret
    if (inp === this.editor) e.stopPropagation();
  }
  commitEdit() {
    if (!this.editing) return;
    const o = this.editOrigin, val = this.fx.value;
    if (o.sid === this.sid() && this.sheet().isProtected(o.r, o.c) && val !== this.engine.getRaw(o.sid, o.r, o.c)) { this.editing = false; this.crossSheet = false; this.editor.style.display = 'none'; this.point = null; this.ac.hide(); this.fx.value = this.engine.getRaw(o.sid, o.r, o.c); this.focusGrid(); toast('This range is protected — Data ▸ Unprotect range to edit it'); return; }
    if (o.sid === this.sid() && !this.validateValue(o.sid, o.r, o.c, val)) { const dv = this.validationAt(o.sid, o.r, o.c); this.editing = false; this.crossSheet = false; this.editor.style.display = 'none'; this.point = null; this.ac.hide(); this.fx.value = this.engine.getRaw(o.sid, o.r, o.c); this.focusGrid(); toast('Invalid entry' + (dv && dv.values ? ' — choose: ' + dv.values.join(', ') : '')); return; }
    this.editing = false; this.crossSheet = false; this.editor.style.display = 'none'; this.point = null; this.ac.hide();
    this.pushUndo();
    const oldValue = this.scripts ? this.engine.getDisplay(o.sid, o.r, o.c) : undefined;
    const { changed } = this.engine.setRaw(o.sid, o.r, o.c, val);
    if (o.sid !== this.sid()) { this.wb.setActive(o.sid); this.save(); this.render(); }
    else { if (this.engine.spills.size || this.sheet().conditionalFormats.length) this.render(); else { for (const ch of changed) if (ch.sid === this.sid()) this.paintCell(ch.r, ch.c); this.save(); this.focusGrid(); } }
    if (this.scripts) {
      this.scripts.fireEdit({ sid: o.sid, r1: o.r, c1: o.c, r2: o.r, c2: o.c, oldValue });
      this.scripts.record && this.scripts.recording && this.scripts.record({ code: (val && String(val)[0] === '=' ? 'spreadsheet.getCurrentCell().setFormula(' : 'spreadsheet.getCurrentCell().setValue(') + JSON.stringify(val) + ');' });
    }
  }
  cancelEdit() { this.editing = false; this.crossSheet = false; this.editor.style.display = 'none'; this.point = null; this.ac.hide(); this.fx.value = this.engine.getRaw(this.sid(), this.active.r, this.active.c); this.focusGrid(); }

  /* ---------- in-formula range picking ---------- */
  canInsertRef() { const inp = this._activeInput(); const v = inp.value; if (!v.startsWith('=')) return false; const left = v.slice(0, inp.selectionStart).replace(/\s+$/, ''); return left === '=' || /[=+\-*/^&(,<>%:]$/.test(left); }
  sheetPrefixFor(sid) { const sh = this.wb.sheets.find((s) => s.id === sid); if (!sh) return ''; const nm = sh.name; return (/^[A-Za-z_][A-Za-z0-9_]*$/.test(nm) ? nm : "'" + nm.replace(/'/g, "''") + "'") + '!'; }
  refText(sid, r1, c1, r2, c2) {
    // Foreign-workbook pick -> auto-wrap in IMPORTRANGE (latent until multi-workbook UI).
    if (this.pickForeign) { const a = addrToA1(r1, c1); const core = (r1 === r2 && c1 === c2) ? a : a + ':' + addrToA1(r2, c2); return `IMPORTRANGE("${this.pickForeign.key}","${this.pickForeign.sheet}!${core}")`; }
    const pre = sid === this.editOrigin.sid ? '' : this.sheetPrefixFor(sid);
    const a = addrToA1(r1, c1); return pre + ((r1 === r2 && c1 === c2) ? a : a + ':' + addrToA1(r2, c2));
  }
  startPick(r, c) { this.picking = { anchor: { r, c }, sid: this.sid(), input: this._activeInput() }; this.dragging = true; this.dragKind = 'pick'; this.writePick(r, c, r, c); }
  startPickAxis(kind, idx) {
    const sh = this.sheet(); this.picking = { sid: this.sid(), input: this._activeInput(), axis: kind };
    this.dragging = true; this.dragKind = 'pick';
    if (kind === 'col') this.writePickRange(this.sheetPrefixFor(this.sid() === this.editOrigin.sid ? null : this.sid()) + colToLetters(idx) + ':' + colToLetters(idx), idx, idx, 'col');
    else this.writePickRange((this.sid() === this.editOrigin.sid ? '' : this.sheetPrefixFor(this.sid())) + (idx + 1) + ':' + (idx + 1));
    this.picking.anchorIdx = idx;
  }
  extendPick(r, c) { if (!this.picking) return; if (this.picking.axis) { const i = this.picking.axis === 'col' ? c : r; const a = Math.min(this.picking.anchorIdx, i), b = Math.max(this.picking.anchorIdx, i); const pre = this.sid() === this.editOrigin.sid ? '' : this.sheetPrefixFor(this.sid()); this.writePickRange(this.picking.axis === 'col' ? pre + colToLetters(a) + ':' + colToLetters(b) : pre + (a + 1) + ':' + (b + 1)); return; } const a = this.picking.anchor; this.writePick(a.r, a.c, r, c); }
  writePick(r1, c1, r2, c2) { this.writePickRange(this.refText(this.picking.sid, Math.min(r1, r2), Math.min(c1, c2), Math.max(r1, r2), Math.max(c1, c2))); }
  writePickRange(text) {
    const inp = this.picking.input; const v = inp.value; let s, e;
    if (this.point && this.point.input === inp && this.point.end <= v.length) { s = this.point.start; e = this.point.end; } else { s = e = inp.selectionStart; }
    inp.value = v.slice(0, s) + text + v.slice(e); const ne = s + text.length; inp.setSelectionRange(ne, ne); this.point = { start: s, end: ne, input: inp };
    inp.focus(); this.syncFromInput(inp);
  }

  /* ---------- clipboard ---------- */
  copy() {
    const { r1, c1, r2, c2 } = this.rect(); const sid = this.sid(); const sh = this.sheet(); const rows = []; const vals = []; const styles = [];
    for (let r = r1; r <= r2; r++) {
      const row = []; const vrow = []; const srow = [];
      for (let c = c1; c <= c2; c++) { row.push(this.engine.getRaw(sid, r, c)); vrow.push(this.engine.getValue(sid, r, c)); srow.push(sh.getCellObj(r, c)); }
      rows.push(row); vals.push(vrow); styles.push(srow);
    }
    this.clip = { rows, vals, styles, r1, c1 };
    try { const tsv = []; for (let r = r1; r <= r2; r++) { const row = []; for (let c = c1; c <= c2; c++) row.push(this.engine.getDisplay(sid, r, c)); tsv.push(row.join('\t')); } this.clip.text = tsv.join('\n'); navigator.clipboard?.writeText(this.clip.text); } catch {}
  }
  cut() { this.copy(); this.clearSelection(); }
  /** Ctrl+V on the grid (not while typing in a cell - that paste is the input's own). */
  onPasteEvent(e) {
    if (this.editing) return;
    const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    e.preventDefault();
    this.pasteFromClipboard(text);
  }
  /** Edit > Paste and the right-click Paste: ask the browser for the clipboard,
      and fall back to this app's own copy where it will not say. */
  pasteAuto() {
    const read = typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.readText;
    if (!read) return this.paste();
    navigator.clipboard.readText().then((t) => this.pasteFromClipboard(t), () => this.paste());
  }
  /** Paste the system clipboard's text. When it is exactly what this app's
      last copy put there, the richer in-app copy is used instead (formulas
      that shift, styles); anything else was copied somewhere else and wins. */
  pasteFromClipboard(text) {
    const norm = (t) => String(t || '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const t = norm(text);
    if (this.clip && (!t || t === norm(this.clip.text))) return this.paste();
    if (!t) return;
    if (this.guardEdit && this.guardEdit()) return;
    const grid = MonoGrid.parseClipboardText(text);
    const sid = this.sid(); const { r1, c1, r2, c2 } = this.rect();
    const sh = this.sheet(); const list = [];
    // One copied value pasted over a range fills the range, as in Sheets.
    const fill = grid.length === 1 && grid[0].length === 1 && (r2 > r1 || c2 > c1) && (r2 - r1 + 1) * (c2 - c1 + 1) <= 100000;
    const rows = fill ? r2 - r1 + 1 : grid.length;
    for (let i = 0; i < rows; i++) {
      const src = fill ? grid[0] : grid[i]; const cols = fill ? c2 - c1 + 1 : src.length;
      for (let j = 0; j < cols; j++) { const r = r1 + i, c = c1 + j; if (r < sh.rows && c < sh.cols && !sh.isProtected(r, c)) list.push({ r, c, raw: fill ? src[0] : src[j] }); }
    }
    if (!list.length) return;
    this.pushUndo();
    this.engine.setCellsBatch(sid, list);
    const wide = Math.max(...grid.map((row) => row.length));
    this.anchor = { r: r1, c: c1 }; this.active = fill ? { r: r2, c: c2 } : { r: Math.min(sh.rows - 1, r1 + grid.length - 1), c: Math.min(sh.cols - 1, c1 + wide - 1) }; this.selKind = 'cell';
    this.save(); this.render();
    if (this.scripts) this.scripts.fireEdit({ sid, r1, c1, r2: this.active.r, c2: this.active.c });
  }
  /** Clipboard text -> rows of cells. Tabs split cells and line breaks split
      rows; a cell in double quotes may hold tabs, line breaks and "" for a
      quote, which is how Excel and Sheets copy a multi-line cell. */
  static parseClipboardText(text) {
    const s = String(text || '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
    const rows = [[]]; let cell = '', i = 0, start = true;
    const end = () => { rows[rows.length - 1].push(cell); cell = ''; start = true; };
    while (i < s.length) {
      const ch = s[i];
      if (start && ch === '"') {
        const close = (() => { for (let j = i + 1; j < s.length; j++) { if (s[j] !== '"') continue; if (s[j + 1] === '"') { j++; continue; } return j; } return -1; })();
        const after = close < 0 ? '' : s[close + 1];
        if (close > 0 && (after === undefined || after === '\t' || after === '\n')) { cell = s.slice(i + 1, close).replace(/""/g, '"'); i = close + 1; start = false; continue; }
      }
      if (ch === '\t') { end(); i++; continue; }
      if (ch === '\n') { end(); rows.push([]); i++; continue; }
      cell += ch; start = false; i++;
    }
    end();
    return rows;
  }
  paste() {
    if (!this.clip) return;
    this.pushUndo();
    const sid = this.sid(); const { rows, r1: sr, c1: sc } = this.clip; const tr = this.active.r, tc = this.active.c; const dRow = tr - sr, dCol = tc - sc;
    const list = [];
    for (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) { let raw = rows[i][j]; if (raw && raw[0] === '=') raw = this.engine.translateFormula(raw, dRow, dCol); list.push({ r: tr + i, c: tc + j, raw }); }
    this.engine.setCellsBatch(sid, list);
    this.anchor = { r: tr, c: tc }; this.active = { r: tr + rows.length - 1, c: tc + (rows[0] ? rows[0].length : 1) - 1 }; this.selKind = 'cell';
    this.save(); this.render();
    if (this.scripts && list.length) this.scripts.fireEdit({ sid, r1: tr, c1: tc, r2: this.active.r, c2: this.active.c });
  }
  // Edit → Paste special → Values only [Ctrl+Shift+V] — computed values,
  // no formulas, no formatting.
  pasteValuesOnly() {
    if (!this.clip) return;
    this.pushUndo(); const sid = this.sid(); const { vals, r1: sr, c1: sc } = this.clip; const tr = this.active.r, tc = this.active.c;
    const list = [];
    for (let i = 0; i < vals.length; i++) for (let j = 0; j < vals[i].length; j++) { const v = vals[i][j]; list.push({ r: tr + i, c: tc + j, raw: (v == null || v === '') ? '' : String(v) }); }
    this.engine.setCellsBatch(sid, list);
    this.anchor = { r: tr, c: tc }; this.active = { r: tr + vals.length - 1, c: tc + (vals[0] ? vals[0].length : 1) - 1 }; this.selKind = 'cell';
    this.save(); this.render();
  }
  // Edit → Paste special → Format only [Ctrl+Alt+V] — style + number format,
  // untouched values.
  pasteFormatOnly() {
    if (!this.clip || !this.clip.styles) return;
    this.pushUndo(); const sh = this.sheet(); const { styles, r1: sr, c1: sc } = this.clip; const tr = this.active.r, tc = this.active.c;
    for (let i = 0; i < styles.length; i++) for (let j = 0; j < styles[i].length; j++) { const cell = styles[i][j] || {}; sh.setStyle(tr + i, tc + j, null); if (cell.st) sh.setStyle(tr + i, tc + j, cell.st); sh.setFormat(tr + i, tc + j, cell.nf || null); }
    this.save(); this.render();
  }
  // Edit → Paste special → Formulas only — pastes exactly what was copied
  // with no relative-reference translation (distinct from a normal paste).
  pasteFormulasOnly() {
    if (!this.clip) return;
    this.pushUndo(); const sid = this.sid(); const { rows } = this.clip; const tr = this.active.r, tc = this.active.c;
    const list = [];
    for (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) list.push({ r: tr + i, c: tc + j, raw: rows[i][j] });
    this.engine.setCellsBatch(sid, list);
    this.save(); this.render();
  }
  // Edit → Paste special → Transposed — swaps rows/columns on paste. Plain
  // values transpose correctly; formulas are relative-translated the same
  // way a normal paste would be (a true transpose would need to swap each
  // reference's row/column deltas individually, which the engine doesn't
  // model yet — a known, disclosed simplification rather than a silent gap).
  pasteTransposed() {
    if (!this.clip) return;
    this.pushUndo(); const sid = this.sid(); const { rows, r1: sr, c1: sc } = this.clip; const tr = this.active.r, tc = this.active.c; const dRow = tr - sr, dCol = tc - sc;
    const list = [];
    for (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) { let raw = rows[i][j]; if (raw && raw[0] === '=') raw = this.engine.translateFormula(raw, dRow, dCol); list.push({ r: tr + j, c: tc + i, raw }); }
    this.engine.setCellsBatch(sid, list);
    this.save(); this.render();
  }
  // Edit → Paste special → Values & formatting — values (no formulas) + style
  pasteValuesAndFormat() {
    if (!this.clip) return;
    this.pushUndo(); const sid = this.sid(); const sh = this.sheet();
    const { vals, styles, r1: sr, c1: sc } = this.clip; const tr = this.active.r, tc = this.active.c;
    for (let i = 0; i < vals.length; i++) for (let j = 0; j < (vals[i] ? vals[i].length : 0); j++) {
      const r = tr + i, c = tc + j; this.engine.setRaw(sid, r, c, String(vals[i][j] ?? ''));
      const cell = styles[i]?.[j] || {};
      sh.setStyle(r, c, null); if (cell.st) sh.setStyle(r, c, cell.st); sh.setFormat(r, c, cell.nf || null);
    }
    this.engine.recalcAll(); this.save(); this.render();
  }
  // Edit → Paste special → All except borders — paste everything, strip bd
  pasteAllExceptBorders() {
    if (!this.clip) return;
    this.pushUndo(); const sid = this.sid(); const sh = this.sheet();
    const { rows, styles, r1: sr, c1: sc } = this.clip; const tr = this.active.r, tc = this.active.c; const dRow = tr - sr, dCol = tc - sc;
    for (let i = 0; i < rows.length; i++) for (let j = 0; j < (rows[i] ? rows[i].length : 0); j++) {
      let raw = rows[i][j]; if (raw && raw[0] === '=') raw = this.engine.translateFormula(raw, dRow, dCol);
      this.engine.setRaw(sid, tr + i, tc + j, raw ?? '');
      const cell = styles[i]?.[j] || {};
      sh.setStyle(tr + i, tc + j, null);
      if (cell.st) { const stCopy = { ...cell.st }; delete stCopy.bd; sh.setStyle(tr + i, tc + j, stCopy); }
      sh.setFormat(tr + i, tc + j, cell.nf || null);
    }
    this.engine.recalcAll(); this.save(); this.render();
  }
  // Insert → Insert cells — shift existing cells down (insert blank row-segment)
  insertCellsShiftDown() {
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet(); const height = r2 - r1 + 1;
    this.pushUndo();
    for (let c = c1; c <= c2; c++) for (let r = sh.rows - 1; r >= r1; r--) sh.setCellObj(r + height <= sh.rows - 1 ? r + height : r, c, r >= r1 + height ? sh.getCellObj(r - height, c) : null);
    // shift down: move rows r1..end down by height within columns c1..c2
    for (let c = c1; c <= c2; c++) {
      for (let r = sh.rows - 1; r >= r1 + height; r--) sh.setCellObj(r, c, sh.getCellObj(r - height, c));
      for (let r = r1; r <= r2; r++) sh.setCellObj(r, c, null);
    }
    this.engine.recalcAll(); this.save(); this.render();
  }
  // Insert → Insert cells — shift existing cells right (insert blank col-segment)
  insertCellsShiftRight() {
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet(); const width = c2 - c1 + 1;
    this.pushUndo();
    for (let r = r1; r <= r2; r++) {
      for (let c = sh.cols - 1; c >= c1 + width; c--) sh.setCellObj(r, c, sh.getCellObj(r, c - width));
      for (let c = c1; c <= c2; c++) sh.setCellObj(r, c, null);
    }
    this.engine.recalcAll(); this.save(); this.render();
  }
  // Write one filled cell: translated formula (or literal / series value) from
  // source (sr,sc) into (r,c), carrying style/format. Single setCellObj write —
  // no clobber, since translated raw + style are merged into one object before
  // recalcAll re-parses it.
  _writeFilledCell(sid, sh, sr, sc, r, c, seriesVal) {
    let raw = this.engine.getRaw(sid, sr, sc);
    if (raw && raw[0] === '=') raw = this.engine.translateFormula(raw, r - sr, c - sc);
    else if (seriesVal != null) raw = String(seriesVal);
    const src = sh.getCellObj(sr, sc);
    const obj = src ? { ...src } : {};
    delete obj.v;
    if (raw === '' || raw == null) delete obj.raw; else obj.raw = String(raw);
    sh.setCellObj(r, c, obj);
  }
  // Arithmetic-series step across a line of source raws, or null if not a clean
  // numeric progression (formulas / non-numbers / <2 points → copy instead).
  _seriesInfo(raws) {
    const nums = []; for (const rw of raws) { if (rw !== '' && rw != null && rw[0] !== '=' && isNumericRaw(rw)) nums.push(Number(String(rw).replace(/[,%\s₹$€£]/g, ''))); else return null; }
    if (nums.length < 2) return null;
    const step = (nums[nums.length - 1] - nums[0]) / (nums.length - 1);
    for (let i = 1; i < nums.length; i++) if (Math.abs((nums[i] - nums[i - 1]) - step) > 1e-9) return null;
    return { first: nums[0], step };
  }
  // Edit → Fill down [Ctrl+D] — copy top row of selection down to all rows
  fillDown() {
    const { r1, c1, r2, c2 } = this.rect(); if (r1 === r2) return;
    const sid = this.sid(); const sh = this.sheet();
    this.pushUndo();
    for (let c = c1; c <= c2; c++) for (let r = r1 + 1; r <= r2; r++) this._writeFilledCell(sid, sh, r1, c, r, c);
    this.engine.recalcAll(); this.save(); this.render();
  }
  // Edit → Fill right [Ctrl+R] — copy left col of selection right to all cols
  fillRight() {
    const { r1, c1, r2, c2 } = this.rect(); if (c1 === c2) return;
    const sid = this.sid(); const sh = this.sheet();
    this.pushUndo();
    for (let r = r1; r <= r2; r++) for (let c = c1 + 1; c <= c2; c++) this._writeFilledCell(sid, sh, r, c1, r, c);
    this.engine.recalcAll(); this.save(); this.render();
  }

  /* ---------- fill handle (Google-Sheets corner drag) ---------- */
  // Reposition (or create) the little square handle at the selection's
  // bottom-right corner. Lives inside #msScroll as a sibling of the table so
  // it shares the scroll/zoom coordinate space (same math as beginEdit).
  // getBoundingClientRect() below forces a synchronous layout, and this runs
  // at the end of applySelection() - microseconds after _tbodyHTML replaced
  // the entire tbody, so the browser must lay the whole new table out before
  // it can answer. Measured on a real scroll of the production workbook:
  // 13.3 ms per call, 266 ms of a 20-repaint scroll - essentially ALL of
  // applySelection's 13.1 ms/call, more than building the HTML.
  // The handle is a 4px square at the selection corner; one frame late is
  // invisible. Deferring to rAF lets the browser lay out once in its own
  // phase, where the rects are free. Coalesced, so a fast scroll schedules
  // one placement, not one per frame.
  positionFillHandle() {
    if (this._fhPending) return;
    if (typeof requestAnimationFrame !== 'function') return this._placeFillHandle();
    this._fhPending = requestAnimationFrame(() => { this._fhPending = 0; this._placeFillHandle(); });
  }
  _placeFillHandle() {
    if (!this.scrollEl || !this.tableEl) return;
    let h = this.scrollEl.querySelector('#msFillHandle');
    if (this.dragKind === 'fill') { if (h) h.style.display = 'none'; return; }
    const { r2, c2 } = this.rect();
    const td = this.cellAt(r2, c2);
    if (!td) { if (h) h.style.display = 'none'; return; }
    if (!h) { h = document.createElement('div'); h.id = 'msFillHandle'; h.className = 'ms-fill-handle'; h.addEventListener('mousedown', (e) => this.startFill(e)); this.scrollEl.appendChild(h); }
    const cRect = this.scrollEl.getBoundingClientRect(), tRect = td.getBoundingClientRect();
    const zoom = (this.sheet().zoom || 100) / 100;
    const left = (tRect.right - cRect.left) / zoom + this.scrollEl.scrollLeft;
    const top = (tRect.bottom - cRect.top) / zoom + this.scrollEl.scrollTop;
    Object.assign(h.style, { display: 'block', left: (left - 4) + 'px', top: (top - 4) + 'px' });
  }
  startFill(e) {
    e.preventDefault(); e.stopPropagation();
    this.commitIfEditing();
    this._fillSrc = this.rect(); this._fillTarget = { ...this._fillSrc };
    this.dragging = true; this.dragKind = 'fill';
  }
  // Extend the fill target to the cell under the pointer, constrained to the
  // single dominant axis (like Sheets — you fill down OR right, not both).
  updateFillTarget(r, c) {
    const s = this._fillSrc; if (!s) return;
    const downBy = r > s.r2 ? r - s.r2 : (r < s.r1 ? r - s.r1 : 0);
    const rightBy = c > s.c2 ? c - s.c2 : (c < s.c1 ? c - s.c1 : 0);
    let t;
    if (Math.abs(downBy) >= Math.abs(rightBy)) t = { r1: Math.min(s.r1, r), r2: Math.max(s.r2, r), c1: s.c1, c2: s.c2 };
    else t = { r1: s.r1, r2: s.r2, c1: Math.min(s.c1, c), c2: Math.max(s.c2, c) };
    this._fillTarget = t;
    this.paintFillPreview();
  }
  paintFillPreview() {
    this.tableEl.querySelectorAll('.ms-fill-prev').forEach((el) => el.classList.remove('ms-fill-prev'));
    const s = this._fillSrc, t = this._fillTarget; if (!s || !t) return;
    for (let r = t.r1; r <= t.r2; r++) for (let c = t.c1; c <= t.c2; c++) {
      if (r >= s.r1 && r <= s.r2 && c >= s.c1 && c <= s.c2) continue;
      this.cellAt(r, c)?.classList.add('ms-fill-prev');
    }
  }
  clearFillPreview() { this.tableEl?.querySelectorAll('.ms-fill-prev').forEach((el) => el.classList.remove('ms-fill-prev')); }
  commitFill() {
    if (this.access && !this.access.canEdit) { this.dragging = false; this.dragKind = null; return; }
    const s = this._fillSrc, t = this._fillTarget;
    this._fillSrc = null; this._fillTarget = null; this.clearFillPreview();
    if (!s || !t) return;
    if (t.r1 === s.r1 && t.r2 === s.r2 && t.c1 === s.c1 && t.c2 === s.c2) return;
    const sid = this.sid(), sh = this.sheet();
    const srcH = s.r2 - s.r1 + 1, srcW = s.c2 - s.c1 + 1;
    const vertical = (t.c1 === s.c1 && t.c2 === s.c2);
    this.pushUndo();
    // Precompute per-line arithmetic series (only when the source spans the fill
    // axis and holds a clean numeric progression).
    const series = new Map();
    if (vertical) { for (let c = s.c1; c <= s.c2; c++) { const raws = []; for (let r = s.r1; r <= s.r2; r++) raws.push(this.engine.getRaw(sid, r, c)); series.set(c, this._seriesInfo(raws)); } }
    else { for (let r = s.r1; r <= s.r2; r++) { const raws = []; for (let c = s.c1; c <= s.c2; c++) raws.push(this.engine.getRaw(sid, r, c)); series.set(r, this._seriesInfo(raws)); } }
    for (let r = t.r1; r <= t.r2; r++) for (let c = t.c1; c <= t.c2; c++) {
      if (r >= s.r1 && r <= s.r2 && c >= s.c1 && c <= s.c2) continue; // leave source intact
      const sr = s.r1 + (((r - s.r1) % srcH) + srcH) % srcH;
      const sc = s.c1 + (((c - s.c1) % srcW) + srcW) % srcW;
      let seriesVal = null;
      const info = series.get(vertical ? c : r);
      if (info) seriesVal = info.first + (vertical ? (r - s.r1) : (c - s.c1)) * info.step;
      this._writeFilledCell(sid, sh, sr, sc, r, c, seriesVal);
    }
    this.anchor = { r: t.r1, c: t.c1 }; this.active = { r: t.r2, c: t.c2 }; this.selKind = 'cell';
    this.engine.recalcAll(); this.save(); this.render();
  }
  // Open categorized function browser modal
  openFunctionBrowser() {
    const cats = {
      Math: ['ABS','CEILING','EVEN','EXP','FLOOR','GCD','INT','LCM','LN','LOG','MOD','MROUND','ODD','PI','POWER','PRODUCT','QUOTIENT','RAND','RANDBETWEEN','ROUND','ROUNDDOWN','ROUNDUP','SIGN','SQRT','SUM','SUMIF','SUMIFS','SUMPRODUCT','TRUNC'],
      Statistical: ['AVERAGE','AVERAGEIF','COUNT','COUNTA','COUNTBLANK','COUNTIF','COUNTIFS','LARGE','MAX','MEDIAN','MIN','MODE','SMALL'],
      Logical: ['AND','FALSE','IF','IFERROR','IFNA','IFS','NOT','OR','SWITCH','TRUE','XOR'],
      Text: ['CHAR','CODE','CONCAT','CONCATENATE','EXACT','FIND','LEFT','LEN','LOWER','MID','PROPER','REPLACE','REPT','RIGHT','SEARCH','SUBSTITUTE','TEXT','TEXTJOIN','TRIM','UPPER','VALUE','HYPERLINK'],
      'Lookup & Reference': ['CHOOSE','COLUMN','COLUMNS','HLOOKUP','INDEX','INDIRECT','MATCH','ROW','ROWS','VLOOKUP'],
      'Date & Time': ['DATE','DAY','DAYS','EDATE','EOMONTH','HOUR','MINUTE','MONTH','NOW','SECOND','TODAY','WEEKDAY','YEAR'],
      Info: ['ISBLANK','ISERROR','ISNA','ISNUMBER','ISTEXT'],
    };
    const allFns = [...new Set(Object.values(cats).flat())].sort();
    const catList = ['All', ...Object.keys(cats)];
    const renderFns = (fns) => fns.map((fn) => `<button class="ms-fn-item" data-fn="${fn}">${fn}</button>`).join('');
    const m = this.modal(`<h3 style="margin-bottom:4px">Insert function</h3>
      <div class="ms-fn-browser">
        <div class="ms-fn-cats">${catList.map((c, i) => `<button class="ms-fn-cat${i === 0 ? ' active' : ''}" data-cat="${c}">${c}</button>`).join('')}</div>
        <div class="ms-fn-list" id="msFnList">${renderFns(allFns)}</div>
      </div>
      <div class="modal-actions"><button class="btn btn-ghost" id="fnClose">Cancel</button></div>`);
    m.querySelector('#fnClose').onclick = () => m.remove();
    const listEl = m.querySelector('#msFnList');
    const wireList = () => listEl.querySelectorAll('.ms-fn-item').forEach((btn) => btn.addEventListener('click', () => {
      m.remove(); this.beginEdit('=' + btn.dataset.fn + '(');
    }));
    wireList();
    m.querySelectorAll('.ms-fn-cat').forEach((btn) => {
      btn.addEventListener('click', () => {
        m.querySelectorAll('.ms-fn-cat').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const fns = btn.dataset.cat === 'All' ? allFns : (cats[btn.dataset.cat] || []).slice().sort();
        listEl.innerHTML = renderFns(fns); wireList();
      });
    });
  }
  // Format → Number → Custom number format dialog
  openNumberFormatDlg() {
    const { r, c } = this.active; const curFmt = this.sheet().getFormat(r, c) || '';
    const presets = [
      { label: 'Automatic', fmt: null },
      { label: 'Number (1,234.00)', fmt: 'number' },
      { label: 'Percent (12.34%)', fmt: 'percent' },
      { label: 'Currency ($1,234)', fmt: 'currency' },
      { label: 'Date (DD/MM/YYYY)', fmt: 'date' },
      { label: 'Time (HH:MM:SS)', fmt: 'time' },
      { label: 'Scientific (1.23E+2)', fmt: 'scientific' },
    ];
    const presetHTML = presets.map((p) => `<button class="ms-nf-opt${curFmt === (p.fmt || '') ? ' active' : ''}" data-fmt="${p.fmt || ''}">${p.label}</button>`).join('');
    const m = this.modal(`<h3>Number format</h3>
      <div class="ms-nf-options">${presetHTML}</div>
      <hr style="border:none;border-top:1px solid var(--line);margin:8px 0">
      <div style="font-size:12px;color:var(--ink-soft);margin-bottom:6px">Custom format code:</div>
      <div class="ms-nf-custom-row"><input id="nfCustom" placeholder='e.g. DD/MM/YYYY or #,##0.00 or "£"#,##0' value="${curFmt}"></div>
      <div class="ms-nf-preview" id="nfPreview">Preview: —</div>
      <div class="modal-actions"><button class="btn btn-ghost" id="nfClose">Cancel</button><button class="btn btn-primary" id="nfApply">Apply</button></div>`);
    const inp = m.querySelector('#nfCustom'); const prev = m.querySelector('#nfPreview');
    const sampleVal = this.engine.getValue(this.sid(), r, c);
    const updatePreview = () => {
      try { const v = inp.value.trim(); const display = v ? this.engine.formatValue?.(sampleVal, v) ?? sampleVal : sampleVal; prev.textContent = 'Preview: ' + (display ?? '—'); } catch { prev.textContent = 'Preview: —'; }
    };
    inp.addEventListener('input', updatePreview); updatePreview();
    m.querySelectorAll('.ms-nf-opt').forEach((btn) => btn.addEventListener('click', () => {
      m.querySelectorAll('.ms-nf-opt').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      inp.value = btn.dataset.fmt; updatePreview();
    }));
    m.querySelector('#nfClose').onclick = () => m.remove();
    m.querySelector('#nfApply').onclick = () => { const v = inp.value.trim(); this.setNumberFormat(v || 'auto'); m.remove(); };
  }
  /* ---------- Border studio popover (design: "Border Menu 1D" / opt4) ---------- */
  // Border config presets — edges use logical keys incl. inner grid lines.
  bdPresets() {
    return {
      all:       { edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 1, innerH: 1 } },
      outer:     { edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 0, innerH: 0 } },
      inner:     { edges: { top: 0, right: 0, bottom: 0, left: 0, innerV: 1, innerH: 1 } },
      none:      { edges: { top: 0, right: 0, bottom: 0, left: 0, innerV: 0, innerH: 0 } },
      invoice:   { edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 0, innerH: 1 }, thickness: 1,   style: 'solid',  color: '#1B1915', radius: 0 },
      header:    { edges: { top: 0, right: 0, bottom: 1, left: 0, innerV: 0, innerH: 0 }, thickness: 2.5, style: 'solid',  color: '#C6A366', radius: 0 },
      total:     { edges: { top: 1, right: 0, bottom: 1, left: 0, innerV: 0, innerH: 0 }, thickness: 3,   style: 'double', color: '#1B1915', radius: 0 },
      ledger:    { edges: { top: 0, right: 0, bottom: 0, left: 0, innerV: 0, innerH: 1 }, thickness: 1,   style: 'solid',  color: '#B9AE97', radius: 0 },
      minimal:   { edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 0, innerH: 0 }, thickness: 1,   style: 'solid',  color: '#8B8271', radius: 8 },
      'box-dash':{ edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 0, innerH: 0 }, thickness: 1.5, style: 'dashed', color: '#C6A366', radius: 0 },
    };
  }
  // Apply a full border config to the selection. Overwrites bd/bdr/bdg on
  // every cell in the range (deterministic — matches the live-preview model).
  applyBorderConfig(cfg, opts = {}) {
    const { r1, c1, r2, c2 } = opts.rect || this.rect(); const sh = this.sheet();
    if (!opts.noUndo) this.pushUndo();
    const e = cfg.edges;
    const mk = () => ({ style: cfg.style || 'solid', color: cfg.color || '#000000', w: cfg.thickness || 1 });
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
      const bd = {};
      if (r === r1 ? e.top : e.innerH) bd.t = mk();
      if (c === c1 ? e.left : e.innerV) bd.l = mk();
      if (r === r2 && e.bottom) bd.b = mk();
      if (c === c2 && e.right) bd.r = mk();
      const on = Object.keys(bd).length > 0;
      const patch = { bd: on ? bd : false, bdg: false, bdr: false };
      if (cfg.glow && on) patch.bdg = cfg.color || '#C6A366';
      if (cfg.radius) {
        const bdr = {};
        if (r === r1 && c === c1) bdr.tl = cfg.radius;
        if (r === r1 && c === c2) bdr.tr = cfg.radius;
        if (r === r2 && c === c2) bdr.br = cfg.radius;
        if (r === r2 && c === c1) bdr.bl = cfg.radius;
        if (Object.keys(bdr).length) patch.bdr = bdr;
      }
      sh.setStyle(r, c, patch);
    }
    if (!opts.noSave) this.save();
    this.render();
  }
  // Smart Snap: grow the selection to the contiguous non-empty block.
  bdSmartDetect() {
    const sid = this.sid(); const sh = this.sheet();
    const filled = (r, c) => String(this.engine.getRaw(sid, r, c) ?? '').trim() !== '';
    const anyIn = (rr1, cc1, rr2, cc2) => { for (let r = rr1; r <= rr2; r++) for (let c = cc1; c <= cc2; c++) if (filled(r, c)) return true; return false; };
    let { r1, c1, r2, c2 } = this.rect();
    if (!anyIn(r1, c1, r2, c2)) return null;
    let grown = true;
    while (grown) {
      grown = false;
      if (r1 > 0 && anyIn(r1 - 1, c1, r1 - 1, c2)) { r1--; grown = true; }
      if (r2 < sh.rows - 1 && anyIn(r2 + 1, c1, r2 + 1, c2)) { r2++; grown = true; }
      if (c1 > 0 && anyIn(r1, c1 - 1, r2, c1 - 1)) { c1--; grown = true; }
      if (c2 < sh.cols - 1 && anyIn(r1, c2 + 1, r2, c2 + 1)) { c2++; grown = true; }
    }
    return { r1, c1, r2, c2 };
  }
  // Open the border studio anchored to the borders toolbar button.
  openBorderPicker(anchor) {
    document.getElementById('msBdrPan')?.remove();
    const PRESETS = this.bdPresets();
    const PRESET_LIST = [['all', 'All'], ['outer', 'Outer'], ['inner', 'Inner'], ['invoice', 'Invoice'], ['header', 'Table header'], ['total', 'Total row'], ['ledger', 'Ledger'], ['minimal', 'Minimal'], ['box-dash', 'Dashed box']];
    const FIXED5 = ['#1B1915', '#C6A366', '#3B6FB0', '#C24A4A', '#4E9A6A'];
    let recent; try { recent = JSON.parse(localStorage.getItem('msBdRecent') || 'null'); } catch { recent = null; }
    if (!Array.isArray(recent) || !recent.length) recent = FIXED5.slice();
    // Session config survives reopen within this grid instance.
    const cfg = this._bdCfg || (this._bdCfg = { edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 1, innerH: 1 }, thickness: 1, style: 'solid', color: '#1B1915', radius: 0, glow: false, preset: 'all' });
    cfg.recent = recent;
    let undoPushed = false; let raf = 0;
    const commit = (saveNow = true) => {
      if (!undoPushed) { this.pushUndo(); undoPushed = true; }
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => { raf = 0; this.applyBorderConfig(cfg, { noUndo: true, noSave: !saveNow }); });
    };
    const thickName = (t) => (t <= 0.5 ? 'Hairline' : t <= 1 ? 'Thin' : t <= 2 ? 'Medium' : t <= 3 ? 'Bold' : 'Thick');
    /* --- svg builders (ported 1:1 from the reference design) --- */
    const posSvg = (kind, on, off) => {
      const S = { t: 'M5 5H19', b: 'M5 19H19', l: 'M5 5V19', r: 'M19 5V19', iv: 'M12 5V19', ih: 'M5 12H19' };
      const B = { all: ['t', 'b', 'l', 'r', 'iv', 'ih'], outer: ['t', 'b', 'l', 'r'], inner: ['iv', 'ih'], top: ['t'], bottom: ['b'], left: ['l'], right: ['r'], none: [] };
      const bold = B[kind] || [];
      let out = Object.keys(S).map((k) => `<path d="${S[k]}" stroke="${bold.includes(k) ? on : off}" stroke-width="${bold.includes(k) ? 2 : 1}" stroke-linecap="round"/>`).join('');
      if (kind === 'none') out += `<path d="M7 7L17 17" stroke="${on}" stroke-width="2" stroke-linecap="round"/><path d="M17 7L7 17" stroke="${on}" stroke-width="2" stroke-linecap="round"/>`;
      return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none">${out}</svg>`;
    };
    const stySvg = (style, color) => {
      if (style === 'double') return `<svg width="32" height="22" viewBox="0 0 32 22" fill="none"><line x1="3" y1="8.5" x2="29" y2="8.5" stroke="${color}" stroke-width="1.6"/><line x1="3" y1="13.5" x2="29" y2="13.5" stroke="${color}" stroke-width="1.6"/></svg>`;
      const dash = style === 'dashed' ? ' stroke-dasharray="6 4"' : style === 'dotted' ? ' stroke-dasharray="0.5 5"' : '';
      return `<svg width="32" height="22" viewBox="0 0 32 22" fill="none"><line x1="3" y1="11" x2="29" y2="11" stroke="${color}" stroke-width="${style === 'dotted' ? 3 : 2.2}"${dash} stroke-linecap="round"/></svg>`;
    };
    const sparkle = '<svg width="18" height="18" viewBox="0 0 24 24"><path d="M12 2.5l2 5.6 5.6 2-5.6 2-2 5.6-2-5.6-5.6-2 5.6-2z" fill="currentColor"/></svg>';
    const eyeSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M17 3.5a2.1 2.1 0 0 1 3 3L9 17.5l-4 1 1-4z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M14.5 6.5l3 3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    const closeSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    const miniIcon = (p) => {
      const e = p.edges; const col = p.color || 'var(--ink)'; const sw = Math.min(2, (p.thickness || 1) + 0.4); const sty = p.style || 'solid';
      const bd = (on) => (on ? `${sw}px ${sty} ${col}` : '1px solid var(--line)');
      return `<span class="ms-bdx-mini" style="border-top:${bd(e.top)};border-bottom:${bd(e.bottom)};border-left:${bd(e.left)};border-right:${bd(e.right)};border-radius:${p.radius ? 4 : 2}px">${e.innerH ? `<i style="left:0;right:0;top:50%;border-top:${sw}px ${sty} ${col}"></i>` : ''}${e.innerV ? `<i style="top:0;bottom:0;left:50%;border-left:${sw}px ${sty} ${col}"></i>` : ''}</span>`;
    };
    /* --- dynamic section renderers --- */
    const POS_LIST = ['all', 'outer', 'inner', 'top', 'bottom', 'left', 'right', 'none'];
    const isPosPreset = (k) => ['all', 'outer', 'inner', 'none'].includes(k);
    const posHtml = () => POS_LIST.map((k) => {
      const a = isPosPreset(k) ? cfg.preset === k : !!cfg.edges[k];
      return `<button class="ms-bdx-posbtn${a ? ' active' : ''}" data-pos="${k}" title="${k}">${posSvg(k, a ? 'var(--gold-deep)' : 'var(--ink)', 'var(--ink-faint)')}</button>`;
    }).join('');
    const styHtml = () => ['solid', 'dashed', 'dotted', 'double'].map((s) => `<button class="ms-bdx-stybtn${cfg.style === s ? ' active' : ''}" data-sty="${s}" title="${s}">${stySvg(s, cfg.style === s ? 'var(--ink)' : 'var(--ink-faint)')}</button>`).join('');
    const presetsHtml = () => PRESET_LIST.map(([k, label]) => `<button class="ms-bdx-chip${cfg.preset === k ? ' active' : ''}" data-preset="${k}">${miniIcon(PRESETS[k])}${label}</button>`).join('');
    const recentsHtml = () => [cfg.color, ...FIXED5.filter((c) => c.toLowerCase() !== cfg.color.toLowerCase())].slice(0, 6).map((c, i) => `<button class="ms-bdx-rsw${i === 0 ? ' cur' : ''}" data-col="${c}" title="${i === 0 ? 'Selected color' : c}" style="background:${c}"></button>`).join('');
    const prevHtml = () => {
      const data = [['Item', 'Qty', 'Price', 'Total'], ['Granite', 12, 4500, 54000], ['Marble', 70, 6200, 434000], ['Quartz', 20, 5100, 102000]];
      const R = 4, C = 4, cw = 56; const e = cfg.edges;
      const w = cfg.style === 'double' ? Math.max(3, cfg.thickness * 1.6) : cfg.thickness;
      const bs = `${w}px ${cfg.style} ${cfg.color}`;
      let cells = '';
      for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
        const top = r === 0 ? e.top : e.innerH, left = c === 0 ? e.left : e.innerV, bottom = r === R - 1 && e.bottom, right = c === C - 1 && e.right;
        const head = r === 0;
        let cs = `justify-content:${c === 0 ? 'flex-start' : 'flex-end'};font-weight:${head ? 600 : 400};font-family:${c === 0 ? 'inherit' : 'var(--mono, ui-monospace)'};color:${head ? 'var(--ink)' : 'var(--ink-soft)'};background:${head ? 'var(--surface)' : 'var(--surface2)'};border-top:${top ? bs : '1px solid var(--line-soft)'};border-left:${left ? bs : '1px solid var(--line-soft)'};border-bottom:${bottom ? bs : '1px solid var(--line-soft)'};border-right:${right ? bs : '1px solid var(--line-soft)'}`;
        if (cfg.radius) {
          if (r === 0 && c === 0) cs += `;border-top-left-radius:${cfg.radius}px`;
          if (r === 0 && c === C - 1) cs += `;border-top-right-radius:${cfg.radius}px`;
          if (r === R - 1 && c === 0) cs += `;border-bottom-left-radius:${cfg.radius}px`;
          if (r === R - 1 && c === C - 1) cs += `;border-bottom-right-radius:${cfg.radius}px`;
        }
        cells += `<span style="${cs}">${data[r][c]}</span>`;
      }
      const glow = cfg.glow ? `<i class="ms-bdx-prevglow" style="border:${Math.max(2, cfg.thickness)}px solid ${cfg.color};border-radius:${(cfg.radius || 6) + 2}px;box-shadow:0 0 16px ${cfg.color}88,0 0 4px ${cfg.color}aa"></i>` : '';
      return `<span class="ms-bdx-prevgrid" style="grid-template-columns:repeat(${C},${cw}px)">${cells}</span>${glow}`;
    };
    /* --- panel shell --- */
    const pan = document.createElement('div'); pan.className = 'ms-bdx'; pan.id = 'msBdrPan';
    pan.innerHTML = `
      <div class="ms-bdx-head">
        <div><div class="ms-bdx-title">Border</div><div class="ms-bdx-sub">Start from a style, then fine-tune it</div></div>
        <button class="ms-bdx-close" data-close>${closeSvg}</button>
      </div>
      <div class="ms-bdx-body">
        <div class="ms-bdx-left">
          <button class="ms-bdx-snap" data-snap>
            <span class="ms-bdx-snap-ic">${sparkle}</span>
            <span class="ms-bdx-snap-tx"><b>Smart Snap</b><i id="bdxSnapMsg">Detect table &amp; auto-border</i></span>
          </button>
          <div class="ms-bdx-label">Saved styles</div>
          <div class="ms-bdx-presets" id="bdxPresets">${presetsHtml()}</div>
        </div>
        <div class="ms-bdx-vd"></div>
        <div class="ms-bdx-right">
          <div class="ms-bdx-label">Position</div>
          <div class="ms-bdx-pos" id="bdxPos">${posHtml()}</div>
          <div class="ms-bdx-row">
            <div class="ms-bdx-col">
              <div class="ms-bdx-label">Thickness</div>
              <input type="range" id="bdxTh" min="0.5" max="5" step="0.5" value="${cfg.thickness}">
              <div class="ms-bdx-thmeta"><span id="bdxThName">${thickName(cfg.thickness)}</span><span id="bdxThPx">${cfg.thickness}px</span></div>
            </div>
            <div class="ms-bdx-col">
              <div class="ms-bdx-label">Style</div>
              <div class="ms-bdx-styles" id="bdxSty">${styHtml()}</div>
            </div>
          </div>
          <div class="ms-bdx-row">
            <div class="ms-bdx-col">
              <div class="ms-bdx-label">Color</div>
              <div class="ms-bdx-color">
                <span class="ms-bdx-sw" id="bdxSw" style="background:${cfg.color}"><input type="color" id="bdxColIn" value="${cfg.color}"></span>
                <span class="ms-bdx-hex" id="bdxHex">${cfg.color}</span>
                <button class="ms-bdx-eye" id="bdxEye" title="Eyedropper">${eyeSvg}</button>
              </div>
              <div class="ms-bdx-recents" id="bdxRecents">${recentsHtml()}</div>
            </div>
            <div class="ms-bdx-col ms-bdx-narrow">
              <div class="ms-bdx-label">Radius</div>
              <div class="ms-bdx-step"><button data-rd="-2">–</button><span id="bdxRad">${cfg.radius}px</span><button data-rd="2">+</button></div>
              <button class="ms-bdx-glowbtn${cfg.glow ? ' on' : ''}" id="bdxGlow"><span class="ms-bdx-tog"><span></span></span>Glow</button>
            </div>
          </div>
          <div class="ms-bdx-prevwrap">
            <div class="ms-bdx-label">Preview</div>
            <div class="ms-bdx-prev" id="bdxPrev">${prevHtml()}</div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(pan);
    const rect = anchor ? anchor.getBoundingClientRect() : { left: 100, bottom: 80 };
    pan.style.left = Math.max(8, Math.min(rect.left, innerWidth - pan.offsetWidth - 8)) + 'px';
    pan.style.top = Math.max(8, Math.min(rect.bottom + 6, innerHeight - pan.offsetHeight - 8)) + 'px';
    /* --- sync + wiring --- */
    const $ = (sel) => pan.querySelector(sel);
    const sync = () => {
      $('#bdxPos').innerHTML = posHtml();
      $('#bdxSty').innerHTML = styHtml();
      $('#bdxPresets').innerHTML = presetsHtml();
      $('#bdxRecents').innerHTML = recentsHtml();
      $('#bdxPrev').innerHTML = prevHtml();
      $('#bdxTh').value = cfg.thickness;
      $('#bdxThName').textContent = thickName(cfg.thickness);
      $('#bdxThPx').textContent = cfg.thickness + 'px';
      $('#bdxRad').textContent = cfg.radius + 'px';
      $('#bdxSw').style.background = cfg.color; $('#bdxColIn').value = cfg.color; $('#bdxHex').textContent = cfg.color.toUpperCase();
      $('#bdxGlow').classList.toggle('on', !!cfg.glow);
    };
    const setColor = (val) => {
      cfg.color = val;
      cfg.recent = [val, ...cfg.recent.filter((c) => c.toLowerCase() !== val.toLowerCase())].slice(0, 6);
      try { localStorage.setItem('msBdRecent', JSON.stringify(cfg.recent)); } catch {}
      sync(); commit();
    };
    const applyPreset = (name) => {
      const p = PRESETS[name]; if (!p) return;
      cfg.edges = { ...p.edges }; cfg.preset = name;
      ['thickness', 'style', 'color', 'radius'].forEach((k) => { if (p[k] !== undefined) cfg[k] = p[k]; });
      sync(); commit();
    };
    pan.addEventListener('click', (ev) => {
      const t = ev.target;
      if (t.closest('[data-close]')) { pan.remove(); document.removeEventListener('keydown', onKey); return; }
      const pos = t.closest('[data-pos]');
      if (pos) {
        const k = pos.dataset.pos;
        if (isPosPreset(k)) applyPreset(k);
        else { cfg.edges[k] = cfg.edges[k] ? 0 : 1; cfg.preset = 'custom'; sync(); commit(); }
        return;
      }
      const sty = t.closest('[data-sty]'); if (sty) { cfg.style = sty.dataset.sty; sync(); commit(); return; }
      const chip = t.closest('[data-preset]'); if (chip) { applyPreset(chip.dataset.preset); return; }
      const rsw = t.closest('[data-col]'); if (rsw) { setColor(rsw.dataset.col); return; }
      const rd = t.closest('[data-rd]'); if (rd) { cfg.radius = Math.min(16, Math.max(0, cfg.radius + (+rd.dataset.rd))); sync(); commit(); return; }
      if (t.closest('#bdxGlow')) { cfg.glow = !cfg.glow; sync(); commit(); return; }
      if (t.closest('#bdxEye')) {
        if (window.EyeDropper) { try { new window.EyeDropper().open().then((r) => setColor(r.sRGBHex)).catch(() => {}); } catch {} }
        else toast('Eyedropper not supported in this browser');
        return;
      }
      if (t.closest('[data-snap]')) {
        const blk = this.bdSmartDetect();
        const msg = $('#bdxSnapMsg');
        if (!blk) { msg.textContent = 'No table found here'; msg.classList.add('pop'); setTimeout(() => { msg.textContent = 'Detect table & auto-border'; msg.classList.remove('pop'); }, 2800); return; }
        this.anchor = { r: blk.r1, c: blk.c1 }; this.active = { r: blk.r2, c: blk.c2 }; this.selKind = 'cell';
        Object.assign(cfg, { edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 0, innerH: 1 }, thickness: 1.25, style: 'solid', color: '#1B1915', preset: 'custom' });
        sync(); commit();
        msg.textContent = `Table detected · ${blk.r2 - blk.r1 + 1}×${blk.c2 - blk.c1 + 1} · bordered`; msg.classList.add('pop');
        setTimeout(() => { if (pan.isConnected) { msg.textContent = 'Detect table & auto-border'; msg.classList.remove('pop'); } }, 2800);
        return;
      }
    });
    const th = $('#bdxTh');
    th.addEventListener('input', () => {
      cfg.thickness = parseFloat(th.value); cfg.preset = 'custom';
      $('#bdxThName').textContent = thickName(cfg.thickness); $('#bdxThPx').textContent = cfg.thickness + 'px';
      $('#bdxPrev').innerHTML = prevHtml();
      commit(false); // live but unsaved while dragging
    });
    th.addEventListener('change', () => { sync(); commit(true); });
    $('#bdxColIn').addEventListener('input', (ev) => setColor(ev.target.value));
    const onKey = (ev) => { if (ev.key === 'Escape') { pan.remove(); document.removeEventListener('keydown', onKey); } };
    document.addEventListener('keydown', onKey);
    setTimeout(() => document.addEventListener('mousedown', function h(ev) { if (!pan.contains(ev.target)) { pan.remove(); document.removeEventListener('mousedown', h); document.removeEventListener('keydown', onKey); } }), 0);
  }
  applyBorderPreset(preset, style, color) {
    const makeSide = () => ({ style, color });
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet();
    this.pushUndo();
    if (preset === 'none') { this.forEachSel((r, c) => sh.setStyle(r, c, { bd: false })); this.save(); this.render(); return; }
    if (preset === 'all')  { this.forEachSel((r, c) => sh.setStyle(r, c, { bd: { t: makeSide(), b: makeSide(), l: makeSide(), r: makeSide() } })); this.save(); this.render(); return; }
    if (preset === 'outer') {
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
        const bd = {}; if (r === r1) bd.t = makeSide(); if (r === r2) bd.b = makeSide(); if (c === c1) bd.l = makeSide(); if (c === c2) bd.r = makeSide();
        if (Object.keys(bd).length) sh.setStyle(r, c, { bd });
      }
      this.save(); this.render(); return;
    }
    if (preset === 'inner') {
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
        const bd = {}; if (r > r1) bd.t = makeSide(); if (r < r2) bd.b = makeSide(); if (c > c1) bd.l = makeSide(); if (c < c2) bd.r = makeSide();
        if (Object.keys(bd).length) sh.setStyle(r, c, { bd });
      }
      this.save(); this.render(); return;
    }
    const sideMap = { top: 't', bottom: 'b', left: 'l', right: 'r' };
    const side = sideMap[preset]; if (!side) return;
    this.forEachSel((r, c) => { const cur = sh.getStyle(r, c) || {}; const bd = (cur.bd && typeof cur.bd === 'object') ? { ...cur.bd } : {}; bd[side] = makeSide(); sh.setStyle(r, c, { bd }); });
    this.save(); this.render();
  }
  clearSelection() {
    if (this.guardEdit()) return;
    const { r1, c1, r2, c2 } = this.rect(); const sid = this.sid(); const sh = this.sheet(); const list = []; let blocked = false;
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) { if (this.engine.getRaw(sid, r, c) === '') continue; if (sh.isProtected(r, c)) { blocked = true; continue; } list.push({ r, c, raw: '' }); }
    if (blocked && !list.length) { toast('This range is protected — Data ▸ Unprotect range to edit it'); return; }
    if (!list.length) return; this.pushUndo(); this.engine.setCellsBatch(sid, list); this.save(); this.render();
    if (this.scripts) { this.scripts.fireEdit({ sid, r1, c1, r2, c2 }); if (this.scripts.recording) this.scripts.record({ code: "spreadsheet.getActiveRangeList().clear({contentsOnly: true, skipFilteredRows: true});" }); }
  }

  /* ---------- structural ---------- */
  insertRowAbove() { const { r1 } = this.rect(); this.pushUndo(); this.engine.insertRows(this.sid(), r1, this.selRows()); this.afterStruct(); }
  insertRowBelow() { const { r2 } = this.rect(); this.pushUndo(); this.engine.insertRows(this.sid(), r2 + 1, this.selRows()); this.afterStruct(); }
  insertColLeft() { const { c1 } = this.rect(); this.pushUndo(); this.engine.insertCols(this.sid(), c1, this.selCols()); this.afterStruct(); }
  insertColRight() { const { c2 } = this.rect(); this.pushUndo(); this.engine.insertCols(this.sid(), c2 + 1, this.selCols()); this.afterStruct(); }
  deleteSelRows() { const { r1, r2 } = this.rect(); this.pushUndo(); this.engine.deleteRows(this.sid(), r1, r2 - r1 + 1); this.afterStruct(); }
  deleteSelCols() { const { c1, c2 } = this.rect(); this.pushUndo(); this.engine.deleteCols(this.sid(), c1, c2 - c1 + 1); this.afterStruct(); }
  selRows() { const { r1, r2 } = this.rect(); return r2 - r1 + 1; }
  selCols() { const { c1, c2 } = this.rect(); return c2 - c1 + 1; }
  afterStruct() { const sh = this.sheet(); this.active = { r: clamp(this.active.r, 0, sh.rows - 1), c: clamp(this.active.c, 0, sh.cols - 1) }; this.anchor = { ...this.active }; this.selKind = 'cell'; this.save(); this.render(); }
  // Edit → Delete → Cells and shift up/left. Shifts cell *content* only —
  // formulas elsewhere that reference the shifted cells are not renumbered
  // (that would need dependency-graph-aware reference rewriting, out of
  // scope here), same disclosed simplification as pasteTransposed above.
  deleteCellsShiftUp() {
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet(); const height = r2 - r1 + 1;
    this.pushUndo();
    for (let c = c1; c <= c2; c++) for (let r = r1; r <= sh.rows - 1; r++) sh.setCellObj(r, c, (r + height <= sh.rows - 1) ? sh.getCellObj(r + height, c) : null);
    this.engine.recalcAll(); this.save(); this.render();
  }
  deleteCellsShiftLeft() {
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet(); const width = c2 - c1 + 1;
    this.pushUndo();
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= sh.cols - 1; c++) sh.setCellObj(r, c, (c + width <= sh.cols - 1) ? sh.getCellObj(r, c + width) : null);
    this.engine.recalcAll(); this.save(); this.render();
  }

  /* ---------- undo/redo ----------
     Delta undo. pushUndo() closes the previous transaction and opens the next,
     so the 95 call sites need no changes at all: whatever they mutate between
     one pushUndo and the following one IS the transaction. A microtask also
     closes it, so a transaction never spans an await.

     Cost is proportional to the EDIT, not the workbook: typing in one cell
     records ~100 bytes whatever the sheet size. The old model serialised the
     whole workbook every keystroke - 80 MB and 4.2 s on a 155k-row sheet.

     verifyUndo (dev) keeps a real snapshot beside each delta and checks the
     inverse reproduces it exactly. A missed journal hook would otherwise fail
     silently, which is the one failure mode worth engineering against. */
  pushUndo() {
    this._fontCache?.delete(this.sid());   // M8: any mutation may add fonts — rescan on next render
    this._closeTx();
    this._openTx();
  }

  _openTx() {
    if (!this._journal) this._journal = new UndoJournal();
    this._journal.begin(this.wb);
    setActiveJournal(this._journal);
    if (this.verifyUndo) this._verifyBefore = canonicalJson(this.wb);
    // Close on the microtask too, so an operation that awaits cannot keep the
    // transaction open across unrelated work.
    if (!this._txScheduled) {
      this._txScheduled = true;
      Promise.resolve().then(() => { this._txScheduled = false; this._closeTx(); });
    }
  }

  _closeTx() {
    if (!this._journal || !this._journal.open) return;
    try { this._closeTxNow(); } finally { this._rebaseMeta(); }
  }
  _closeTxNow() {
    const tx = this._journal.commit(this.wb);
    setActiveJournal(null);
    const before = this._verifyBefore; this._verifyBefore = null;
    if (!tx) return;
    if (this.verifyUndo && before) this._verifyInverse(tx, before);
    this.undoStack.push(tx);
    while (this.undoStack.length > MonoGrid.UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
  }

  // Replay the inverse onto a throwaway copy and compare with a genuine
  // snapshot. Any mutation path that is not journalled shows up here.
  _verifyInverse(tx, beforeJson) {
    try {
      const copy = MonoWorkbook.fromJSON(JSON.parse(JSON.stringify(this.wb.toJSON())));
      applyInverse(copy, tx, (json) => new MonoSheet(json));
      const got = canonicalJson(copy);
      if (got !== beforeJson) {
        // eslint-disable-next-line no-console
        console.error('[undo] the recorded inverse does NOT reproduce the previous state', { expected: JSON.parse(beforeJson), got: JSON.parse(got) });
        toast('Undo verification failed for the last action - see the console.');
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[undo] verification threw', e);
    }
  }

  /** Turn on the dev oracle: every action is checked, and any cell changed
   *  outside a transaction is reported the moment it happens. */
  setVerifyUndo(on) { this.verifyUndo = !!on; setStrictJournal(!!on); }

  // Undo and redo are the same operation: apply an inverse while journalling,
  // and the transaction that falls out is the step back the other way.
  /** A Mono Scripts run finished: its whole transaction is one undo step. */
  /** Custom-formula conditional format: the rule's formula is written for
   *  the range's top-left cell and shifts per cell, like Sheets. Translation
   *  is memoised: a repaint evaluates it for every visible cell. */
  _cfEval(sid, r, c, f, rule) {
    const dr = r - rule.range.r1, dc = c - rule.range.c1;
    const key = f + '\u0000' + dr + ',' + dc;
    const memo = this._cfMemo || (this._cfMemo = new Map());
    let text = memo.get(key);
    if (text === undefined) { text = this.engine.translateFormula('=' + String(f).replace(/^=/, ''), dr, dc); if (memo.size > 20000) memo.clear(); memo.set(key, text); }
    return this.engine.evalFormulaAt(sid, r, c, text);
  }
  /* ---------- Charts on the sheet (Insert -> Chart) ----------
     Each chart is a frame in an overlay inside #msScroll, positioned from its
     anchor cell, so it scrolls with the cells. Frames are kept between
     renders and a chart is redrawn only when its data or settings change. */
  /* Objects over the grid: charts and images (sheet.charts / sheet.images). */
  renderSheetCharts() {
    const sh = this.sheet(); const ctx = this._gridCtx;
    const objs = this.activeViewSpec ? [] : [...(sh.charts || []).map((o) => ['charts', o]), ...(sh.images || []).map((o) => ['images', o]), ...(sh.slicers || []).map((o) => ['slicers', o])];
    this._chartEls = this._chartEls || new Map();
    for (const [id, rec] of this._chartEls) if (!objs.some(([, o]) => o.id === id) || rec.sid !== sh.id) { if (rec.chart) rec.chart.destroy(); rec.el.remove(); this._chartEls.delete(id); }
    if (!objs.length || !ctx || !this.scrollEl) return;
    const ro = this.access && !this.access.canEdit;
    for (const [kind, ob] of objs) {
      let rec = this._chartEls.get(ob.id);
      if (!rec) {
        const el = document.createElement('div'); el.className = 'ms-chart' + (kind === 'images' ? ' ms-image' : kind === 'slicers' ? ' ms-slicer' : ''); el.dataset.chart = ob.id;
        const editBtn = `<button class="ms-chart-btn" data-chart-act="edit" title="${kind === 'charts' ? 'Edit chart' : kind === 'images' ? 'Alt text and script' : 'Edit slicer'}">${icon('edit', { size: 13 })}</button>`;
        const body = kind === 'charts' ? '<canvas></canvas>' : kind === 'images' ? '<img alt="" draggable="false">' : '<div class="ms-slicer-title"></div><button class="ms-slicer-pick" data-chart-act="pick"></button>';
        el.innerHTML = `<div class="ms-chart-bar">${ro ? '' : editBtn + `<button class="ms-chart-btn" data-chart-act="delete" title="Delete">${icon('trash', { size: 13 })}</button>`}</div><div class="ms-chart-body">${body}</div>${ro ? '' : '<span class="ms-chart-grip" data-chart-act="resize" title="Resize"></span>'}`;
        rec = { el, chart: null, key: null, sid: sh.id, kind }; this._chartEls.set(ob.id, rec);
        this.wireChartFrame(el, ob.id, kind, ro);
      }
      if (rec.el.parentNode !== this.scrollEl) this.scrollEl.appendChild(rec.el);
      const a = ob.anchor || { r: 0, c: 0, dx: 0, dy: 0 };
      Object.assign(rec.el.style, { left: (ctx.cLeft(a.c) + (a.dx || 0)) + 'px', top: (ctx.rTop(a.r) + (a.dy || 0)) + 'px', width: (ob.w || DEFAULT_SIZE.w) + 'px', height: (ob.h || DEFAULT_SIZE.h) + 'px' });
      if (kind === 'charts') this.drawSheetChart(ob, rec);
      else if (kind === 'slicers') {
        const hdr = ob.col == null ? '' : String(this.engine.getDisplay(sh.id, ob.range.r1, ob.col) || '');
        const tt = rec.el.querySelector('.ms-slicer-title'); tt.textContent = ob.title || hdr || 'Slicer';
        // The title's alignment and text style, as scripts (Slicer.setTitleTextStyle) set them.
        const ts = ob.titleStyle || {};
        Object.assign(tt.style, { textAlign: ob.titleAlign || '', fontWeight: ts.b ? '700' : '', fontStyle: ts.i ? 'italic' : '', color: ts.fg || '', fontSize: ts.fs ? ts.fs + 'px' : '', fontFamily: ts.ff || '', textDecoration: [ts.u ? 'underline' : '', ts.s ? 'line-through' : ''].filter(Boolean).join(' ') });
        const hid = (ob.criteria && ob.criteria.hidden) || [];
        rec.el.querySelector('.ms-slicer-pick').textContent = ob.col == null ? 'Choose a column' : ob.criteria && (hid.length || ob.criteria.criteria) ? (hid.length ? hid.length + ' hidden' : 'Filtered by condition') : 'All';
        rec.el.style.background = ob.bg || '';
      } else { const img = rec.el.querySelector('img'); if (img.getAttribute('src') !== ob.src) img.setAttribute('src', ob.src); img.alt = ob.altTitle || ob.altDesc || ''; rec.el.title = ob.script && !ro ? 'Click to run ' + ob.script + ' (drag to move)' : (ob.altTitle || ''); rec.el.classList.toggle('has-script', !!ob.script); }
    }
  }
  drawSheetChart(ch, rec) {
    const ctx = this._gridCtx;
    const hidden = ctx ? (s, kind, i) => s === this.sid() && (kind === 'row' ? ctx.hiddenRows : ctx.hiddenCols).has(i) : null;
    const table = chartTable(ch, (s, r, c) => this.engine.getValue(s, r, c), this.sid(), hidden);
    if (ch.type === 'TABLE') {
      // Nothing to plot: a table chart is the data, drawn as a table. Cells
      // are shown as the sheet shows them (dates, currency), not as raw numbers.
      const shown = chartTable(ch, (s, r, c) => this.engine.getDisplay(s, r, c), this.sid(), hidden);
      const html = tableChartHtml(ch, table.map((row, r) => row.map((v, c) => (typeof v === 'number' ? v : shown[r][c]))), (v) => (v == null ? '' : String(v)));
      const tkey = 'table:' + html;
      if (rec.key === tkey) return;
      rec.key = tkey; if (rec.chart) { rec.chart.destroy(); rec.chart = null; }
      rec.el.querySelector('.ms-chart-body').innerHTML = html;
      return;
    }
    const data = chartSeries(ch, table);
    const key = chartKey(ch, data) + JSON.stringify(this.wb.theme || null);
    if (rec.key === key && rec.chart) return;
    rec.key = key;
    const ChartJs = globalThis.Chart;
    const body = rec.el.querySelector('.ms-chart-body');
    if (!ChartJs) { body.textContent = 'Charts need Chart.js, which did not load (offline?).'; return; }
    if (rec.chart) { rec.chart.destroy(); rec.chart = null; }
    if (!data.series.length) { body.innerHTML = '<div class="ms-chart-empty">No numbers to chart in this range</div><canvas></canvas>'; return; }
    if (!body.querySelector('canvas') || body.querySelector('.ms-chart-empty')) body.innerHTML = '<canvas></canvas>';
    rec.chart = new ChartJs(body.querySelector('canvas'), chartJsConfig(ch, data, accentPalette(this.wb)));
  }
  queueChartRefresh() {
    if (this._chartQueued) return; this._chartQueued = true;
    const run = () => { this._chartQueued = false; const sh = this.sheet(); for (const ch of sh.charts || []) { const rec = this._chartEls && this._chartEls.get(ch.id); if (rec) this.drawSheetChart(ch, rec); } };
    (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout)(run);
  }
  chartById(id, kind = 'charts') { return (this.sheet()[kind] || []).find((c) => c.id === id); }
  /** Cell under a point in #msScroll's content coordinates. */
  cellAtOffset(x, y) {
    const ctx = this._gridCtx; let r = ctx.visRows[0] || 0, c = ctx.visCols[0] || 0;
    for (const rr of ctx.visRows) { if (ctx.rTop(rr) <= y) r = rr; else break; }
    for (const cc of ctx.visCols) { if (ctx.cLeft(cc) <= x) c = cc; else break; }
    return { r, c, dx: Math.round(x - ctx.cLeft(c)), dy: Math.round(y - ctx.rTop(r)) };
  }
  wireChartFrame(el, id, kind = 'charts', ro = false) {
    // the cell under the object must not be selected or edited through it
    for (const t of ['mousedown', 'mouseup', 'contextmenu']) el.addEventListener(t, (e) => e.stopPropagation());
    // An image with an assigned script runs it on click, like Sheets.
    const runScript = () => { const ob = this.chartById(id, kind); if (ob && ob.script && this.scripts) this.scripts.run(ob.script, { type: 'Image' }); };
    if (ro) { el.addEventListener('click', runScript); return; }
    el.addEventListener('pointerdown', (e) => {
      const act = e.target.closest('[data-chart-act]')?.dataset.chartAct;
      if (act === 'edit' || act === 'delete' || act === 'pick') return;
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const ch = this.chartById(id, kind); if (!ch) return;
      const sx = e.clientX, sy = e.clientY, x0 = el.offsetLeft, y0 = el.offsetTop, w0 = el.offsetWidth, h0 = el.offsetHeight;
      const resize = act === 'resize'; let moved = false;
      el.setPointerCapture(e.pointerId); el.classList.add('dragging');
      const move = (ev) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy; if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
        const minW = kind === 'charts' ? 160 : 16, minH = kind === 'charts' ? 120 : 16;
        if (resize) { el.style.width = Math.max(minW, w0 + dx) + 'px'; el.style.height = Math.max(minH, h0 + dy) + 'px'; const rec = this._chartEls.get(id); if (rec && rec.chart) rec.chart.resize(); }
        else { el.style.left = Math.max(46, x0 + dx) + 'px'; el.style.top = Math.max(30, y0 + dy) + 'px'; }
      };
      const up = () => {
        el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.classList.remove('dragging');
        if (!moved) { if (!resize) runScript(); return; }
        this.pushUndo();
        const c2 = this.chartById(id, kind); if (!c2) return;
        if (resize) { c2.w = el.offsetWidth; c2.h = el.offsetHeight; }
        else c2.anchor = this.cellAtOffset(el.offsetLeft, el.offsetTop);
        this.sheet()[kind] = [...this.sheet()[kind]];
        this.save(); this.render();
      };
      el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
    });
    el.addEventListener('click', (e) => {
      const act = e.target.closest('[data-chart-act]')?.dataset.chartAct;
      if (act === 'delete') { this.pushUndo(); this.sheet()[kind] = this.sheet()[kind].filter((c) => c.id !== id); this.save(); this.render(); toast({ charts: 'Chart', images: 'Image', slicers: 'Slicer' }[kind] + ' deleted — Ctrl+Z brings it back'); }
      else if (act === 'edit') this.editSheetObject(kind, id);
      else if (act === 'pick') this.openSlicerValues(id, e.target.closest('[data-chart-act]'));
    });
    el.addEventListener('dblclick', (e) => { e.stopPropagation(); this.editSheetObject(kind, id); });
  }
  /** Insert -> Image: a picture from this computer, placed over the active cell. */
  insertSheetImage() {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml';
    inp.onchange = () => {
      const f = inp.files && inp.files[0]; if (!f) return;
      if (f.size > SHEET_IMAGE_MAX) { toast('Images up to 2 MB can be placed on a sheet'); return; }
      const rd = new FileReader();
      rd.onload = () => {
        const src = String(rd.result); const im = new Image();
        im.onload = () => {
          const k = Math.min(1, 480 / (im.naturalWidth || 480), 360 / (im.naturalHeight || 360));
          const sh = this.sheet(); this.pushUndo();
          sh.images = [...(sh.images || []), { id: 'img' + Date.now().toString(36), src, anchor: { r: this.active.r, c: this.active.c, dx: 0, dy: 0 }, w: Math.round((im.naturalWidth || 200) * k), h: Math.round((im.naturalHeight || 150) * k), natW: im.naturalWidth, natH: im.naturalHeight, altTitle: f.name }];
          this.save(); this.render();
        };
        im.onerror = () => toast('That file is not an image Mono can show');
        im.src = src;
      };
      rd.readAsDataURL(f);
    };
    inp.click();
  }
  editSheetImage(id) {
    const ob = this.chartById(id, 'images'); if (!ob) return;
    const m = this.modal(`<h3>Image</h3>
      <div class="form-row"><label for="imTitle">Alt text title</label><input id="imTitle" value="${escH(ob.altTitle || '')}"></div>
      <div class="form-row"><label for="imDesc">Alt text description</label><input id="imDesc" value="${escH(ob.altDesc || '')}"></div>
      <div class="form-row"><label for="imScript">Run script function on click</label><input id="imScript" value="${escH(ob.script || '')}" placeholder="e.g. sendReport" spellcheck="false"></div>
      <div class="modal-actions"><button class="btn btn-ghost" id="imReset">Original size</button><button class="btn btn-ghost" id="imCancel">Cancel</button><button class="btn btn-primary" id="imOk">Save</button></div>`);
    m.querySelector('#imCancel').onclick = () => m.remove();
    const commit = (fn) => { this.pushUndo(); const o = this.chartById(id, 'images'); if (o) fn(o); this.sheet().images = [...this.sheet().images]; m.remove(); this.save(); this.render(); };
    m.querySelector('#imReset').onclick = () => commit((o) => { if (o.natW) { o.w = o.natW; o.h = o.natH; } });
    m.querySelector('#imOk').onclick = () => {
      const fn = m.querySelector('#imScript').value.trim();
      if (fn && !/^[A-Za-z_$][\w$]*$/.test(fn)) { toast('Use a function name like sendReport'); return; }
      commit((o) => { o.altTitle = m.querySelector('#imTitle').value; o.altDesc = m.querySelector('#imDesc').value; if (fn) o.script = fn; else delete o.script; });
    };
  }
  editSheetObject(kind, id) { if (kind === 'charts') this.editSheetChart(id); else if (kind === 'images') this.editSheetImage(id); else this.editSlicer(id); }
  /* ---------- Data -> Add a slicer ---------- */
  addSlicer() {
    const sh = this.sheet(); let { r1, c1, r2, c2 } = this.rect();
    if (r1 === r2 && c1 === c2) { if (sh.filter && sh.filter.range) ({ r1, c1, r2, c2 } = sh.filter.range); else { const ext = this.usedExtent(); if (ext.r < 1) { toast('Select the data to slice first'); return; } r1 = 0; c1 = 0; r2 = ext.r; c2 = ext.c; } }
    const id = 'slicer' + Date.now().toString(36);
    this.pushUndo();
    sh.slicers = [...(sh.slicers || []), { id, range: { r1, c1, r2, c2 }, col: this.active.c >= c1 && this.active.c <= c2 ? this.active.c : c1, criteria: null, anchor: { r: r1, c: Math.min(c2 + 2, sh.cols - 1), dx: 0, dy: 0 }, w: 200, h: 64 }];
    this.save(); this.render(); this.editSlicer(id);
  }
  editSlicer(id) {
    const sl = this.chartById(id, 'slicers'); if (!sl) return; const sid = this.sid();
    const g = sl.range; const opts = []; for (let c = g.c1; c <= g.c2; c++) opts.push(`<option value="${c}"${c === sl.col ? ' selected' : ''}>${escH(String(this.engine.getDisplay(sid, g.r1, c) || 'Column ' + addrToA1(0, c).replace(/\d+$/, '')))}</option>`);
    const m = this.modal(`<h3>Slicer</h3>
      <div class="form-row"><label for="slRange">Data range</label><input id="slRange" value="${escH(addrToA1(g.r1, g.c1) + ':' + addrToA1(g.r2, g.c2))}" spellcheck="false"></div>
      <div class="form-row"><label for="slCol">Column</label><select id="slCol">${opts.join('')}</select></div>
      <div class="form-row"><label for="slTitle">Title</label><input id="slTitle" value="${escH(sl.title || '')}" placeholder="the column's header"></div>
      <div class="modal-actions"><button class="btn btn-ghost" id="slCancel">Cancel</button><button class="btn btn-primary" id="slOk">Save</button></div>`);
    m.querySelector('#slCancel').onclick = () => m.remove();
    m.querySelector('#slOk').onclick = () => {
      const r = parseA1(m.querySelector('#slRange').value.trim()); if (!r || r.sheet || r.r2 == null || r.c2 == null) { toast('Use a range on this sheet, like A1:D100'); return; }
      const col = Number(m.querySelector('#slCol').value);
      this.pushUndo(); const o = this.chartById(id, 'slicers'); if (!o) { m.remove(); return; }
      o.range = { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2 };
      if (col !== o.col || col < r.c1 || col > r.c2) { o.col = col >= r.c1 && col <= r.c2 ? col : r.c1; o.criteria = null; }
      const t = m.querySelector('#slTitle').value.trim(); if (t) o.title = t; else delete o.title;
      this.sheet().slicers = [...this.sheet().slicers]; m.remove(); this.save(); this.render();
    };
  }
  /** The slicer's values checklist: unticked values are hidden, like the filter menu. */
  openSlicerValues(id, anchorEl) {
    const sl = this.chartById(id, 'slicers'); if (!sl || sl.col == null) { this.editSlicer(id); return; }
    const sid = this.sid(); const vals = []; const seen = new Set();
    for (let r = sl.range.r1 + 1; r <= sl.range.r2; r++) { const v = String(this.engine.getDisplay(sid, r, sl.col)); if (!seen.has(v)) { seen.add(v); vals.push(v); } }
    vals.sort(); const hidden = new Set((sl.criteria && sl.criteria.hidden) || []);
    document.getElementById('msFilt')?.remove();
    const el = document.createElement('div'); el.className = 'ms-filtpop'; el.id = 'msFilt';
    el.innerHTML = `<div class="ms-filt-row"><button class="xmini" data-all="1">Select all</button><button class="xmini" data-all="0">Clear</button></div><div class="ms-filt-list">${vals.map((v, i) => `<label><input type="checkbox" data-v="${i}" ${hidden.has(v) ? '' : 'checked'}> ${escH(v === '' ? '(blank)' : v)}</label>`).join('')}</div><div class="ms-filt-row" style="justify-content:flex-end"><button class="btn btn-primary xmini" data-ok="1">OK</button></div>`;
    document.body.appendChild(el); const rect = anchorEl.getBoundingClientRect(); el.style.left = Math.min(rect.left, innerWidth - 230) + 'px'; el.style.top = Math.min(rect.bottom, innerHeight - 260) + 'px';
    el.querySelectorAll('[data-all]').forEach((b) => b.onclick = () => el.querySelectorAll('.ms-filt-list input').forEach((i) => { i.checked = b.dataset.all === '1'; }));
    el.querySelector('[data-ok]').onclick = () => {
      const hide = []; el.querySelectorAll('.ms-filt-list input').forEach((inp) => { if (!inp.checked) hide.push(vals[+inp.dataset.v]); });
      this.pushUndo(); const o = this.chartById(id, 'slicers'); if (o) { o.criteria = hide.length ? { hidden: hide } : null; this.sheet().slicers = [...this.sheet().slicers]; }
      this.save(); el.remove(); this.render();
    };
    setTimeout(() => document.addEventListener('mousedown', function h(ev) { if (!el.contains(ev.target)) { el.remove(); document.removeEventListener('mousedown', h); } }), 0);
  }
  insertSheetChart() {
    const sh = this.sheet(); let { r1, c1, r2, c2 } = this.rect();
    if (r1 === r2 && c1 === c2) { const ext = this.usedExtent(); if (ext.r < 1) { toast('Select the data to chart first'); return; } r1 = 0; c1 = 0; r2 = ext.r; c2 = ext.c; }
    const id = 'chart' + Date.now().toString(36);
    const ch = { id, type: 'COLUMN', ranges: [{ r1, c1, r2, c2 }], anchor: { r: r1, c: Math.min(c2 + 2, sh.cols - 1), dx: 0, dy: 0 }, w: DEFAULT_SIZE.w, h: DEFAULT_SIZE.h, options: {} };
    this.pushUndo(); sh.charts = [...(sh.charts || []), ch]; this.save(); this.render();
    this.editSheetChart(id);
  }
  editSheetChart(id) {
    const ch = this.chartById(id); if (!ch) return;
    const o = ch.options || {};
    const rangeText = (ch.ranges || []).map((g) => addrToA1(g.r1, g.c1) + ':' + addrToA1(g.r2, g.c2)).join(', ');
    const sel = (name, opts, cur) => `<select id="${name}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const m = this.modal(`<h3>Chart</h3>
      <div class="form-row"><label for="chType">Chart type</label>${sel('chType', [['COLUMN', 'Column'], ['BAR', 'Bar'], ['LINE', 'Line'], ['AREA', 'Area'], ['PIE', 'Pie'], ['SCATTER', 'Scatter'], ['COMBO', 'Combo (columns + line)'], ['HISTOGRAM', 'Histogram'], ['TABLE', 'Table']], ch.type)}</div>
      <div class="form-row"><label for="chRange">Data range</label><input id="chRange" value="${escH(rangeText)}" spellcheck="false"></div>
      <div class="form-row"><label for="chTitle">Title</label><input id="chTitle" value="${escH(o.title || '')}"></div>
      <div class="form-row"><label for="chLegend">Legend</label>${sel('chLegend', [['', 'Automatic'], ['top', 'Top'], ['bottom', 'Bottom'], ['right', 'Right'], ['left', 'Left'], ['none', 'None']], (o.legend && o.legend.position) || '')}</div>
      <div class="form-row"><label class="ss-check"><input type="checkbox" id="chStack" ${o.isStacked ? 'checked' : ''}> Stacked</label><label class="ss-check"><input type="checkbox" id="chHead" ${ch.numHeaders === 0 ? '' : 'checked'}> Use first row as headers</label></div>
      <div class="modal-actions"><button class="btn btn-ghost" id="chCancel">Cancel</button><button class="btn btn-primary" id="chOk">Save</button></div>`);
    m.querySelector('#chCancel').onclick = () => m.remove();
    m.querySelector('#chOk').onclick = () => {
      const ranges = [];
      for (const part of m.querySelector('#chRange').value.split(',').map((x) => x.trim()).filter(Boolean)) {
        const g = parseA1(part); if (!g || g.sheet) { toast('Use ranges on this sheet, like A1:C10'); return; }
        ranges.push({ r1: g.r1, c1: g.c1, r2: g.r2 == null ? this.sheet().rows - 1 : g.r2, c2: g.c2 == null ? this.sheet().cols - 1 : g.c2 });
      }
      if (!ranges.length) { toast('Give the chart a data range'); return; }
      this.pushUndo();
      const c2 = this.chartById(id); if (!c2) { m.remove(); return; }
      c2.type = m.querySelector('#chType').value; c2.ranges = ranges;
      const opts = { ...(c2.options || {}) };
      const title = m.querySelector('#chTitle').value.trim(); if (title) opts.title = title; else delete opts.title;
      const lg = m.querySelector('#chLegend').value; if (lg) opts.legend = { ...(opts.legend || {}), position: lg }; else delete opts.legend;
      if (m.querySelector('#chStack').checked) opts.isStacked = true; else delete opts.isStacked;
      c2.options = opts; if (m.querySelector('#chHead').checked) delete c2.numHeaders; else c2.numHeaders = 0;
      this.sheet().charts = [...this.sheet().charts];
      m.remove(); this.save(); this.render();
    };
  }
  /* ---------- Data -> Pivot table ----------
     A pivot is one =PIVOT_TABLE(...) formula that spills (engine/pivot.js).
     On a pivot cell this edits it; elsewhere it makes a new "Pivot Table N"
     sheet from the selection (or the used range), like Sheets. */
  openPivotEditor() {
    const sh = this.sheet(); const sid = sh.id;
    const here = readPivotFormula(sh.getRaw(this.active.r, this.active.c));
    let target = here ? { sid, r: this.active.r, c: this.active.c } : null;
    let spec = here;
    if (!spec) {
      let { r1, c1, r2, c2 } = this.rect();
      if (r1 === r2 && c1 === c2) { const ext = this.usedExtent(); if (ext.r < 1) { toast('Select the data for the pivot table first'); return; } r1 = 0; c1 = 0; r2 = ext.r; c2 = ext.c; }
      const q = /^[A-Za-z_][A-Za-z0-9_]*$/.test(sh.name) ? sh.name : "'" + sh.name.replace(/'/g, "''") + "'";
      spec = { source: q + '!' + addrToA1(r1, c1) + ':' + addrToA1(r2, c2), rows: '', cols: '', values: '', filters: '' };
    }
    const g = parseA1(spec.source);
    const srcSheet = g && (g.sheet ? this.wb.sheets.find((x) => x.name.toLowerCase() === g.sheet.toLowerCase()) : sh);
    if (!g || !srcSheet) { toast('The pivot table source range is not valid'); return; }
    const c2 = g.c2 == null ? srcSheet.cols - 1 : g.c2;
    const heads = []; for (let c = g.c1; c <= c2; c++) heads.push(String(this.engine.getDisplay(srcSheet.id, g.r1, c) || ('Column ' + addrToA1(0, c).replace(/\d+$/, ''))));
    const list = (t) => String(t || '').split(',').map((x) => x.trim()).filter(Boolean);
    const rowsSel = list(spec.rows), colsSel = list(spec.cols);
    const vals = list(spec.values).map((x) => { const [fn, rest] = x.split(':'); const [col, show] = String(rest || '').split('%'); return { fn: fn.trim().toUpperCase(), col: Number(col), show: (show || '').trim().toLowerCase() }; });
    const RULE_LABEL = { '': 'No date grouping', YEAR: 'Year', QUARTER: 'Quarter', MONTH: 'Month', YEAR_QUARTER: 'Year-Quarter', YEAR_MONTH: 'Year-Month', YEAR_MONTH_DAY: 'Year-Month-Day', DAY_OF_WEEK: 'Day of the week', DAY_OF_MONTH: 'Day of the month', DAY_MONTH: 'Day-Month', DAY_OF_YEAR: 'Day of the year', HOUR: 'Hour', HOUR_MINUTE: 'Hour:minute', HOUR_MINUTE_AMPM: 'Hour:minute AM/PM', MINUTE: 'Minute', SECOND: 'Second' };
    const opts = (cur) => heads.map((h, i) => `<option value="${i + 1}"${String(cur) === String(i + 1) ? ' selected' : ''}>${escH(h)}</option>`).join('');
    const groupRow = (kind, item) => { const desc = item.startsWith('-'); const n = Math.abs(parseInt(item, 10)); const rule = (item.split('@')[1] || '').toUpperCase(); return `<div class="ms-pv-row" data-kind="${kind}"><select class="pv-col">${opts(n)}</select><select class="pv-ord"><option value="">A → Z</option><option value="-"${desc ? ' selected' : ''}>Z → A</option></select><select class="pv-date" title="Group dates">${Object.entries(RULE_LABEL).filter(([k]) => !k || DATE_RULES.includes(k)).map(([k, l]) => `<option value="${k}"${k === rule ? ' selected' : ''}>${l}</option>`).join('')}</select><button class="btn btn-ghost pv-del" title="Remove">×</button></div>`; };
    const valueRow = (v) => `<div class="ms-pv-row" data-kind="values"><select class="pv-fn">${SUMMARIZE.map((f) => `<option${f === v.fn ? ' selected' : ''}>${f}</option>`).join('')}</select><select class="pv-col">${opts(v.col)}</select><select class="pv-show" title="Show as">${[['', 'Show as value'], ['total', '% of grand total'], ['row', '% of row'], ['column', '% of column']].map(([k, l]) => `<option value="${k}"${k === (v.show || '') ? ' selected' : ''}>${l}</option>`).join('')}</select><button class="btn btn-ghost pv-del" title="Remove">×</button></div>`;
    const section = (kind, label, rowsHtml) => `<div class="form-row"><label>${label}</label><div class="ms-pv-list" data-list="${kind}">${rowsHtml}</div><button class="btn btn-ghost ms-pv-add" data-add="${kind}">+ Add</button></div>`;
    const m = this.modal(`<h3>Pivot table</h3>
      <div class="form-row"><label for="pvSrc">Data range</label><input id="pvSrc" value="${escH(spec.source)}" spellcheck="false"></div>
      ${section('rows', 'Rows', rowsSel.map((x) => groupRow('rows', x)).join(''))}
      ${section('cols', 'Columns', colsSel.map((x) => groupRow('cols', x)).join(''))}
      ${section('values', 'Values', vals.map(valueRow).join(''))}
      <div class="form-row"><label for="pvFilt">Filters <span class="ss-muted">(optional, e.g. 2=North|South)</span></label><input id="pvFilt" value="${escH(spec.filters || '')}" spellcheck="false"></div>
      <div class="modal-actions"><button class="btn btn-ghost" id="pvCancel">Cancel</button><button class="btn btn-primary" id="pvOk">${here ? 'Update' : 'Create'}</button></div>`);
    m.querySelector('.modal').classList.add('ms-pv');
    m.querySelector('#pvCancel').onclick = () => m.remove();
    m.addEventListener('click', (e) => {
      const add = e.target.closest('[data-add]'); if (add) { e.preventDefault(); const kind = add.dataset.add; m.querySelector(`[data-list="${kind}"]`).insertAdjacentHTML('beforeend', kind === 'values' ? valueRow({ fn: 'SUM', col: Math.min(heads.length, 2) }) : groupRow(kind, '1')); return; }
      const del = e.target.closest('.pv-del'); if (del) { e.preventDefault(); del.closest('.ms-pv-row').remove(); }
    });
    m.querySelector('#pvOk').onclick = () => {
      const read = (kind) => [...m.querySelectorAll(`[data-list="${kind}"] .ms-pv-row`)].map((row) => (row.querySelector('.pv-ord') ? row.querySelector('.pv-ord').value : '') + row.querySelector('.pv-col').value + (row.querySelector('.pv-date') && row.querySelector('.pv-date').value ? '@' + row.querySelector('.pv-date').value : ''));
      const values = [...m.querySelectorAll('[data-list="values"] .ms-pv-row')].map((row) => row.querySelector('.pv-fn').value + ':' + row.querySelector('.pv-col').value + (row.querySelector('.pv-show').value ? '%' + row.querySelector('.pv-show').value : ''));
      const next = { source: m.querySelector('#pvSrc').value.trim(), rows: read('rows').join(','), cols: read('cols').join(','), values: values.join(', '), filters: m.querySelector('#pvFilt').value.trim() };
      try { parsePivotSpec(next.rows, next.cols, next.values, next.filters); } catch (err) { toast(err.message); return; }
      if (!parseA1(next.source)) { toast('Use a data range like Sheet1!A1:D100'); return; }
      this.commitIfEditing(); this.pushUndo();
      if (!target) {
        const used = new Set(this.wb.sheets.map((x) => x.name)); let n = 1; while (used.has('Pivot Table ' + n)) n++;
        const ns = this.wb.addSheet('Pivot Table ' + n); target = { sid: ns.id, r: 0, c: 0 };
      }
      const ts = this.wb.sheets.find((x) => x.id === target.sid);
      ts.setRaw(target.r, target.c, writePivotFormula(next));
      this.wb.setActive(target.sid); this.active = { r: target.r, c: target.c }; this.anchor = { ...this.active }; this.selKind = 'cell';
      m.remove(); this.engine.recalcAll(); this.save(); this.render(); this.notifySheetListChange();
    };
  }
  /* ---------- Format -> Theme ---------- */
  openThemeEditor() {
    const th = themeOf(this.wb);
    const label = { TEXT: 'Text', BACKGROUND: 'Background', ACCENT1: 'Accent 1', ACCENT2: 'Accent 2', ACCENT3: 'Accent 3', ACCENT4: 'Accent 4', ACCENT5: 'Accent 5', ACCENT6: 'Accent 6', HYPERLINK: 'Link' };
    const m = this.modal(`<h3>Theme</h3>
      <div class="form-row"><label for="thFont">Font</label><input id="thFont" value="${escH(th.font)}" spellcheck="false"></div>
      <div class="ms-th-grid">${THEME_TYPES.map((k) => `<label class="ms-th-sw"><input type="color" data-th="${k}" value="${escH(th.colors[k])}"><span>${label[k]}</span></label>`).join('')}</div>
      <p class="ss-muted" style="font-size:12px;margin:6px 0 10px">Cells coloured with a theme colour, and charts, change with the theme.</p>
      <div class="modal-actions"><button class="btn btn-ghost" id="thReset">Reset to Standard</button><button class="btn btn-ghost" id="thCancel">Cancel</button><button class="btn btn-primary" id="thOk">Apply</button></div>`);
    m.querySelector('#thCancel').onclick = () => m.remove();
    const apply = (theme) => { this.pushUndo(); this.wb.theme = theme; m.remove(); this.save(); this.render(); };
    m.querySelector('#thReset').onclick = () => apply(null);
    m.querySelector('#thOk').onclick = () => {
      const colors = {}; m.querySelectorAll('[data-th]').forEach((i) => { colors[i.dataset.th] = i.value.toLowerCase(); });
      const font = m.querySelector('#thFont').value.trim() || STANDARD_THEME.font;
      const same = font === STANDARD_THEME.font && THEME_TYPES.every((k) => colors[k] === STANDARD_THEME.colors[k]);
      apply(same ? null : { name: 'Custom', font, colors });
    };
  }
  /* ---------- Format -> Alternating colors ---------- */
  applyAlternatingColors() {
    const sh = this.sheet(); let { r1, c1, r2, c2 } = this.rect();
    if (r1 === r2 && c1 === c2) { const ext = this.usedExtent(); r1 = 0; c1 = 0; r2 = Math.max(1, ext.r); c2 = Math.max(0, ext.c); }
    if ((sh.bandings || []).some((b) => !(b.range.r2 < r1 || b.range.r1 > r2 || b.range.c2 < c1 || b.range.c1 > c2))) { toast('This range already has alternating colours — remove them first'); return; }
    this.pushUndo();
    sh.bandings = [...(sh.bandings || []), { id: 'band' + Date.now().toString(36), range: { r1, c1, r2, c2 }, header: '#bdbdbd', first: '#ffffff', second: '#f3f3f3' }];
    this.save(); this.render(); toast('Alternating colours applied');
  }
  removeAlternatingColors() {
    const sh = this.sheet(); const { r, c } = this.active || { r: 0, c: 0 };
    const keep = (sh.bandings || []).filter((b) => !(r >= b.range.r1 && r <= b.range.r2 && c >= b.range.c1 && c <= b.range.c2));
    if (keep.length === (sh.bandings || []).length) { toast('No alternating colours here'); return; }
    this.pushUndo(); sh.bandings = keep; this.save(); this.render();
  }
  /* ---------- Data -> Group rows / columns (depth 1-8, like Sheets) ---------- */
  shiftGroup(axis, delta) {
    const sh = this.sheet(); const { r1, c1, r2, c2 } = this.rect();
    const key = axis === 'row' ? 'rowGroups' : 'colGroups';
    const [a, b] = axis === 'row' ? [r1, r2] : [c1, c2];
    const g = { ...(sh[key] || {}), depth: { ...((sh[key] && sh[key].depth) || {}) }, collapsed: [...((sh[key] && sh[key].collapsed) || [])] };
    let changed = false;
    for (let i = a; i <= b; i++) { const d = g.depth[i] || 0; const n = Math.min(8, Math.max(0, d + delta)); if (n !== d) { changed = true; if (n) g.depth[i] = n; else delete g.depth[i]; } }
    if (!changed) { toast(delta > 0 ? 'Groups can be at most 8 deep' : 'Nothing to ungroup here'); return; }
    this.pushUndo(); sh[key] = normalizeGroups(g); this.save(); this.render();
  }
  /** Collapse or expand the innermost group around the active cell's row (else column). */
  toggleGroupAt() {
    const sh = this.sheet(); const { r, c } = this.active || { r: 0, c: 0 };
    for (const [key, i] of [['rowGroups', r], ['colGroups', c]]) {
      const hit = groupsOf(sh[key]).filter((gr) => i >= gr.start && i <= gr.end).pop();
      if (!hit) continue;
      const id = hit.depth + ':' + hit.start; const set = new Set(sh[key].collapsed);
      if (set.has(id)) set.delete(id); else set.add(id);
      this.pushUndo(); sh[key] = { ...sh[key], depth: { ...sh[key].depth }, collapsed: [...set] }; this.save(); this.render(); return;
    }
    toast('No group here');
  }
  setAllGroups(collapse) {
    const sh = this.sheet(); this.pushUndo();
    for (const key of ['rowGroups', 'colGroups']) if (sh[key]) sh[key] = { ...sh[key], depth: { ...sh[key].depth }, collapsed: collapse ? groupsOf(sh[key]).map((g) => g.depth + ':' + g.start) : [] };
    this.save(); this.render();
  }
  pushExternalTx(tx) {
    if (!tx) return;
    this._closeTx();
    this.undoStack.push(tx);
    while (this.undoStack.length > MonoGrid.UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
    this._fontCache?.delete(this.sid());
    this._rebaseMeta();          // the step that was just handed over already covers what it changed
  }
  undo() { this._step(this.undoStack, this.redoStack); }
  redo() { this._step(this.redoStack, this.undoStack); }

  _step(from, to) {
    this._closeTx();
    if (!from.length) return;
    const tx = from.pop();
    if (!this._journal) this._journal = new UndoJournal();
    this._journal.begin(this.wb);
    setActiveJournal(this._journal);
    let back = null;
    try {
      applyInverse(this.wb, tx, (json) => new MonoSheet(json), this._journal);
      back = this._journal.commit(this.wb);
    } finally { setActiveJournal(null); }
    if (back) to.push(back);
    this._afterRestore(tx);
  }
  /** The cells an undo step touched, when cells are ALL it touched - no rows
      or columns moved, no sheet added or removed, no sheet setting or named
      range changed. Only then is recalculating just their dependents safe. */
  static cellsOnly(tx) {
    if (!tx || tx.parts || tx.struct.length || tx.removedSheets.length || tx.sheetsMoved || tx.namedMoved !== false || tx.meta.size) return null;
    const out = [];
    for (const key of tx.cells.keys()) { const bar = key.indexOf('|'), com = key.indexOf(',', bar); out.push({ sid: key.slice(0, bar), r: +key.slice(bar + 1, com), c: +key.slice(com + 1) }); }
    return out;
  }

  _afterRestore(tx) {
    // Recalculate in place rather than build a new Engine: a fresh one had no
    // custom-function resolver (Mono Scripts cells broke after every Ctrl+Z)
    // and dropped the IMPORTRANGE links and change subscribers the workspace
    // attached to this object. recalcAll() rebuilds graph, formulas and values.
    // An undo that only put cells back needs only their dependents: a full
    // pass made every Ctrl+Z take a second on a large workbook.
    const cells = MonoGrid.cellsOnly(tx);
    if (!cells || !this.engine.refreshCells(cells)) this.engine.recalcAll();
    this._fontCache = null;   // M8: sheets may have been replaced
    const sh = this.sheet();
    this.active = { r: clamp(this.active.r, 0, sh.rows - 1), c: clamp(this.active.c, 0, sh.cols - 1) };
    this.anchor = { ...this.active };
    this.editing = false;
    this._rebaseMeta();          // an undo or redo is recorded already: its changes are not a new step
    this.save(); this.render();
  }

  restore(tx) {
    if (!tx) return;
    applyInverse(this.wb, tx, (json) => new MonoSheet(json));
    this._afterRestore();
  }

  /* ---------- sheets / tabs ---------- */
  onTab(id) {
    if (this.editing && id !== this.sid()) { const text = this.fx.value; this.crossSheet = true; this.wb.setActive(id); this.render(); this.editing = true; this.fx.value = text; this.fx.focus(); this.ac.hide(); this.notifySheetListChange(); return; }
    this.commitIfEditing(); this.wb.setActive(id); this.active = { r: 0, c: 0 }; this.anchor = { r: 0, c: 0 }; this.selKind = 'cell'; this.save(); this.render(); this.notifySheetListChange();
  }
  // U3: sidebar's sheet list needs to know whenever the sheet *list itself*
  // changes (switch/add/rename/duplicate/delete) — not on every cell edit,
  // which would be wasteful. Kept separate from onChange/save.
  notifySheetListChange() { if (this.onSheetListChange) this.onSheetListChange(); }
  addSheet() { if (this.guardEdit()) return; this.commitIfEditing(); this.pushUndo(); this.wb.addSheet(); this.active = { r: 0, c: 0 }; this.anchor = { r: 0, c: 0 }; this.selKind = 'cell'; this.engine.recalcAll(); this.save(); this.render(); this.notifySheetListChange(); }
  // U3: shared by the tab-strip dblclick AND the sidebar row-menu "Rename" —
  // one rename implementation instead of two.
  renameSheetPrompt(id) {
    if (this.guardEdit()) return;
    const sh = this.wb.sheets.find((s) => s.id === id); if (!sh) return;
    const name = prompt('Rename sheet', sh.name);
    if (name && name.trim()) { this.pushUndo(); this.wb.renameSheet(id, name.trim()); this.engine.recalcAll(); this.save(); this.render(); this.notifySheetListChange(); }
  }
  duplicateSheet(id) {
    if (this.guardEdit()) return;
    const sh = this.wb.sheets.find((s) => s.id === id); if (!sh) return;
    this.commitIfEditing(); this.pushUndo();
    const json = sh.toJSON(); delete json.id;
    const used = new Set(this.wb.sheets.map((s) => s.name)); let n = sh.name + ' copy', i = 2;
    while (used.has(n)) n = sh.name + ' copy ' + (i++);
    json.name = n;
    const clone = new (Object.getPrototypeOf(sh)).constructor(json);
    this.wb.sheets.push(clone); this.wb.activeSheetId = clone.id;
    this.active = { r: 0, c: 0 }; this.anchor = { r: 0, c: 0 }; this.selKind = 'cell';
    this.engine.recalcAll(); this.save(); this.render(); this.notifySheetListChange();
  }
  deleteSheetPrompt(id) {
    if (this.access && !this.access.isOwner) { toast('Only the owner can delete sheets.'); return; }
    const sh = this.wb.sheets.find((s) => s.id === id); if (!sh) return;
    if (this.wb.sheets.length <= 1) { toast('A workbook needs at least one sheet'); return; }
    if (!confirm(`Delete sheet "${sh.name}"? This can't be undone once you leave this session.`)) return;
    this.pushUndo(); this.wb.removeSheet(id);
    this.active = { r: 0, c: 0 }; this.anchor = { r: 0, c: 0 }; this.selKind = 'cell';
    this.engine.recalcAll(); this.save(); this.render(); this.notifySheetListChange();
  }

  /* ---------- misc ---------- */
  exportCSV() {
    const sh = this.sheet(); const sid = sh.id; const esc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = []; for (let r = 0; r < sh.rows; r++) { const row = []; for (let c = 0; c < sh.cols; c++) row.push(esc(this.engine.getDisplay(sid, r, c))); lines.push(row.join(',')); }
    while (lines.length && lines[lines.length - 1].replace(/,/g, '') === '') lines.pop();
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${sh.name}.csv`; a.click(); URL.revokeObjectURL(a.href);
  }
  /* ---------- Phase 3: formatting + data tools ---------- */
  cellStyleAttr(sid, r, c, stPre) {
    const sh = this.sheet(); const st0 = stPre || sh.getStyle(r, c);
    const cfs = sh.conditionalFormats; const hasCf = !!(cfs && cfs.length);
    // H9 fast path (performance_resolution_report.md): the overwhelmingly
    // common cell has no style on a sheet with no conditional formats —
    // skip cf evaluation and string building entirely.
    const band = sh.bandings && sh.bandings.length ? bandFill(sh.bandings, r, c) : null;
    if (!hasCf && !band && (!st0 || Object.keys(st0).length === 0)) return '';
    const st = st0 || {};
    const cf = hasCf ? (cfStyleFor(this.engine.getValue(sid, r, c), cfs, r, c, (f, rr, cc, rule) => this._cfEval(sid, rr, cc, f, rule)) || {}) : {};
    const p = [];
    if (cf.bold || st.b) p.push('font-weight:700');
    if (st.i || cf.italic) p.push('font-style:italic');
    const dec = []; if (st.u || cf.underline) dec.push('underline'); if (st.s || cf.strike) dec.push('line-through'); if (dec.length) p.push('text-decoration:' + dec.join(' '));
    // `st.fc` and the l|c|r / t|m|b initials are what the xlsx importer used
    // to write. Nothing ever rendered them: this read st.fg, and 'c' produced
    // "text-align:c", which is invalid CSS and silently dropped. The importer
    // now writes fg and full words; these fallbacks heal workbooks already
    // saved from an earlier import, which is every xlsx opened until now.
    const fg = resolveColor(this.wb, cf.fg || st.fg || st.fc); if (fg) p.push('color:' + fg);
    const bg = resolveColor(this.wb, cf.bg || st.bg || band); if (bg) p.push('background:' + bg);
    if (st.ha) p.push('text-align:' + (HA[st.ha] || st.ha));
    if (st.fs) p.push('font-size:' + st.fs + 'px');
    if (st.ff) { const _ff = st.ff; p.push('font-family:' + ((!_ff.startsWith("'") && !_ff.startsWith('"') && _ff.includes(' ')) ? "'" + _ff + "'" : _ff)); }
    if (st.va) p.push('vertical-align:' + (VA[st.va] || st.va));
    // Format → Wrapping [overflow(default) / wrap / clip]. Legacy boolean
    // `st.wrap` (pre-parity) is treated as an alias for 'wrap'.
    const ws = st.ws || (st.wrap ? 'wrap' : 'overflow');
    if (ws === 'wrap') p.push('white-space:normal;overflow-wrap:anywhere');
    else if (ws === 'clip') p.push('white-space:nowrap;overflow:hidden;text-overflow:clip');
    if (st.bd === 'all') {
      p.push('box-shadow:inset 0 0 0 1px var(--ink-faint)');
    } else if (st.bd && typeof st.bd === 'object') {
      // Per-side border object: { t, b, l, r } each { style, color, w? }.
      // Fast path: all-solid borders render as inset box-shadows (no extra DOM,
      // avoids border-collapse conflicts). Dashed/dotted/double lines, corner
      // radius and glow need real CSS borders → rendered by an absolutely
      // positioned overlay <i class="ms-bd-ov"> injected in the cell (see
      // borderOverlayHtml), because box-shadow cannot draw non-solid lines.
      if (this.bdNeedsOverlay(st)) {
        p.push('position:relative');
      } else {
        const shadows = [];
        const side = (s, dx, dy) => { const n = this.bdSide(s); if (!n) return; shadows.push(`inset ${dx * n.w}px ${dy * n.w}px 0 0 ${n.col}`); };
        side(st.bd.t, 0, 1); side(st.bd.b, 0, -1); side(st.bd.l, 1, 0); side(st.bd.r, -1, 0);
        if (shadows.length) p.push('box-shadow:' + shadows.join(','));
      }
      if (st.bdr) { const r = st.bdr; p.push(`border-radius:${r.tl || 0}px ${r.tr || 0}px ${r.br || 0}px ${r.bl || 0}px`); }
      if (st.bdg) p.push('--ms-bdg:' + (typeof st.bdg === 'string' ? st.bdg : '#C6A366'));
    }
    return p.join(';');
  }
  // Normalize a border side to { sty, col, w }. Legacy style names
  // (thin/medium/thick) map to solid with widths 1/2/3px; new sides carry an
  // explicit px width in `w` (0.5–6) and style solid/dashed/dotted/double.
  bdSide(s) {
    if (!s) return null;
    const legacy = { thin: 1, medium: 2, thick: 3 };
    let sty = s.style || 'solid'; let w = s.w;
    if (legacy[sty]) { if (w == null) w = legacy[sty]; sty = 'solid'; }
    if (w == null) w = sty === 'double' ? 3 : 1;
    return { sty, col: s.color || '#000', w: Math.max(0.5, Math.min(6, +w || 1)) };
  }
  bdNeedsOverlay(st) {
    if (!st) return false;
    if (st.bdr || st.bdg) return !!(st.bd && typeof st.bd === 'object');
    const bd = st.bd; if (!bd || typeof bd !== 'object') return false;
    for (const k of ['t', 'b', 'l', 'r']) { const s = bd[k]; if (s && s.style && s.style !== 'solid' && s.style !== 'thin' && s.style !== 'medium' && s.style !== 'thick') return true; }
    return false;
  }
  // Overlay element for cells whose borders can't be drawn with box-shadow.
  // Zero layout impact: absolutely positioned, pointer-events:none. Double
  // lines get a wider effective stroke so both lines stay visible at 30px rows.
  borderOverlayHtml(st) {
    if (!this.bdNeedsOverlay(st)) return '';
    const s = [];
    const side = (k, name) => { const n = this.bdSide(st.bd[k]); if (!n) return; const w = n.sty === 'double' ? Math.max(3, n.w * 1.6) : n.w; s.push(`border-${name}:${w}px ${n.sty} ${n.col}`); };
    side('t', 'top'); side('b', 'bottom'); side('l', 'left'); side('r', 'right');
    if (st.bdr) { const r = st.bdr; s.push(`border-radius:${r.tl || 0}px ${r.tr || 0}px ${r.br || 0}px ${r.bl || 0}px`); }
    return `<i class="ms-bd-ov" style="${s.join(';')}"></i>`;
  }
  forEachSel(fn) { const { r1, c1, r2, c2 } = this.rect(); for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) fn(r, c); }
  applyStyle(patch) { this.pushUndo(); const sh = this.sheet(); this.forEachSel((r, c) => sh.setStyle(r, c, patch)); this.save(); this.render(); }
  toggleStyle(key) { const cur = this.sheet().getStyle(this.active.r, this.active.c) || {}; this.applyStyle({ [key]: cur[key] ? false : 1 }); }
  setAlign(a) { const cur = this.sheet().getStyle(this.active.r, this.active.c) || {}; this.applyStyle({ ha: cur.ha === a ? false : a }); }
  toggleWrap() { const cur = this.sheet().getStyle(this.active.r, this.active.c) || {}; this.applyStyle({ wrap: cur.wrap ? false : 1 }); }
  setBorders(kind) { this.applyStyle({ bd: kind === 'none' ? false : kind }); }
  applyColor(kind, color) { this.applyStyle(kind === 'fg' ? { fg: color || false } : { bg: color || false }); }
  setNumberFormat(nf) { this.pushUndo(); const sh = this.sheet(); this.forEachSel((r, c) => sh.setFormat(r, c, nf === 'auto' ? null : nf)); this.save(); this.render(); }
  decimals(delta) { this.pushUndo(); const sh = this.sheet(); this.forEachSel((r, c) => sh.setFormat(r, c, withDecimals(sh.getFormat(r, c), delta))); this.save(); this.render(); }
  openColorPalette(kind, anchor) {
    document.getElementById('msPal')?.remove();
    const colors = ['#1B1A17', '#6C685D', '#CF4F33', '#E0892F', '#D4A76A', '#B8944F', '#4F9D69', '#5E7FA6', '#A98EC0', '#FFFFFF', '#F4F1E9', '#FBEFCB', '#E4F0E6', '#E6ECF3', '#F8E2DB'];
    const el = document.createElement('div'); el.className = 'ms-pal'; el.id = 'msPal';
    el.innerHTML = `<div class="ms-pal-grid">${colors.map((c) => `<button class="ms-sw" style="background:${c}" data-col="${c}"></button>`).join('')}</div><div class="ms-pal-row"><label>Custom <input type="color" id="msPalCustom"></label><button class="ms-pal-reset">Reset</button></div>`;
    document.body.appendChild(el);
    const rect = anchor ? anchor.getBoundingClientRect() : { left: 200, bottom: 120 };
    el.style.left = Math.min(rect.left, innerWidth - el.offsetWidth - 6) + 'px'; el.style.top = (rect.bottom + 4) + 'px';
    el.querySelectorAll('.ms-sw').forEach((b) => b.addEventListener('click', () => { this.applyColor(kind, b.dataset.col); el.remove(); }));
    el.querySelector('#msPalCustom').addEventListener('input', (e) => this.applyColor(kind, e.target.value));
    el.querySelector('.ms-pal-reset').addEventListener('click', () => { this.applyColor(kind, null); el.remove(); });
    setTimeout(() => document.addEventListener('mousedown', function h(ev) { if (!el.contains(ev.target)) { el.remove(); document.removeEventListener('mousedown', h); } }), 0);
  }
  sortSel(dir) {
    this.pushUndo(); const { r1, c1, r2, c2 } = this.rect(); const sid = this.sid(); const sh = this.sheet();
    const keyCol = (this.active.c >= c1 && this.active.c <= c2) ? this.active.c : c1;
    const rows = [];
    for (let r = r1; r <= r2; r++) { const o = { k: this.engine.getValue(sid, r, keyCol), cells: {} }; for (let c = c1; c <= c2; c++) o.cells[c] = sh.getCellObj(r, c); rows.push(o); }
    rows.sort((a, b) => { const x = a.k, y = b.k; let cmp; if (typeof x === 'number' && typeof y === 'number') cmp = x - y; else cmp = String(x ?? '').toLowerCase() < String(y ?? '').toLowerCase() ? -1 : (String(x ?? '') > String(y ?? '') ? 1 : 0); return dir === 'desc' ? -cmp : cmp; });
    for (let i = 0; i < rows.length; i++) for (let c = c1; c <= c2; c++) sh.setCellObj(r1 + i, c, rows[i].cells[c]);
    this.engine.recalcAll(); this.save(); this.render();
  }
  modal(html) { const back = document.createElement('div'); back.className = 'modal-backdrop'; back.innerHTML = `<div class="modal">${html}</div>`; document.body.appendChild(back); back.addEventListener('mousedown', (e) => { if (e.target === back) back.remove(); }); return back; }
  /* ---------- Find & replace ----------
     One panel, not two. Ctrl+F opens a Sheets-style bar over the top-right of
     the grid and the three-dot button EXPANDS it downwards into the replace
     controls. It used to open a modal, which was the wrong shape: the modal
     dimmed and covered the very cells you were replacing in, and its options
     could not be read at the same time as the data they act on.

     The bar's state lives on this._find rather than in the closures below,
     because a cross-sheet jump ("Search: all sheets") and a replace both call
     render(), which rebuilds the host and takes the bar's DOM with it.
     openFindBar() then rebuilds the bar exactly as it was, and every handler
     writes straight into this._find so nothing depends on a node surviving. */
  openFindBar(opts = {}) {
    const host = this.host.querySelector('.ms');
    if (!host || !this.scrollEl) return;
    const f = this._find || (this._find = { q: '', repl: '', o: { scope: 'sheet', range: '' }, hits: [], idx: -1, key: null, open: false, on: false });
    if (opts.expand) f.open = true;
    f.on = true;
    const was = host.querySelector('#msFindBar');
    // A second Ctrl+F selects what is already there rather than stacking bars.
    if (was && !opts.expand && !opts.rebuild) { const i = was.querySelector('#fbQ'); i.focus(); i.select(); return; }
    if (was) was.remove();
    const o = f.o;
    const chk = (id, label, on) => `<label class="ms-fb-chk"><input type="checkbox" id="${id}"${on ? ' checked' : ''}><span>${label}</span></label>`;
    const opt = (v, label) => `<option value="${v}"${o.scope === v ? ' selected' : ''}>${label}</option>`;
    const bar = document.createElement('div');
    bar.id = 'msFindBar'; bar.className = 'ms-findbar' + (f.open ? ' open' : '');
    bar.innerHTML = `<div class="ms-fb-row">`
      + `<input id="fbQ" placeholder="Find in sheet" spellcheck="false" autocomplete="off" aria-label="Find in sheet" value="${escH(f.q)}">`
      + `<span class="ms-fb-stat" id="fbStat"></span>`
      + `<button class="ms-fb-btn ms-fb-up" id="fbPrev" title="Previous match (Shift+Enter)" aria-label="Previous match">${icon('chevron-down', { size: 14 })}</button>`
      + `<button class="ms-fb-btn" id="fbNext" title="Next match (Enter)" aria-label="Next match">${icon('chevron-down', { size: 14 })}</button>`
      + `<button class="ms-fb-btn ms-fb-more" id="fbMore" title="More options" aria-label="More options" aria-expanded="${f.open}">${icon('more-horizontal', { size: 14 })}</button>`
      + `<button class="ms-fb-btn" id="fbClose" title="Close (Esc)" aria-label="Close find">${icon('x', { size: 13 })}</button>`
      + `</div>`
      + `<div class="ms-fb-panel"${f.open ? '' : ' hidden'}>`
      + `<div class="ms-fb-field"><label for="fbRepl">Replace with</label><input id="fbRepl" spellcheck="false" autocomplete="off" value="${escH(f.repl)}"></div>`
      + `<div class="ms-fb-field"><label for="fbScope">Search</label><select id="fbScope">${opt('all', 'All sheets')}${opt('sheet', 'This sheet')}${opt('range', 'Specific range')}</select></div>`
      + `<div class="ms-fb-field" id="fbRangeRow"${o.scope === 'range' ? '' : ' hidden'}><label for="fbRange">Range</label><input id="fbRange" placeholder="e.g. Sheet1!A1:D100" spellcheck="false" value="${escH(o.range || '')}"></div>`
      + chk('fbCase', 'Match case', o.matchCase)
      + chk('fbEntire', 'Match entire cell contents', o.entire)
      + chk('fbRegex', 'Search using regular expressions', o.regex)
      + chk('fbFormulae', 'Also search within formulae', o.formulae)
      + chk('fbLinks', 'Also search within links', o.links)
      + `<div class="ms-fb-actions"><button class="btn btn-ghost" id="fbFind">Find</button><button class="btn btn-ghost" id="fbRep">Replace</button><button class="btn btn-ghost" id="fbRepAll">Replace all</button><button class="btn btn-primary" id="fbDone">Done</button></div>`
      + `</div>`;
    host.appendChild(bar);
    bar.style.top = (this.scrollEl.offsetTop + 8) + 'px';
    const $ = (id) => bar.querySelector('#' + id);
    const qEl = $('fbQ');
    // Rescan only when the query or an option actually changed - the hit list
    // is what the count, the highlights and the stepping all read from.
    const sync = () => {
      const key = this.findKey(f);
      if (key === f.key) return;
      f.key = key; f.hits = this.findAll(f.q, f.o); f.idx = -1; this._findPaint();
    };
    const step = (dir) => {
      sync();
      if (f.hits.length) { f.idx = this.findFrom(f.hits, dir, f.idx); this._findGo(f.hits[f.idx]); }
      this._findStat();
    };
    const close = () => { bar.remove(); f.hits = []; f.idx = -1; f.key = null; f.open = false; f.on = false; this._findHits = null; this.applySelection({ scroll: false }); this.focusGrid(); };
    // Searching as you type is a full scan whenever nothing matches -
    // ~110,000 getDisplay calls on a 3,600 x 31 sheet, and more again across
    // every sheet. Debounced so holding a key down cannot queue one scan per
    // character.
    let t = 0;
    qEl.addEventListener('input', () => { f.q = qEl.value; clearTimeout(t); t = setTimeout(() => step(1), 150); });
    bar.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); clearTimeout(t); step(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); qEl.select(); }
    });
    $('fbRepl').addEventListener('input', (e) => { f.repl = e.target.value; });
    // An option change re-runs the search but does NOT jump the cursor -
    // ticking "Match case" to narrow a result set should not move you.
    const reread = () => { sync(); this._findStat(); };
    $('fbScope').addEventListener('change', (e) => { o.scope = e.target.value; $('fbRangeRow').hidden = o.scope !== 'range'; reread(); });
    $('fbRange').addEventListener('input', (e) => { o.range = e.target.value; clearTimeout(t); t = setTimeout(reread, 150); });
    for (const [id, k] of [['fbCase', 'matchCase'], ['fbEntire', 'entire'], ['fbRegex', 'regex'], ['fbFormulae', 'formulae'], ['fbLinks', 'links']])
      $(id).addEventListener('change', (e) => { o[k] = e.target.checked; reread(); });
    $('fbNext').onclick = () => step(1);
    $('fbPrev').onclick = () => step(-1);
    $('fbFind').onclick = () => step(1);
    $('fbClose').onclick = close;
    $('fbDone').onclick = close;
    $('fbMore').onclick = () => { f.open = !f.open; this.openFindBar({ rebuild: true }); };
    $('fbRep').onclick = () => {
      sync();
      if (!f.hits.length) return this._findStat();
      if (f.idx < 0) return step(1);                  // nothing is current yet - go there first
      const n = this.replaceHits([f.hits[f.idx]], f);
      f.key = null; step(1);                          // the sheet changed under us
      toast(n ? 'Replaced 1' : 'Nothing to replace in that cell');
    };
    $('fbRepAll').onclick = () => {
      sync();
      const n = this.replaceHits(f.hits, f);
      f.key = null; sync(); this._findStat();
      toast(n ? `Replaced in ${n} cell${n === 1 ? '' : 's'}` : 'Nothing to replace');
    };
    sync();                 // the sheet may have changed under a "this sheet" search
    this._findPaint();      // the wash is per-sheet, so repaint it for this one
    this._findStat();
    if (opts.focus !== false) { qEl.focus(); qEl.setSelectionRange(f.q.length, f.q.length); }
  }
  _findStat() {
    const el = this.host?.querySelector('#fbStat'), f = this._find;
    if (!el || !f) return;
    // idx < 0 means the list was just rebuilt (an option changed) and the
    // cursor is not on a match yet - say how many there are rather than
    // claiming you are on the first one.
    el.textContent = !f.q ? '' : !f.hits.length ? (this._findBad ? 'Bad pattern' : 'No results')
      : f.idx < 0 ? `${f.hits.length} found` : `${f.idx + 1} of ${f.hits.length}`;
  }
  /** The sheet changed under an open search (a row deleted, a cell retyped,
      an undo): scan again so the wash and the count describe what is there
      now and not where the matches used to be. Runs at the end of the current
      task - before the browser paints, so nothing stale is ever shown - and
      once however many saves that task made. */
  _findStale() {
    const f = this._find; if (!f || !f.on || !f.q || this._findQueued) return;
    this._findQueued = true;
    queueMicrotask(() => {
      this._findQueued = false;
      if (this.destroyed || !f.on) return;
      const at = f.hits[f.idx];
      f.key = this.findKey(f); f.hits = this.findAll(f.q, f.o);
      f.idx = at ? f.hits.findIndex((h) => h.sid === at.sid && h.r === at.r && h.c === at.c) : -1;
      this._findPaint(); this._findStat();
    });
  }
  /** What the current hit list was scanned from, so a rebuild knows whether to
      scan again. The sheet counts only when the scope is "this sheet": switch
      sheets and the same query is a different search, while an all-sheets or
      specific-range search is unaffected by which sheet you are looking at. */
  findKey(f) {
    return f.q + '\u0000' + JSON.stringify(f.o) + '\u0000' + (f.o.scope === 'sheet' ? this.sid() : '');
  }
  /** Repaint the match wash for whichever sheet is showing. */
  _findPaint() {
    const f = this._find;
    if (!f || !f.hits.length) this._findHits = null;
    else {
      const sid = this.sid(), cols = this.sheet().cols, set = new Set();
      for (const h of f.hits) if (h.sid === sid) set.add(h.r * cols + h.c);
      this._findHits = set;
    }
    this.applySelection({ scroll: false });
  }
  /** Go to a hit, switching sheets (and rebuilding the bar render() ate) if needed. */
  _findGo(h) {
    if (!h) return;
    if (h.sid !== this.sid()) { this.wb.setActive(h.sid); this.save(); this.render(); this.notifySheetListChange(); }
    this.select(h.r, h.c);
  }
  /** The query as a predicate. null means the user's regex does not compile. */
  _findTest(q, o) {
    const body = o.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let rx; try { rx = new RegExp(o.entire ? `^(?:${body})$` : body, o.matchCase ? '' : 'i'); } catch { return null; }
    return (s) => rx.test(s);
  }
  /** Which cells the search covers: one sheet, every sheet, or one range. */
  _findScopes(o) {
    if (o.scope === 'range') { const sp = this.parseRangeSpec(o.range || ''); return sp ? [sp] : []; }
    const sheets = o.scope === 'all' ? this.wb.sheets : [this.sheet()];
    return sheets.map((sh) => ({ sid: sh.id, r1: 0, c1: 0, r2: sh.rows - 1, c2: sh.cols - 1 }));
  }
  /** Every matching cell as {sid,r,c}, in scan order. A miss costs a full scan
      either way, so scanning once and keeping the list is cheaper than walking
      from the cursor each time - and it is what gives the bar its "3 of 124"
      count and its highlights for free. */
  findAll(q, o = {}) {
    const hits = []; this._findBad = false;
    if (!q) return hits;
    const test = this._findTest(q, o);
    if (!test) { this._findBad = true; return hits; }
    const wantRaw = !!(o.formulae || o.links);
    for (const { sid, r1, c1, r2, c2 } of this._findScopes(o)) {
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
        const d = this.engine.getDisplay(sid, r, c);
        let hit = d != null && d !== '' && test(String(d));
        if (!hit && wantRaw) {
          const raw = this.engine.getRaw(sid, r, c);
          if (raw) {
            if (o.formulae) hit = test(String(raw));
            if (!hit && o.links) { const u = this.hyperlinkUrlFor(raw); hit = !!u && test(u); }
          }
        }
        if (hit) hits.push({ sid, r, c });
      }
    }
    return hits;
  }
  /** Which hit dir takes you to. From the cursor on a fresh scan (idx < 0),
      otherwise one step on from idx; both wrap. The cursor comparison is
      sheet-then-row-then-column so "all sheets" walks in scan order. */
  findFrom(hits, dir, idx = -1) {
    const n = hits.length; if (!n) return -1;
    if (idx >= 0) return ((idx + dir) % n + n) % n;
    const order = new Map(this.wb.sheets.map((s, i) => [s.id, i]));
    const here = order.get(this.sid()) || 0, { r, c } = this.active;
    const cmp = (h) => ((order.get(h.sid) || 0) - here) || (h.r - r) || (h.c - c);
    if (dir > 0) { const i = hits.findIndex((h) => cmp(h) > 0); return i < 0 ? 0 : i; }
    let i = n - 1; while (i >= 0 && cmp(hits[i]) >= 0) i--;
    return i < 0 ? n - 1 : i;
  }
  /** The replaced text for one cell, or the original when nothing matches. */
  replacedText(s, f) {
    const { q, repl, o } = f;
    if (o.entire) { const test = this._findTest(q, o); return test && test(s) ? repl : s; }
    const body = o.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let rx; try { rx = new RegExp(body, o.matchCase ? 'g' : 'gi'); } catch { return s; }
    return s.replace(rx, repl);
  }
  /** Replace in the given hits. Returns the number of cells changed. */
  replaceHits(hits, f) {
    const edits = new Map();
    for (const h of hits) {
      const raw = this.engine.getRaw(h.sid, h.r, h.c);
      if (raw == null || raw === '') continue;
      // A formula whose RESULT matched is not a text match: leave it alone
      // unless the user asked to search within formulae.
      if (!f.o.formulae && String(raw)[0] === '=') continue;
      const next = this.replacedText(String(raw), f);
      if (next === String(raw)) continue;
      if (!edits.has(h.sid)) edits.set(h.sid, []);
      edits.get(h.sid).push({ r: h.r, c: h.c, raw: next });
    }
    if (!edits.size) return 0;
    let n = 0;
    this.pushUndo();
    for (const [sid, list] of edits) { this.engine.setCellsBatch(sid, list); n += list.length; }
    this.save(); this.render();
    return n;
  }
  openNamedRanges() {
    const { r1, c1, r2, c2 } = this.rect(); const sel = addrToA1(r1, c1) + (r1 === r2 && c1 === c2 ? '' : ':' + addrToA1(r2, c2));
    const list = Object.entries(this.wb.namedRanges);
    const m = this.modal(`<h3>Named ranges</h3><div class="form-row"><label>Name</label><input id="nrName" placeholder="e.g. sales"></div><div class="form-row"><label>Range</label><input id="nrRange" value="${this.sheet().name}!${sel}"></div><div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-primary" id="nrAdd">Add / update</button></div><div class="form-row"><label>Existing</label><div id="nrList">${list.length ? list.map(([k, v]) => `<div class="ms-nr-item"><span class="mono">${k}</span><button data-del="${k}" class="xmini">${icon('x', { size: 11 })}</button></div>`).join('') : '<span class="muted">none</span>'}</div></div><div class="modal-actions"><button class="btn btn-ghost" id="nrClose">Close</button></div>`);
    m.querySelector('#nrClose').onclick = () => m.remove();
    m.querySelector('#nrAdd').onclick = () => { const name = m.querySelector('#nrName').value.trim(); if (!name) return; const spec = this.parseRangeSpec(m.querySelector('#nrRange').value); if (!spec) return toast('Bad range'); this.pushUndo(); this.wb.addNamedRange(name, spec); this.engine.recalcAll(); this.save(); m.remove(); this.render(); };
    m.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => { this.pushUndo(); this.wb.removeNamedRange(b.dataset.del); this.engine.recalcAll(); this.save(); m.remove(); this.render(); this.openNamedRanges(); });
  }
  parseRangeSpec(text) {
    let s = String(text).trim(); let sid = this.sid(); const bang = s.indexOf('!'); if (bang >= 0) { const nm = s.slice(0, bang).replace(/^'|'$/g, ''); const sh = this.wb.sheets.find((x) => x.name.toLowerCase() === nm.toLowerCase()); if (sh) sid = sh.id; s = s.slice(bang + 1); }
    const parts = s.split(':'); const A = /([A-Za-z]+)(\d+)/.exec(parts[0]); if (!A) return null;
    const col = (L) => { let n = 0; for (const ch of L.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
    let r1 = +A[2] - 1, c1 = col(A[1]), r2 = r1, c2 = c1;
    if (parts[1]) { const B = /([A-Za-z]+)(\d+)/.exec(parts[1]); if (B) { r2 = +B[2] - 1; c2 = col(B[1]); } }
    return { sid, r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
  }
  openCondFormat() {
    const { r1, c1, r2, c2 } = this.rect();
    const m = this.modal(`<h3>Conditional formatting</h3><div class="form-row"><label>For ${addrToA1(r1, c1)}:${addrToA1(r2, c2)}, format when cell is</label><select id="cfOp"><option value="gt">greater than</option><option value="lt">less than</option><option value="gte">&ge;</option><option value="lte">&le;</option><option value="between">between</option><option value="eq">equal to</option><option value="contains">text contains</option><option value="notEmpty">not empty</option></select></div><div class="form-row" id="cfVals"><input id="cfV1" placeholder="value"><input id="cfV2" placeholder="and" style="display:none"></div><div class="form-row"><label>Format</label><select id="cfStyle"><option value="g">Green fill</option><option value="r">Red fill</option><option value="a">Amber fill</option><option value="bo">Bold red text</option></select></div><div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-primary" id="cfAdd">Add rule</button></div><div class="form-row"><label>Rules on this sheet</label><div id="cfList">${this.sheet().conditionalFormats.map((rl, i) => `<div class="ms-nr-item"><span class="muted">${rl.cond ? rl.cond.op + ' ' + (rl.cond.v1 ?? '') : (rl.type || 'imported rule')}</span><button data-del="${i}" class="xmini">${icon('x', { size: 11 })}</button></div>`).join('') || '<span class="muted">none</span>'}</div></div><div class="modal-actions"><button class="btn btn-ghost" id="cfClose">Close</button></div>`);
    const op = m.querySelector('#cfOp'); op.onchange = () => { m.querySelector('#cfV2').style.display = op.value === 'between' ? '' : 'none'; m.querySelector('#cfV1').style.display = op.value === 'notEmpty' ? 'none' : ''; };
    m.querySelector('#cfClose').onclick = () => m.remove();
    const styles = { g: { bg: '#E4F0E6' }, r: { bg: '#F8E2DB' }, a: { bg: '#FBEAD3' }, bo: { fg: '#CF4F33', bold: 1 } };
    m.querySelector('#cfAdd').onclick = () => { const rule = { range: { r1, c1, r2, c2 }, cond: { op: op.value, v1: m.querySelector('#cfV1').value, v2: m.querySelector('#cfV2').value }, style: styles[m.querySelector('#cfStyle').value] }; this.pushUndo(); this.sheet().conditionalFormats.push(rule); this.save(); m.remove(); this.render(); };
    m.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => { this.pushUndo(); this.sheet().conditionalFormats.splice(+b.dataset.del, 1); this.save(); m.remove(); this.render(); this.openCondFormat(); });
  }
  command(cmd) {
    if (this.access && !this.access.canEdit && !MonoGrid.RO_COMMANDS.has(cmd)) { this.guardEdit(); return; }
    if (this.scripts && this.scripts.recording && MonoGrid.RECORDABLE[cmd]) this.scripts.record({ code: MonoGrid.RECORDABLE[cmd](this) });
    if (this.editing && cmd !== 'copy') this.commitEdit();
    switch (cmd) {
      case 'bold': return this.toggleStyle('b');
      case 'italic': return this.toggleStyle('i');
      case 'underline': return this.toggleStyle('u');
      case 'strike': return this.toggleStyle('s');
      case 'alignL': return this.setAlign('left');
      case 'alignC': return this.setAlign('center');
      case 'alignR': return this.setAlign('right');
      case 'wrap': return this.toggleWrap();
      case 'borderAll':    return this.applyBorderPreset('all',    'thin', '#000000');
      case 'borderNone':   return this.applyBorderPreset('none',   'thin', '#000000');
      case 'borderOuter':  return this.applyBorderPreset('outer',  'thin', '#000000');
      case 'borderInner':  return this.applyBorderPreset('inner',  'thin', '#000000');
      case 'borderTop':    return this.applyBorderPreset('top',    'thin', '#000000');
      case 'borderBottom': return this.applyBorderPreset('bottom', 'thin', '#000000');
      case 'borderLeft':   return this.applyBorderPreset('left',   'thin', '#000000');
      case 'borderRight':  return this.applyBorderPreset('right',  'thin', '#000000');
      case 'borders':      return this.openBorderPicker(this.host.querySelector('[data-cmd="borders"]'));
      case 'textColor': return this.openColorPalette('fg', this.host.querySelector('[data-cmd="textColor"]'));
      case 'fillColor': return this.openColorPalette('bg', this.host.querySelector('[data-cmd="fillColor"]'));
      case 'nfAuto': return this.setNumberFormat('auto');
      case 'nfNumber': return this.setNumberFormat('number');
      case 'nfPercent': return this.setNumberFormat('percent');
      case 'nfCurrency': return this.setNumberFormat('currency');
      case 'nfDate': return this.setNumberFormat('date');
      case 'nfTime': return this.setNumberFormat('time');
      case 'nfScientific': return this.setNumberFormat('scientific');
      case 'decInc': return this.decimals(1);
      case 'decDec': return this.decimals(-1);
      case 'sortAsc': return this.sortSel('asc');
      case 'sortDesc': return this.sortSel('desc');
      case 'named': return this.openNamedRanges();
      case 'find': return this.openFindBar({ expand: true });
      case 'cond': return this.openCondFormat();
      case 'useInDashboard': return this.onUseInDashboard && this.onUseInDashboard();
      case 'createFilter': return this.createFilter();
      case 'removeFilter': return this.removeFilter();
      case 'condBar': return this.openDataBar();
      case 'condScale': return this.openCondScale();
      case 'alternatingColors': return this.applyAlternatingColors();
      case 'insertSheetChart': return this.insertSheetChart();
      case 'insertSheetImage': return this.insertSheetImage();
      case 'pivotTable': return this.openPivotEditor();
      case 'addSlicer': return this.addSlicer();
      case 'theme': return this.openThemeEditor();
      case 'removeAlternatingColors': return this.removeAlternatingColors();
      case 'groupRows': return this.shiftGroup('row', 1);
      case 'ungroupRows': return this.shiftGroup('row', -1);
      case 'groupCols': return this.shiftGroup('col', 1);
      case 'ungroupCols': return this.shiftGroup('col', -1);
      case 'toggleGroup': return this.toggleGroupAt();
      case 'collapseAllGroups': return this.setAllGroups(true);
      case 'expandAllGroups': return this.setAllGroups(false);
      case 'merge': return this.mergeSel('all');
      case 'mergeHoriz': return this.mergeSel('h');
      case 'mergeVert': return this.mergeSel('v');
      case 'unmerge': return this.unmergeSel();
      case 'freezeRow': return this.freezeRows(this.active.r + 1);
      case 'freezeCol': return this.freezeCols(this.active.c + 1);
      case 'freezeNoRows': return this.freezeRows(0);
      case 'freeze1Row': return this.freezeRows(1);
      case 'freeze2Rows': return this.freezeRows(2);
      case 'freezeUpToRow': return this.freezeRows(this.active.r + 1);
      case 'freezeNoCols': return this.freezeCols(0);
      case 'freeze1Col': return this.freezeCols(1);
      case 'freeze2Cols': return this.freezeCols(2);
      case 'freezeUpToCol': return this.freezeCols(this.active.c + 1);
      case 'unfreeze': return this.unfreeze();
      case 'validation': return this.openValidation();
      // ---- Google-parity commands ----
      case 'paintFormat': return this.paintFormatStart();
      case 'clearFormat': return this.clearFormatting();
      case 'print': return this.printSheet();
      case 'insertLink': return this.insertLinkPrompt();
      case 'insertComment': return this.insertCommentPrompt();
      case 'insertNote': return this.insertNotePrompt();
      case 'insertCheckbox': return this.insertCheckboxCmd();
      case 'insertDropdown': return this.insertDropdownCmd();
      case 'insertChart': return this.onUseInDashboard && this.onUseInDashboard();
      case 'clearNotes': return this.clearNotesSel();
      case 'hideRow': return this.hideSelRows();
      case 'hideCol': return this.hideSelCols();
      case 'resizeRowPrompt': return this.resizeRowPrompt();
      case 'resizeRowFit': return this.resizeRowFitSel();
      case 'resizeColPrompt': return this.resizeColPrompt();
      case 'resizeColFit': return this.resizeColFitSel();
      case 'resizeAllCols': return this.resizeAllColsSel();
      case 'showAllRows': return this.showAllRowsCmd();
      case 'showAllCols': return this.showAllColsCmd();
      case 'protectRange': return this.protectSel();
      case 'unprotectRange': return this.unprotectSel();
      case 'vAlignTop': return this.setVAlign('top');
      case 'vAlignMiddle': return this.setVAlign('middle');
      case 'vAlignBottom': return this.setVAlign('bottom');
      case 'wrapOverflow': return this.setWrapMode('overflow');
      case 'wrapWrap': return this.setWrapMode('wrap');
      case 'wrapClip': return this.setWrapMode('clip');
      case 'toggleGridlines': return this.toggleGridlines();
      case 'toggleShowFormulas': return this.toggleShowFormulas();
      case 'toggleFullScreen': return this.toggleFullScreen();
      case 'jumpToCell': return this.jumpToCell();
      case 'trimWhitespace': return this.trimWhitespaceSel();
      case 'removeDuplicates': return this.removeDuplicatesSel();
      case 'randomizeRange': return this.randomizeSel();
      case 'splitTextToCols': return this.splitTextToColumns();
      case 'autosum': return this.autosum();
      case 'fnSum': return this.insertFunction('SUM');
      case 'fnAverage': return this.insertFunction('AVERAGE');
      case 'fnCount': return this.insertFunction('COUNT');
      case 'fnMax': return this.insertFunction('MAX');
      case 'fnMin': return this.insertFunction('MIN');
      case 'shortcutsHelp': return this.openShortcutsHelp();
      case 'deleteValues': return this.clearSelection();
      case 'filterByCellValue': return this.filterByCellValue(this.active.r, this.active.c);
      case 'sortColAsc': return this.sortColumnHeader(this.active.c, 'asc');
      case 'sortColDesc': return this.sortColumnHeader(this.active.c, 'desc');
      case 'getCellRef': return this.copyCellReference(this.active.r, this.active.c);
      case 'trimWhitespaceSel': return this.trimWhitespaceSel();
      case 'pasteValuesOnly':       return this.pasteValuesOnly();
      case 'pasteFormatOnly':       return this.pasteFormatOnly();
      case 'pasteFormulasOnly':     return this.pasteFormulasOnly();
      case 'pasteTransposed':       return this.pasteTransposed();
      case 'pasteValuesAndFormat':  return this.pasteValuesAndFormat();
      case 'pasteAllExceptBorders': return this.pasteAllExceptBorders();
      case 'insertCellsShiftDown':  return this.insertCellsShiftDown();
      case 'insertCellsShiftRight': return this.insertCellsShiftRight();
      case 'fillDown':              return this.fillDown();
      case 'fillRight':             return this.fillRight();
      case 'openFunctionBrowser':   return this.openFunctionBrowser();
      case 'openNumberFormatDlg':   return this.openNumberFormatDlg();
      case 'openSettings':          return window.dispatchEvent(new CustomEvent('mono:openSettings'));
      case 'viewsPanel':            return viewTabs.openAddView(this, this.host.querySelector('#msViewTabs'));
      case 'copilot':               return window.ChatUI?.toggle();
      case 'setColType':            return this.openColTypePicker();
      case 'openScripts':           return this.scripts?.openEditor();
      case 'runScriptFunction':     return this.scripts?.pickAndRun();
      case 'recordMacro':           return this.scripts?.startRecording();
      case 'manageMacros':          return this.scripts?.macrosDialog();
      case 'importAppsScript':      return this.scripts?.importDialog();
      case 'downloadXlsx':          return this.downloadXlsx();
      case 'deleteCellsShiftUp': return this.deleteCellsShiftUp();
      case 'deleteCellsShiftLeft': return this.deleteCellsShiftLeft();
      case 'zoom50': return this.setZoom(50);
      case 'zoom75': return this.setZoom(75);
      case 'zoom90': return this.setZoom(90);
      case 'zoom100': return this.setZoom(100);
      case 'zoom125': return this.setZoom(125);
      case 'zoom150': return this.setZoom(150);
      case 'zoom200': return this.setZoom(200);
      case 'zoomFit': return this.setZoom(100);
      // ---- Excel-parity commands (rebuilt keyboard map) ----
      case 'pasteSpecial':      return this.openPasteSpecial();
      case 'insertCellsDialog': return this.insertCellsDialog();
      case 'deleteCellsDialog': return this.deleteCellsDialog();
      case 'insertDate':        return this.insertToday('date');
      case 'insertTime':        return this.insertToday('time');
      case 'recalc':            return this.recalc();
      case 'saveNow':           this.save(); return toast('Workbook saved');
      case 'toggleFilter':      return this.toggleFilter();
      case 'toggleChrome':      return this.toggleToolbarChrome();
      case 'selectDataRegion':  return this.selectDataRegion();
      case 'goToLastCell':      return this.moveDocEnd(false);
      case 'importFile':        return this.importFilePrompt();
      case 'sortDialog':        return this.openSortDialog();
    }
    const map = { undo: 'undo', redo: 'redo', cut: 'cut', copy: 'copy', paste: 'pasteAuto', clear: 'clearSelection', insRowAbove: 'insertRowAbove', insRowBelow: 'insertRowBelow', insColLeft: 'insertColLeft', insColRight: 'insertColRight', delRow: 'deleteSelRows', delCol: 'deleteSelCols', addSheet: 'addSheet', csv: 'exportCSV' };
    const fn = map[cmd]; if (fn && this[fn]) this[fn]();
  }
  /* ---------- Phase 3B: merge / freeze / validation / color-scale ---------- */
  mergeAnchor(r, c) { for (const m of (this.sheet().merges || [])) if (r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2) return { r: m.r1, c: m.c1 }; return null; }
  // mergeSel(mode) lives in the Google-parity block below (all/h/v variants) —
  // the old single-mode version was removed here to avoid two definitions of
  // the same method (the later one would've won silently either way).
  unmergeSel() { const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet(); this.pushUndo(); sh.merges = (sh.merges || []).filter((m) => !(m.r1 <= r2 && m.r2 >= r1 && m.c1 <= c2 && m.c2 >= c1)); this.save(); this.render(); }
  freezeRows(n) { this.pushUndo(); const f = this.sheet().frozen || { rows: 0, cols: 0 }; this.sheet().frozen = { rows: n, cols: f.cols }; this.save(); this.render(); }
  freezeCols(n) { this.pushUndo(); const f = this.sheet().frozen || { rows: 0, cols: 0 }; this.sheet().frozen = { rows: f.rows, cols: n }; this.save(); this.render(); }
  unfreeze() { this.pushUndo(); this.sheet().frozen = { rows: 0, cols: 0 }; this.save(); this.render(); }
  validationAt(sid, r, c) { for (const v of (this.sheet().validations || [])) { const rg = v && v.range; if (!rg) continue; if (r >= rg.r1 && r <= rg.r2 && c >= rg.c1 && c <= rg.c2) return v; } return null; }
  validateValue(sid, r, c, value) { const dv = this.validationAt(sid, r, c); if (!dv || dv.kind !== 'list' || !dv.reject) return true; if (value === '' || value == null) return true; return (dv.values || []).some((v) => v.toLowerCase() === String(value).toLowerCase()); }
  colorScaleBg(sid, r, c) {
    const v = this.engine.getValue(sid, r, c); if (typeof v !== 'number') return null;
    for (const rule of (this.sheet().conditionalFormats || [])) {
      if (rule.type !== 'scale') continue; const rg = rule.range; if (r < rg.r1 || r > rg.r2 || c < rg.c1 || c > rg.c2) continue;
      const key = rg.r1 + '_' + rg.c1 + '_' + rg.r2 + '_' + rg.c2; this._csCache = this._csCache || {};
      let mm = this._csCache[key];
      if (!mm) { let mn = Infinity, mx = -Infinity; for (let rr = rg.r1; rr <= rg.r2; rr++) for (let cc = rg.c1; cc <= rg.c2; cc++) { const x = this.engine.getValue(sid, rr, cc); if (typeof x === 'number') { if (x < mn) mn = x; if (x > mx) mx = x; } } mm = { mn, mx }; this._csCache[key] = mm; }
      if (mm.mx === mm.mn) return rule.hi;
      return lerpHex(rule.lo, rule.hi, (v - mm.mn) / (mm.mx - mm.mn));
    }
    return null;
  }
  openValidation() {
    const { r1, c1, r2, c2 } = this.rect();
    const m = this.modal(`<h3>Data validation</h3><div class="form-row"><label>Criteria for ${addrToA1(r1, c1)}:${addrToA1(r2, c2)}</label><select id="dvKind"><option value="list">Dropdown (list of items)</option><option value="checkbox">Checkbox</option></select></div><div class="form-row" id="dvListRow"><label>Items (comma separated)</label><input id="dvItems" placeholder="Yes, No, Maybe"></div><div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-primary" id="dvAdd">Set</button><button class="btn btn-ghost" id="dvClear">Remove</button></div><div class="modal-actions"><button class="btn btn-ghost" id="dvClose">Close</button></div>`);
    const kind = m.querySelector('#dvKind'); kind.onchange = () => { m.querySelector('#dvListRow').style.display = kind.value === 'list' ? '' : 'none'; };
    m.querySelector('#dvClose').onclick = () => m.remove();
    m.querySelector('#dvClear').onclick = () => { this.pushUndo(); const sh = this.sheet(); sh.validations = (sh.validations || []).filter((v) => !(v.range && v.range.r1 <= r2 && v.range.r2 >= r1 && v.range.c1 <= c2 && v.range.c2 >= c1)); this.save(); m.remove(); this.render(); };
    m.querySelector('#dvAdd').onclick = () => {
      this.pushUndo(); const sh = this.sheet(); sh.validations = sh.validations || [];
      const rule = { range: { r1, c1, r2, c2 }, kind: kind.value, reject: true };
      if (kind.value === 'list') rule.values = m.querySelector('#dvItems').value.split(',').map((s) => s.trim()).filter(Boolean);
      if (kind.value === 'checkbox') { const sid = this.sid(); const list = []; for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (this.engine.getRaw(sid, r, c) === '') list.push({ r, c, raw: 'FALSE' }); if (list.length) this.engine.setCellsBatch(sid, list); }
      sh.validations.push(rule); this.save(); m.remove(); this.render();
    };
  }
  // Insert → Checkbox / Insert → Dropdown — one-click shortcuts for the two
  // most common Data validation rules (checkbox / list), matching the
  // reference PDF's Insert menu, which lists these as their own top-level
  // items rather than something you'd only reach through the validation
  // dialog (openValidation() below still covers the general case).
  insertCheckboxCmd() {
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet(); const sid = this.sid();
    this.pushUndo();
    sh.validations = (sh.validations || []).filter((v) => !(v.range && v.range.r1 <= r2 && v.range.r2 >= r1 && v.range.c1 <= c2 && v.range.c2 >= c1));
    sh.validations.push({ range: { r1, c1, r2, c2 }, kind: 'checkbox', reject: true });
    const list = []; for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (this.engine.getRaw(sid, r, c) === '') list.push({ r, c, raw: 'FALSE' });
    if (list.length) this.engine.setCellsBatch(sid, list);
    this.save(); this.render();
  }
  insertDropdownCmd() {
    const { r1, c1, r2, c2 } = this.rect();
    const items = prompt('Dropdown items (comma separated)', 'Yes, No, Maybe'); if (items == null) return;
    const values = items.split(',').map((s) => s.trim()).filter(Boolean); if (!values.length) return;
    this.pushUndo(); const sh = this.sheet();
    sh.validations = (sh.validations || []).filter((v) => !(v.range && v.range.r1 <= r2 && v.range.r2 >= r1 && v.range.c1 <= c2 && v.range.c2 >= c1));
    sh.validations.push({ range: { r1, c1, r2, c2 }, kind: 'list', values, reject: true });
    this.save(); this.render();
  }
  openListDropdown(r, c, td) {
    const dv = this.validationAt(this.sid(), r, c); if (!dv || dv.kind !== 'list') return;
    document.getElementById('msDv')?.remove();
    const el = document.createElement('div'); el.className = 'ms-dvpop'; el.id = 'msDv';
    el.innerHTML = (dv.values || []).map((v) => `<button class="ms-dvopt" data-v="${escH(v)}">${escH(v)}</button>`).join('');
    document.body.appendChild(el); const rect = td.getBoundingClientRect(); el.style.left = rect.left + 'px'; el.style.top = rect.bottom + 'px';
    el.querySelectorAll('.ms-dvopt').forEach((b) => b.onclick = () => { this.pushUndo(); this.engine.setRaw(this.sid(), r, c, b.dataset.v); this.save(); el.remove(); this.render(); });
    setTimeout(() => document.addEventListener('mousedown', function h(ev) { if (!el.contains(ev.target)) { el.remove(); document.removeEventListener('mousedown', h); } }), 0);
  }
  openCondScale() {
    const { r1, c1, r2, c2 } = this.rect();
    const m = this.modal(`<h3>Color scale</h3><div class="form-row"><label>Apply to ${addrToA1(r1, c1)}:${addrToA1(r2, c2)}</label></div><div class="form-row"><label>Low color <input type="color" id="csLo" value="#F8E2DB"></label></div><div class="form-row"><label>High color <input type="color" id="csHi" value="#4F9D69"></label></div><div class="modal-actions"><button class="btn btn-ghost" id="csClose">Cancel</button><button class="btn btn-primary" id="csAdd">Add</button></div>`);
    m.querySelector('#csClose').onclick = () => m.remove();
    m.querySelector('#csAdd').onclick = () => { this.pushUndo(); this.sheet().conditionalFormats.push({ range: { r1, c1, r2, c2 }, type: 'scale', lo: m.querySelector('#csLo').value, hi: m.querySelector('#csHi').value }); this.save(); m.remove(); this.render(); };
  }
  renderExtMenus() {
    // Menus a script added with Ui.createMenu(...).addToUi(), after Help as in
    // Sheets. (This used to look for ".ms-menubar", which no render ever
    // produced - the bar is #msMenuBar - so script menus never appeared.)
    if (!this.scripts) return; const bar = this.host.querySelector('#msMenuBar'); if (!bar) return;
    const item = (it) => {
      if (it === 'sep') return '<div class="ms-menu-sep"></div>';
      if (it.submenu) return `<div class="ms-menu-item-group"><button class="ms-menu-item">${escH(it.label)}<span class="ms-menu-arrow">›</span></button><div class="ms-menu-flyout">${it.submenu.map(item).join('')}</div></div>`;
      return `<button class="ms-menu-item" data-script-fn="${escH(it.fn)}">${escH(it.label)}</button>`;
    };
    for (const m of this.scripts.menus()) {
      const d = document.createElement('div'); d.className = 'ms-menu ms-menu-script';
      d.innerHTML = `<button class="ms-menu-btn">${escH(m.name)}</button><div class="ms-menu-pop">${m.items.map(item).join('')}</div>`;
      d.querySelector('.ms-menu-btn').addEventListener('click', (e) => { e.stopPropagation(); const pp = d.querySelector('.ms-menu-pop'); const open = pp.classList.contains('open'); document.querySelectorAll('.ms-menu-pop.open').forEach((x) => x.classList.remove('open')); if (!open) pp.classList.add('open'); });
      d.querySelectorAll('[data-script-fn]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); d.querySelector('.ms-menu-pop').classList.remove('open'); this.scripts.runMenu(b.dataset.scriptFn); }));
      bar.appendChild(d);
    }
  }
  /* ---------- Filter views + data bars ---------- */
  // View → Hide rows (manual) merged with the active filter's hidden rows —
  // rendering skips a row for either reason, exactly like Google Sheets.
  hiddenRowSet(sh) {
    const hidden = new Set(sh.hiddenRows || []);
    for (const r of collapsedIndexes(sh.rowGroups)) hidden.add(r);
    // Slicers filter their own range (header row excluded) by one column.
    for (const sl of sh.slicers || []) {
      if (sl.col == null || !sl.criteria || !sl.range) continue;
      for (let r = sl.range.r1 + 1; r <= sl.range.r2; r++) if (!hidden.has(r) && !filterPasses(sl.criteria, this.engine.getValue(sh.id, r, sl.col), this.engine.getDisplay(sh.id, r, sl.col))) hidden.add(r);
    }
    const f = sh.filter; if (!f) return hidden;
    sh.growFilter();                       // rows added below the filter since it was made belong to it
    const sid = sh.id; const cols = f.cols || {}; const keys = Object.keys(cols).filter((k) => cols[k]);
    if (!keys.length) return hidden;
    for (let r = f.range.r1 + 1; r <= f.range.r2; r++) if (!this._filterRowPasses(sh, f, r)) hidden.add(r);
    return hidden;
  }
  /** The range a new filter should cover. A selection one row tall is the
      HEADER, not the data: a filter over it alone has nothing to filter, so it
      is extended down to the last used row. A single cell is extended sideways
      too, across the run of filled header cells it sits in, and a whole row
      is cut back to the columns that hold data. A selection of two
      or more rows is taken as the user's deliberate range and left alone. */
  filterRangeFor({ r1, c1, r2, c2 }) {
    if (r1 !== r2) return { r1, c1, r2, c2 };
    const sh = this.sheet(), sid = sh.id;
    const filled = (c) => c >= 0 && c < sh.cols && this.engine.getDisplay(sid, r1, c) !== '';
    if (c1 === c2 && filled(c1)) { while (filled(c1 - 1)) c1--; while (filled(c2 + 1)) c2++; }
    // A whole row picked from the row header reaches the sheet's last column:
    // stop at the last column that holds anything, or every empty column to
    // the right gets a dropdown of its own.
    const ext = this.usedExtent();
    return { r1, c1, r2: Math.max(r2, ext.r), c2: Math.max(c1, Math.min(c2, ext.c)) };
  }
  createFilter() { const range = this.filterRangeFor(this.rect()); this.pushUndo(); this.sheet().filter = { range, cols: {} }; this.save(); this.render(); }
  removeFilter() { this.pushUndo(); this.sheet().filter = null; this.save(); this.render(); }
  sortRangeBy(range, col, dir, rank) { const sh = this.sheet(); const sid = sh.id; const { r1, c1, r2, c2 } = range; const rows = []; for (let r = r1 + 1; r <= r2; r++) { const o = { k: rank ? rank(r) : this.engine.getValue(sid, r, col), cells: {} }; for (let c = c1; c <= c2; c++) o.cells[c] = sh.getCellObj(r, c); rows.push(o); } rows.sort((a, b) => { const cmp = compare2(a.k, b.k); return dir === 'desc' ? -cmp : cmp; }); this.pushUndo(); for (let i = 0; i < rows.length; i++) for (let c = c1; c <= c2; c++) sh.setCellObj(r1 + 1 + i, c, rows[i].cells[c]); this.engine.recalcAll(); this.save(); this.render(); }
  // P10 — Column type picker (right-click column header → "Set column type…")
  openColTypePicker() {
    const c = this.active.c;
    const sh = this.sheet();
    // Import lazily to avoid circular deps — cellTypes.js is already loaded as a module
    import('../../mono/model/cellTypes.js').then(({ listCellTypes, getCellType }) => {
      const types = listCellTypes();
      const current = sh.colTypes?.[c] || '';
      document.getElementById('msColTypePicker')?.remove();
      const el = document.createElement('div');
      el.className = 'ms-ctx ms-coltype-picker'; el.id = 'msColTypePicker';
      el.innerHTML = `<div class="ms-ctx-title">Column type</div>
        <button class="ms-ctx-item${!current ? ' active' : ''}" data-type="">
          <span class="ms-ctx-noicon"></span><span class="ms-ctx-label">Default (auto)</span>
        </button>
        ${types.map((t) => `<button class="ms-ctx-item${current === t.id ? ' active' : ''}" data-type="${t.id}">
          <span class="ms-ctx-noicon"></span><span class="ms-ctx-label">${escH(t.displayName)}</span>
        </button>`).join('')}`;

      // Position below the active column header
      const th = this.tableEl?.querySelector(`th.ms-colh[data-c="${c}"]`);
      const rect = th ? th.getBoundingClientRect() : { left: 100, bottom: 60 };
      el.style.cssText = `position:fixed;top:${rect.bottom + 4}px;left:${rect.left}px;z-index:500;min-width:180px`;
      document.body.appendChild(el);

      el.querySelectorAll('[data-type]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const newType = btn.dataset.type;
          el.remove();
          // If there's existing data and we're changing from a declared type, confirm
          const oldType = sh.colTypes?.[c] || '';
          if (oldType && oldType !== newType) {
            // Spreading the keys built an array of EVERY key in the sheet just
            // to answer "is anything in this column?" — 149 ms on 600,000
            // cells, against 17.9 ms iterating with an early exit. Same answer.
            let hasData = false;
            for (const k of sh.cells.keys()) {
              const i = k.indexOf(',');
              if (+k.slice(i + 1) === c) { hasData = true; break; }
            }
            if (hasData && !confirm(`Change column type from "${getCellType(oldType)?.displayName || oldType}" to "${getCellType(newType)?.displayName || 'Default'}"? Existing cell values will be coerced.`)) return;
          }
          this.pushUndo();
          if (!sh.colTypes) sh.colTypes = {};
          if (newType) sh.colTypes[c] = newType;
          else delete sh.colTypes[c];
          this.save(); this.render();
        });
      });

      setTimeout(() => document.addEventListener('mousedown', function h(ev) {
        if (!el.contains(ev.target)) { el.remove(); document.removeEventListener('mousedown', h); }
      }), 0);
    });
  }

  /** Indexes of the filter values a search keeps: case-insensitive substring,
      with "(Blanks)" standing for the empty value, as the list shows it. */
  static filterMatches(vals, q) {
    const Q = String(q || '').trim().toLowerCase(), keep = new Set();
    vals.forEach((v, i) => { if (!Q || String(v === '' || v == null ? '(blanks)' : v).toLowerCase().includes(Q)) keep.add(i); });
    return keep;
  }
  /** Does row r pass the filter's columns? `skip` leaves one column out, so
      its own menu can count what the OTHER columns let through. */
  _filterRowPasses(sh, f, r, skip) {
    const sid = sh.id, cols = f.cols || {};
    for (const ck in cols) {
      const c = +ck, spec = cols[ck];
      if (!spec || c === skip) continue;
      const evalAt = spec.criteria === 'CUSTOM_FORMULA' ? (fm) => this._cfEval(sid, r, c, fm, { range: { r1: f.range.r1 + 1, c1: c } }) : null;
      if (!filterPasses(spec, this.engine.getValue(sid, r, c), this.engine.getDisplay(sid, r, c), evalAt, (spec.visibleBg || spec.visibleFg) ? (sh.getCellObj(r, c)?.st || null) : null)) return false;
    }
    return true;
  }
  openFilterMenu(c, anchor) {
    const sh = this.sheet(); const f0 = sh.filter; if (!f0) return; const sid = sh.id;
    sh.growFilter(); const f = sh.filter;
    const spec = f.cols[c] || {};
    // One walk over the column: its distinct values with how many rows hold
    // each (counting only rows the other columns' filters let through, so the
    // numbers are what ticking that value would actually show), and the fill
    // and text colours in use.
    const count = new Map(), bgs = new Map(), fgs = new Map();
    for (let r = f.range.r1 + 1; r <= f.range.r2; r++) {
      const v = this.engine.getDisplay(sid, r, c);
      const live = this._filterRowPasses(sh, f, r, c);
      count.set(v, (count.get(v) || 0) + (live ? 1 : 0));
      const st = sh.getCellObj(r, c)?.st;
      const bg = String((st && st.bg) || '#ffffff').toLowerCase(), fg = String((st && (st.fg || st.fc)) || '#000000').toLowerCase();
      bgs.set(bg, (bgs.get(bg) || 0) + 1); fgs.set(fg, (fgs.get(fg) || 0) + 1);
    }
    const vals = [...count.keys()].sort(); const hidden = new Set(spec.hidden || []);
    const CONDS = [
      ['', 'None', 0], null,
      ['CELL_EMPTY', 'Is empty', 0], ['CELL_NOT_EMPTY', 'Is not empty', 0], null,
      ['TEXT_CONTAINS', 'Text contains', 1], ['TEXT_DOES_NOT_CONTAIN', 'Text does not contain', 1], ['TEXT_STARTS_WITH', 'Text starts with', 1], ['TEXT_ENDS_WITH', 'Text ends with', 1], ['TEXT_EQUAL_TO', 'Text is exactly', 1], null,
      ['DATE_EQUAL_TO', 'Date is', 1, 'date'], ['DATE_BEFORE', 'Date is before', 1, 'date'], ['DATE_AFTER', 'Date is after', 1, 'date'], null,
      ['NUMBER_GREATER_THAN', 'Greater than', 1, 'number'], ['NUMBER_GREATER_THAN_OR_EQUAL_TO', 'Greater than or equal to', 1, 'number'], ['NUMBER_LESS_THAN', 'Less than', 1, 'number'], ['NUMBER_LESS_THAN_OR_EQUAL_TO', 'Less than or equal to', 1, 'number'],
      ['NUMBER_EQUAL_TO', 'Is equal to', 1, 'number'], ['NUMBER_NOT_EQUAL_TO', 'Is not equal to', 1, 'number'], ['NUMBER_BETWEEN', 'Is between', 2, 'number'], ['NUMBER_NOT_BETWEEN', 'Is not between', 2, 'number'],
    ];
    const condOf = (name) => CONDS.find((x) => x && x[0] === name);
    const hasCond = !!(spec.criteria && condOf(spec.criteria));
    const colourName = (h) => (h === '#ffffff' ? 'white' : h === '#000000' ? 'black' : h);
    const swatches = (map, kind, act, cur) => [...map.keys()].map((h) => `<button class="ms-filt-col${cur === h ? ' on' : ''}" data-${act}="${kind}" data-hex="${escH(h)}"><i style="background:${escH(h)}"></i>${escH(colourName(h))}<span class="ms-filt-n">${map.get(h)}</span></button>`).join('');
    const colours = (act, curBg, curFg) => (bgs.size < 2 && fgs.size < 2) ? '<div class="ms-filt-none">This column has one colour only</div>'
      : (act === 'fcol' ? `<button class="ms-filt-col${!curBg && !curFg ? ' on' : ''}" data-fcol="none">None</button>` : '')
        + (bgs.size > 1 ? `<div class="ms-filt-sub">Fill colour</div>${swatches(bgs, 'bg', act, curBg)}` : '')
        + (fgs.size > 1 ? `<div class="ms-filt-sub">Text colour</div>${swatches(fgs, 'fg', act, curFg)}` : '');
    const curBg = spec.visibleBg ? String(spec.visibleBg).toLowerCase() : '', curFg = spec.visibleFg ? String(spec.visibleFg).toLowerCase() : '';
    const serialToIso = (n) => { const d = new Date(Math.round((Number(n) - 25569) * 86400000)); return isNaN(d) ? '' : d.toISOString().slice(0, 10); };

    document.getElementById('msFilt')?.remove();
    const el = document.createElement('div'); el.className = 'ms-filtpop'; el.id = 'msFilt';
    el.innerHTML = `<details><summary>Sort by order</summary><div class="ms-filt-row"><button class="xmini" data-sort="asc">A → Z</button><button class="xmini" data-sort="desc">Z → A</button></div></details>`
      + `<details><summary>Sort by colour</summary>${colours('scol')}</details>`
      + `<details${curBg || curFg ? ' open' : ''}><summary>Filter by colour</summary>${colours('fcol', curBg, curFg)}</details>`
      + `<details${hasCond ? ' open' : ''}><summary>Filter by condition</summary><select class="ms-filt-cond" aria-label="Condition">${CONDS.map((x) => (x ? `<option value="${x[0]}"${(hasCond ? spec.criteria : '') === x[0] ? ' selected' : ''}>${x[1]}</option>` : '<option disabled>──────────</option>')).join('')}</select><div class="ms-filt-args"></div></details>`
      + `<details open><summary>Filter by values</summary><div class="ms-filt-row"><button class="xmini" data-all="1">Select all</button><button class="xmini" data-all="0">Clear</button><span class="ms-filt-n" id="msFiltShowing"></span></div><input class="ms-filt-search" placeholder="Search values" spellcheck="false" autocomplete="off" aria-label="Search values"><div class="ms-filt-list">${vals.map((v, i) => `<label><input type="checkbox" data-v="${i}" ${hidden.has(v) ? '' : 'checked'}><span class="ms-filt-v">${v === '' ? '<i>(Blanks)</i>' : escH(v)}</span><span class="ms-filt-n">${count.get(v)}</span></label>`).join('')}</div></details>`
      + `<div class="ms-filt-row ms-filt-foot"><button class="xmini" data-cancel="1">Cancel</button><button class="btn btn-primary xmini" data-ok="1">OK</button></div>`;
    document.body.appendChild(el);
    const rect = anchor.getBoundingClientRect();
    el.style.left = Math.max(4, Math.min(rect.left, innerWidth - el.offsetWidth - 6)) + 'px';
    // Sections open and close, so the height changes: cap it to the room below
    // the header and let the menu scroll inside itself.
    const top = Math.max(4, Math.min(rect.bottom, innerHeight - 260));
    el.style.top = top + 'px'; el.style.maxHeight = (innerHeight - top - 8) + 'px';

    // The condition's inputs: none, one or two, typed to suit the condition.
    const condSel = el.querySelector('.ms-filt-cond'), argsEl = el.querySelector('.ms-filt-args');
    const drawArgs = (keep) => {
      const cd = condOf(condSel.value) || CONDS[0], type = cd[3] || 'text';
      const was = keep ? (spec.args || []) : [];
      argsEl.innerHTML = Array.from({ length: cd[2] }, (_, i) => `<input class="ms-filt-search" data-arg="${i}" type="${type}" ${type === 'number' ? 'step="any"' : ''} placeholder="${cd[2] === 2 ? (i ? 'and' : 'between') : 'Value'}" value="${escH(was[i] == null ? '' : type === 'date' ? serialToIso(was[i]) : String(was[i]))}">`).join('');
      argsEl.querySelectorAll('input').forEach((inp) => { inp.onkeydown = (e) => { if (e.key === 'Enter') el.querySelector('[data-ok]').click(); e.stopPropagation(); }; });
    };
    condSel.onchange = () => { drawArgs(false); argsEl.querySelector('input')?.focus(); };
    drawArgs(true);

    // Search narrows the list; Select all / Clear then act on what is showing,
    // so "Clear, type, Select all, OK" filters to the matches - as in Sheets.
    // A value hidden by the search keeps whatever tick it had.
    const labels = [...el.querySelectorAll('.ms-filt-list label')], search = el.querySelector('.ms-filt-search:not([data-arg])');
    const shown = (q) => MonoGrid.filterMatches(vals, q);
    // "Showing N": the rows the ticked values add up to, live as boxes change.
    const tally = () => { let n = 0; labels.forEach((l, i) => { if (l.querySelector('input').checked) n += count.get(vals[i]); }); el.querySelector('#msFiltShowing').textContent = 'Showing ' + n; };
    el.querySelector('.ms-filt-list').onchange = tally; tally();
    search.oninput = () => { const keep = shown(search.value); labels.forEach((l, i) => { l.style.display = keep.has(i) ? '' : 'none'; }); };
    search.onkeydown = (e) => { if (e.key === 'Enter') el.querySelector('[data-ok]').click(); else if (e.key === 'Escape') close(); e.stopPropagation(); };
    el.querySelectorAll('[data-all]').forEach((b) => b.onclick = () => { const keep = shown(search.value); labels.forEach((l, i) => { if (keep.has(i)) l.querySelector('input').checked = b.dataset.all === '1'; }); tally(); });
    search.focus();

    const outside = (ev) => { if (!el.contains(ev.target)) close(); };
    const close = () => { el.remove(); document.removeEventListener('mousedown', outside); };
    setTimeout(() => document.addEventListener('mousedown', outside), 0);
    el.querySelector('[data-cancel]').onclick = close;
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

    el.querySelectorAll('[data-sort]').forEach((b) => b.onclick = () => { close(); this.sortRangeBy(f.range, c, b.dataset.sort); });
    // Sort by colour: rows with the picked colour go to the top, the rest keep their order.
    el.querySelectorAll('[data-scol]').forEach((b) => b.onclick = () => {
      close(); const bg = b.dataset.scol === 'bg', hex = b.dataset.hex;
      this.sortRangeBy(f.range, c, 'asc', (r) => { const st = sh.getCellObj(r, c)?.st; return String(bg ? ((st && st.bg) || '#ffffff') : ((st && (st.fg || st.fc)) || '#000000')).toLowerCase() === hex ? 0 : 1; });
    });
    // Filter by colour applies at once, like a click on a sort.
    el.querySelectorAll('[data-fcol]').forEach((b) => b.onclick = () => {
      const next = { ...spec, hidden: spec.hidden || [] }; delete next.visibleBg; delete next.visibleFg;
      if (b.dataset.fcol === 'bg') next.visibleBg = b.dataset.hex; else if (b.dataset.fcol === 'fg') next.visibleFg = b.dataset.hex;
      this.pushUndo(); f.cols[c] = next; this.save(); close(); this.render();
    });
    el.querySelector('[data-ok]').onclick = () => {
      const hide = []; el.querySelectorAll('.ms-filt-list input').forEach((inp) => { if (!inp.checked) hide.push(vals[+inp.dataset.v]); });
      const next = { ...spec, hidden: hide }; delete next.criteria; delete next.args;
      const cd = condOf(condSel.value);
      if (cd && cd[0]) {
        const args = [...argsEl.querySelectorAll('input')].map((inp) => (cd[3] === 'date' ? (inp.value ? Math.round(Date.parse(inp.value + 'T00:00:00Z') / 86400000) + 25569 : NaN) : cd[3] === 'number' ? (inp.value === '' ? NaN : Number(inp.value)) : inp.value));
        const bad = args.findIndex((a) => a === '' || (typeof a === 'number' && isNaN(a)));
        if (bad >= 0) { toast('Enter a value for the condition'); argsEl.querySelectorAll('input')[bad].focus(); return; }
        next.criteria = cd[0]; next.args = args;
      } else if (spec.criteria && !hasCond) { next.criteria = spec.criteria; next.args = spec.args; }   // a script's criteria this menu cannot show: keep it
      this.pushUndo(); f.cols[c] = next; this.save(); close(); this.render();
    };
  }
  dataBarBg(sid, r, c) {
    const v = this.engine.getValue(sid, r, c); if (typeof v !== 'number') return null;
    for (const rule of (this.sheet().conditionalFormats || [])) {
      if (rule.type !== 'databar') continue; const rg = rule.range; if (r < rg.r1 || r > rg.r2 || c < rg.c1 || c > rg.c2) continue;
      const key = 'db_' + rg.r1 + '_' + rg.c1 + '_' + rg.r2 + '_' + rg.c2; this._csCache = this._csCache || {}; let mm = this._csCache[key];
      if (!mm) { let mn = Infinity, mx = -Infinity; for (let rr = rg.r1; rr <= rg.r2; rr++) for (let cc = rg.c1; cc <= rg.c2; cc++) { const x = this.engine.getValue(sid, rr, cc); if (typeof x === 'number') { if (x < mn) mn = x; if (x > mx) mx = x; } } mm = { mn, mx }; this._csCache[key] = mm; }
      const max = Math.max(Math.abs(mm.mn), Math.abs(mm.mx)) || 1; const pct = Math.max(0, Math.min(100, (v / max) * 100));
      return `linear-gradient(90deg, ${rule.color}55 ${pct}%, transparent ${pct}%)`;
    }
    return null;
  }
  openDataBar() {
    const { r1, c1, r2, c2 } = this.rect();
    const m = this.modal(`<h3>Data bars</h3><div class="form-row"><label>Apply to ${addrToA1(r1, c1)}:${addrToA1(r2, c2)}</label></div><div class="form-row"><label>Bar color <input type="color" id="dbColor" value="#5E7FA6"></label></div><div class="modal-actions"><button class="btn btn-ghost" id="dbClose">Cancel</button><button class="btn btn-primary" id="dbAdd">Add</button></div>`);
    m.querySelector('#dbClose').onclick = () => m.remove();
    m.querySelector('#dbAdd').onclick = () => { this.pushUndo(); this.sheet().conditionalFormats.push({ range: { r1, c1, r2, c2 }, type: 'databar', color: m.querySelector('#dbColor').value }); this.save(); m.remove(); this.render(); };
  }
  /* ============================================================
   *  Google-Sheets-parity pass — new real features driven by the
   *  uploaded menu/toolbar/right-click reference. Every method here
   *  backs an actual command reachable from the toolbar, a menu, a
   *  right-click variant, or a keyboard shortcut — nothing is a stub.
   * ============================================================ */

  /* ---------- Paint format (format painter) ---------- */
  paintFormatStart() {
    const sh = this.sheet(); const { r, c } = this.active;
    this.paintClip = { st: sh.getStyle(r, c), nf: sh.getFormat(r, c) };
    document.body.classList.add('ms-painting');
    toast('Paint format: select a cell or range to apply it, Esc to cancel');
    const onKeyEsc = (e) => { if (e.key === 'Escape') { this.cancelPaintFormat(); document.removeEventListener('keydown', onKeyEsc); } };
    document.addEventListener('keydown', onKeyEsc);
  }
  cancelPaintFormat() { this.paintClip = null; document.body.classList.remove('ms-painting'); }
  applyPaintFormat() {
    const clip = this.paintClip; if (!clip) return;
    this.pushUndo(); const sh = this.sheet();
    this.forEachSel((r, c) => { sh.setStyle(r, c, null); if (clip.st) sh.setStyle(r, c, clip.st); sh.setFormat(r, c, clip.nf || null); });
    this.cancelPaintFormat(); this.save(); this.render();
  }

  /* ---------- Clear formatting [Ctrl+\] — keeps values, drops style+format ---------- */
  clearFormatting() {
    this.pushUndo(); const sh = this.sheet();
    this.forEachSel((r, c) => { sh.setStyle(r, c, null); sh.setFormat(r, c, null); });
    this.save(); this.render();
  }

  /* ---------- Print [Ctrl+P] ---------- */
  printSheet() { window.print(); }

  /* ---------- Insert link [Ctrl+K] ---------- */
  insertLinkPrompt() {
    const { r, c } = this.active; const sid = this.sid();
    const existingUrl = this.hyperlinkUrlFor(this.engine.getRaw(sid, r, c));
    const url = prompt('Link URL', existingUrl || 'https://');
    if (url == null || !url.trim()) return;
    const defaultLabel = existingUrl ? this.engine.getDisplay(sid, r, c) : (this.engine.getDisplay(sid, r, c) || url.trim());
    const label = prompt('Text to display', defaultLabel);
    if (label == null) return;
    const esc = (s) => String(s).replace(/"/g, '""');
    this.pushUndo();
    this.engine.setRaw(sid, r, c, `=HYPERLINK("${esc(url.trim())}","${esc(label)}")`);
    this.save(); this.render();
  }

  /* ---------- Insert note [Shift+F2] — single private text ---------- */
  insertNotePrompt() {
    const { r, c } = this.active; const sh = this.sheet();
    const ro = this.access && !this.access.canEdit;
    if (ro) {
      const m = this.modal(`<h3>Note</h3><div class="form-row"><textarea rows="4" style="width:100%;resize:vertical" disabled>${escH(sh.getNote(r, c))}</textarea></div><div class="modal-actions"><button class="btn btn-primary" id="noteClose">Close</button></div>`);
      m.querySelector('#noteClose').onclick = () => m.remove();
      return;
    }
    const m = this.modal(`<h3>Note</h3><div class="form-row"><textarea id="noteTxt" rows="4" style="width:100%;resize:vertical" placeholder="Add a private note…">${escH(sh.getNote(r, c))}</textarea></div><div class="modal-actions"><button class="btn btn-ghost" id="noteClear">Remove note</button><button class="btn btn-ghost" id="noteClose">Cancel</button><button class="btn btn-primary" id="noteSave">Save</button></div>`);
    m.querySelector('#noteTxt').focus();
    m.querySelector('#noteClose').onclick = () => m.remove();
    m.querySelector('#noteClear').onclick = () => { this.pushUndo(); sh.setNote(r, c, ''); this.save(); m.remove(); this.render(); };
    m.querySelector('#noteSave').onclick = () => { this.pushUndo(); sh.setNote(r, c, m.querySelector('#noteTxt').value.trim()); this.save(); m.remove(); this.render(); };
  }
  /* ---------- Insert comment [Ctrl+Alt+M] — a small discussion thread ---------- */
  insertCommentPrompt() {
    // Multi-user comments (UI Plan v3 §6): author + timestamp on every entry,
    // own-comment delete, Clear-all owner-only, composer disabled for Viewer.
    // With a signed-in server session the thread is written server-side
    // (that's what lets a Commenter write without workbook-write access);
    // local/offline mode keeps the original single-user behavior.
    const { r, c } = this.active; const sh = this.sheet();
    const api = this.commentApi;
    const acc = api ? api.access() : (this.access || { role: 'owner', isOwner: true, canEdit: true, canComment: true });
    const me = api ? api.me() : null;
    const canDel = (t) => acc.isOwner || !t.authorId || (me && t.authorId === me.userId);
    const composer = acc.canComment
      ? `<div class="form-row"><textarea id="cmTxt" rows="2" style="width:100%;resize:vertical" placeholder="Reply…"></textarea></div>`
      : `<div class="ms-cm-disabled">Viewers can’t comment — you can read the thread and ask AI about the data.</div>`;
    const m = this.modal(`<h3>Comments</h3><div id="cmList" style="max-height:200px;overflow:auto;margin-bottom:8px"></div>${composer}<div class="modal-actions">${acc.isOwner ? '<button class="btn btn-ghost" id="cmClear">Clear all</button>' : ''}<button class="btn btn-ghost" id="cmClose">Close</button>${acc.canComment ? '<button class="btn btn-primary" id="cmAdd">Comment</button>' : ''}</div>`);

    // A comment thread is not part of undo (as in Google Sheets): it is
    // written to the server as its own thing, and Ctrl+Z must not take back
    // a remark other people may already have answered.
    const mutateLocal = (fn) => untracked(() => {
      const obj = sh.getCellObj(r, c) || {};
      obj.cm = fn([...(obj.cm || [])]);
      if (obj.cm && !obj.cm.length) delete obj.cm;
      sh.setCellObj(r, c, obj);
    });
    const paint = () => {
      const thread = sh.getComments(r, c);
      const list = thread.length ? thread.map((t, i) => `
        <div class="ms-cm-item">
          <div class="ms-cm-head">
            <span class="ms-cm-author">${escH(t.authorName || (me ? me.username : 'You'))}</span>
            <span class="ms-cm-time">${new Date(t.ts).toLocaleString()}</span>
            ${canDel(t) ? `<button class="xmini ms-cm-del" data-delc="${escH(t.cid || String(i))}" title="Delete comment">&#x2715;</button>` : ''}
          </div>
          <div>${escH(t.text)}</div>
        </div>`).join('') : '<span class="muted">No comments yet</span>';
      m.querySelector('#cmList').innerHTML = list;
      m.querySelectorAll('[data-delc]').forEach((b) => b.addEventListener('click', async () => {
        const key = b.dataset.delc;
        if (api) {
          const res = await api.remove(sh.id, r, c, key);
          if (res.ok) { mutateLocal((cm) => cm.filter((x) => x.cid !== key)); paint(); this.render(); }
          else if (res.code === 'conflict') { m.remove(); this.onSaveConflict?.(); }
          else toast('You don’t have permission to delete that comment');
        } else {
          this.pushUndo();
          mutateLocal((cm) => cm.filter((x, i) => (x.cid || String(i)) !== key));
          this.save(); paint(); this.render();
        }
      }));
    };
    paint();

    m.querySelector('#cmTxt')?.focus();
    m.querySelector('#cmClose').onclick = () => m.remove();
    m.querySelector('#cmClear')?.addEventListener('click', async () => {
      if (!confirm('Clear the whole comment thread on this cell?')) return;
      if (api) {
        const res = await api.remove(sh.id, r, c, '*');
        if (res.ok) { mutateLocal(() => []); m.remove(); this.render(); }
        else toast('Only the owner can clear all comments');
      } else {
        this.pushUndo(); sh.clearComments(r, c); this.save(); m.remove(); this.render();
      }
    });
    m.querySelector('#cmAdd')?.addEventListener('click', async () => {
      const v = m.querySelector('#cmTxt').value.trim(); if (!v) return;
      if (api) {
        const res = await api.add(sh.id, r, c, v);
        if (res.ok) { mutateLocal((cm) => [...cm, res.comment]); m.querySelector('#cmTxt').value = ''; paint(); this.render(); }
        else if (res.code === 'conflict') { m.remove(); this.onSaveConflict?.(); }
        else toast('You don’t have permission to comment here');
      } else {
        this.pushUndo(); sh.addComment(r, c, v); this.save(); m.remove(); this.render();
      }
    });
  }
  clearNotesSel() { this.pushUndo(); this.forEachSel((r, c) => this.sheet().setNote(r, c, '')); this.save(); this.render(); }
  openCellFlag(r, c) { this.select(r, c); if (this.sheet().getComments(r, c).length) this.insertCommentPrompt(); else this.insertNotePrompt(); }

  /* ---------- Hide / show rows & columns (View menu) ---------- */
  hideSelRows() {
    const { r1, r2 } = this.rect(); const sh = this.sheet();
    const list = []; for (let r = r1; r <= r2; r++) list.push(r);
    this.pushUndo(); sh.hideRows(list);
    if (sh.isRowHidden(this.active.r)) { let r = r2 + 1; while (r < sh.rows && sh.isRowHidden(r)) r++; if (r >= sh.rows) { r = r1 - 1; while (r >= 0 && sh.isRowHidden(r)) r--; } this.active = { r: Math.max(0, r), c: this.active.c }; this.anchor = { ...this.active }; }
    this.save(); this.render();
  }
  hideSelCols() {
    const { c1, c2 } = this.rect(); const sh = this.sheet();
    const list = []; for (let c = c1; c <= c2; c++) list.push(c);
    this.pushUndo(); sh.hideCols(list);
    if (sh.isColHidden(this.active.c)) { let c = c2 + 1; while (c < sh.cols && sh.isColHidden(c)) c++; if (c >= sh.cols) { c = c1 - 1; while (c >= 0 && sh.isColHidden(c)) c--; } this.active = { r: this.active.r, c: Math.max(0, c) }; this.anchor = { ...this.active }; }
    this.save(); this.render();
  }
  showAllRowsCmd() { this.pushUndo(); this.sheet().showAllRows(); this.save(); this.render(); }
  showAllColsCmd() { this.pushUndo(); this.sheet().showAllCols(); this.save(); this.render(); }

  /* ---------- Protected ranges ---------- */
  protectSel() { this.pushUndo(); this.sheet().protectRange(this.rect()); this.save(); this.render(); toast('Range protected — clear protection to edit it again'); }
  unprotectSel() {
    const { r1, c1, r2, c2 } = this.rect(); const sh = this.sheet();
    this.pushUndo(); sh.protectedRanges = sh.protectedRanges.filter((p) => !(p.r1 <= r2 && p.r2 >= r1 && p.c1 <= c2 && p.c2 >= c1));
    this.save(); this.render();
  }
  guardProtected(r, c) { if (this.sheet().isProtected(r, c)) { toast('This range is protected — Data ▸ Unprotect range to edit it'); return true; } return false; }

  /* Role gate (UI Plan v3 §5): true = blocked. The server enforces the same
     rule on the write path; this just makes the UI feel intentional. */
  guardEdit() {
    if (!this.access || this.access.canEdit) return false;
    toast(this.access.role === 'commenter'
      ? 'Comment access — you can view, comment and ask AI, but not edit.'
      : 'View only — you can’t edit this workbook.');
    return true;
  }

  /* ---------- Cell feature badge bar ---------- */

  /* Which feature badges to show for the selection.
     This used to visit every coordinate in the range and call
     getCellFeatures() on each - which itself rescans the validations,
     conditional formats and merges. Select All on a 261 x 16,384 sheet was
     4.28 MILLION of those, about 2.5 seconds, and applySelection() runs it on
     every selection change AND every scroll re-window.

     Nothing needs that scan. Validations, conditional formats and merges are
     RANGES: intersect them with the selection directly. Notes, comments and
     links only exist on cells that exist: walk the sparse cell map instead of
     the rectangle. Cost is now proportional to what the sheet actually
     contains, not to how much of it you happened to select. */
  getBadgesForSelection() {
    const { r1, c1, r2, c2 } = this.rect();
    const total = (r2 - r1 + 1) * (c2 - c1 + 1);
    const sh = this.sheet(); const sid = this.sid();
    const map = {};
    // `where` is the range a feature lives in (the whole rule or merge, not
    // just the part inside the selection), so the list can jump to it.
    const add = (id, label, n, where) => {
      if (n <= 0) return;
      const b = map[id] || (map[id] = { label, count: 0, ranges: [] });
      b.count += n;
      if (where && b.ranges.length < 200) b.ranges.push(where);
    };
    const overlap = (rg) => {
      if (!rg) return 0;
      const rows = Math.min(r2, rg.r2) - Math.max(r1, rg.r1) + 1;
      const cols = Math.min(c2, rg.c2) - Math.max(c1, rg.c1) + 1;
      return rows > 0 && cols > 0 ? rows * cols : 0;
    };

    for (const v of (sh.validations || [])) {
      const n = overlap(v.range);
      if (n) add(v.kind === 'list' ? 'dropdown' : 'validation', v.kind === 'list' ? 'Dropdown' : 'Validation', n, v.range);
    }
    for (const rl of (sh.conditionalFormats || [])) add('condformat', 'Cond. Format', overlap(rl.range), rl.range);
    for (const m of (sh.merges || [])) add('merge', 'Merged', overlap(m), m);

    // Selection statistics, gathered in the same walk as the cell features.
    const st = { sum: 0, min: Infinity, max: -Infinity, count: 0, nums: 0 };
    const tally = (r, c) => {
      let v = this.engine.getValue(sid, r, c);
      if (v && v.__array) v = v.data && v.data[0] ? v.data[0][0] : null;
      if (v == null || v === '') return;
      st.count++;
      if (typeof v !== 'number' || !isFinite(v)) return;
      st.nums++; st.sum += v; if (v < st.min) st.min = v; if (v > st.max) st.max = v;
    };

    // cell-attached features: only populated cells can have them.
    //
    // Walk whichever side is smaller. This runs from applySelection(), which
    // runs after every render, so on a 10,000,000-cell sheet walking the whole
    // map to find the one selected cell cost 2.3-3.0 s PER SCROLL — the same
    // grid renders a 602,000-cell sheet in 85 ms. A selection is almost always
    // a handful of cells, and asking the store for those directly is O(range).
    const inspect = (cell, r, c) => {
      if (!cell) return;
      const at = { r1: r, c1: c, r2: r, c2: c };
      if (cell.note) add('note', 'Note', 1, at);
      if (cell.cm && cell.cm.length) add('comment', 'Comment', 1, at);
      if (cell.raw != null && this.hyperlinkUrlFor(cell.raw)) add('link', 'Link', 1, at);
    };
    if (total <= sh.cells.size) {
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) { inspect(sh.cells.get(r + ',' + c), r, c); if (total > 1) tally(r, c); }
    } else {
      for (const [k, cell] of sh.cells) {
        const i = k.indexOf(',');
        const r = +k.slice(0, i), c = +k.slice(i + 1);
        if (r < r1 || r > r2 || c < c1 || c > c2) continue;
        inspect(cell, r, c); tally(r, c);
      }
      // Values a formula spilled into neighbouring cells are not in the cell map.
      for (const sp of this.engine.spills.values()) {
        if (sp.sid !== sid) continue;
        const ra = Math.max(r1, sp.r), rb = Math.min(r2, sp.r + sp.rows - 1), ca = Math.max(c1, sp.c), cb = Math.min(c2, sp.c + sp.cols - 1);
        for (let r = ra; r <= rb; r++) for (let c = ca; c <= cb; c++) if (r !== sp.r || c !== sp.c) tally(r, c);
      }
    }
    this._selStats = total > 1 && st.count ? st : null;

    return Object.entries(map).map(([id, b]) => ({ id, ...b, total }));
  }

  /* The right end of the formula bar: a statistic of the selection (Sum, Avg,
     ...) and a "..." button listing what the selection contains (validation,
     merges, notes...). The list only reports: nothing in it removes anything. */
  refreshBadges() {
    const el = this.host.querySelector('#msCellBadges');
    if (!el) return;
    const badges = this._badges = this.getBadgesForSelection();
    const stats = this._statList();
    let html = '';
    if (stats.length) {
      let want = 'Sum'; try { want = localStorage.getItem('mono.selStat') || 'Sum'; } catch {}
      const s = stats.find((x) => x[0] === want) || stats[0];
      html += `<button class="ms-stat-chip" id="msStatBtn" title="Selection statistics">${s[0]}: ${s[1]} ${icon('chevron-down', { size: 11 })}</button>`;
    }
    if (badges.length) html += `<button class="ms-feat-btn" id="msFeatBtn" title="What this selection contains" aria-label="What this selection contains">${icon('more-horizontal', { size: 15 })}<span class="ms-badge-count">${badges.length}</span></button>`;
    el.innerHTML = html;
    el.querySelector('#msStatBtn')?.addEventListener('click', (e) => { e.stopPropagation(); this._openStatMenu(e.currentTarget); });
    el.querySelector('#msFeatBtn')?.addEventListener('click', (e) => { e.stopPropagation(); this._openFeatMenu(e.currentTarget); });
  }

  _statList() {
    const s = this._selStats; if (!s) return [];
    const n = (v) => String(+v.toPrecision(12));
    const out = [];
    if (s.nums) out.push(['Sum', n(s.sum)], ['Avg', n(s.sum / s.nums)], ['Min', n(s.min)], ['Max', n(s.max)]);
    out.push(['Count', String(s.count)]);
    if (s.nums) out.push(['Count Numbers', String(s.nums)]);
    return out;
  }

  /** A small menu hanging under a formula-bar button. Closes on an outside click or Escape. */
  _fxMenu(anchor, html) {
    this._fxPop?.remove();
    const pop = this._fxPop = document.createElement('div');
    pop.className = 'ms-ctx ms-fx-pop'; pop.innerHTML = html;
    document.body.appendChild(pop);
    const a = anchor.getBoundingClientRect();
    pop.style.top = (a.bottom + 4) + 'px';
    pop.style.left = Math.max(6, Math.min(a.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 6)) + 'px';
    const close = (e) => {
      if (e.type === 'mousedown' && pop.contains(e.target)) return;
      if (e.type === 'keydown' && e.key !== 'Escape') return;
      pop.remove(); if (this._fxPop === pop) this._fxPop = null;
      document.removeEventListener('mousedown', close, true); document.removeEventListener('keydown', close, true);
    };
    document.addEventListener('mousedown', close, true); document.addEventListener('keydown', close, true);
    return pop;
  }

  _openStatMenu(anchor) {
    const pop = this._fxMenu(anchor, this._statList().map(([k, v]) => `<button class="ms-ctx-item" data-stat="${k}"><span>${k}:</span><b>${v}</b></button>`).join(''));
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('[data-stat]'); if (!b) return;
      try { localStorage.setItem('mono.selStat', b.dataset.stat); } catch {}
      pop.remove(); this._fxPop = null; this.refreshBadges();
    });
  }

  _openFeatMenu(anchor) {
    const a1 = (g) => (g.r1 === g.r2 && g.c1 === g.c2 ? addrToA1(g.r1, g.c1) : addrToA1(g.r1, g.c1) + ':' + addrToA1(g.r2, g.c2));
    const badges = this._badges || [];
    const pop = this._fxMenu(anchor, badges.map((b, i) => {
      const seen = new Set();
      const where = b.ranges.filter((g) => { const k = a1(g); if (seen.has(k)) return false; seen.add(k); return true; })
        .map((g) => `<button class="ms-ctx-item ms-feat-range mono" data-rg="${g.r1},${g.c1},${g.r2},${g.c2}" title="Select ${a1(g)}">${a1(g)}</button>`).join('');
      return `<div class="ms-feat-row"><span class="ms-feat-name">${b.label}</span><span class="ms-badge-count">${b.count}</span>`
        + `<button class="ms-feat-more" data-i="${i}" title="Show where" aria-label="Show where ${b.label} is" aria-expanded="false">${icon('more-horizontal', { size: 14 })}</button></div>`
        + `<div class="ms-feat-where" data-w="${i}" hidden>${where}</div>`;
    }).join(''));
    pop.addEventListener('click', (e) => {
      const more = e.target.closest('.ms-feat-more');
      if (more) { const w = pop.querySelector(`[data-w="${more.dataset.i}"]`); w.hidden = !w.hidden; more.setAttribute('aria-expanded', String(!w.hidden)); return; }
      const rg = e.target.closest('[data-rg]'); if (!rg) return;
      const [ra, ca, rb, cb] = rg.dataset.rg.split(',').map(Number);
      this.select(ra, ca); this.select(rb, cb, true); this.scrollToActive();
    });
  }

  /* ---------- Vertical align + wrap (Format menu) ---------- */
  setVAlign(v) { const cur = this.sheet().getStyle(this.active.r, this.active.c) || {}; this.applyStyle({ va: cur.va === v ? false : v }); }
  setWrapMode(mode) { this.applyStyle({ ws: mode, wrap: false }); }

  /* ---------- Merge variants (all / horizontal / vertical) ---------- */
  mergeSel(mode = 'all') {
    const { r1, c1, r2, c2 } = this.rect(); if (r1 === r2 && c1 === c2) return;
    this.pushUndo(); const sh = this.sheet(); const sid = this.sid();
    sh.merges = (sh.merges || []).filter((m) => !(m.r1 <= r2 && m.r2 >= r1 && m.c1 <= c2 && m.c2 >= c1));
    const addMerge = (mr1, mc1, mr2, mc2) => {
      if (mr1 === mr2 && mc1 === mc2) return;
      const list = []; for (let r = mr1; r <= mr2; r++) for (let c = mc1; c <= mc2; c++) if (!(r === mr1 && c === mc1) && this.engine.getRaw(sid, r, c) !== '') list.push({ r, c, raw: '' });
      if (list.length) this.engine.setCellsBatch(sid, list);
      sh.merges.push({ r1: mr1, c1: mc1, r2: mr2, c2: mc2 });
    };
    if (mode === 'h') { for (let r = r1; r <= r2; r++) addMerge(r, c1, r, c2); }
    else if (mode === 'v') { for (let c = c1; c <= c2; c++) addMerge(r1, c, r2, c); }
    else addMerge(r1, c1, r2, c2);
    this.active = { r: r1, c: c1 }; this.anchor = { r: r1, c: c1 };
    this.save(); this.render();
  }

  /* ---------- Font family / size (Formatting Toolbar) ---------- */
  setFontFamily(ff) { this.applyStyle({ ff: ff || false }); }
  setFontSize(px) { const n = +px; this.applyStyle({ fs: n > 0 ? n : false }); }

  /* ---------- View: gridlines / show formulas / zoom / full screen ---------- */
  toggleGridlines() { const sh = this.sheet(); this.pushUndo(); sh.gridlines = sh.gridlines === false; this.save(); this.render(); }
  toggleShowFormulas() { const sh = this.sheet(); this.pushUndo(); sh.showFormulas = !sh.showFormulas; this.save(); this.render(); }
  // Zoom is how YOU look at the sheet, like scrolling: not an undo step (as in Sheets).
  setZoom(pct) { this.sheet().zoom = pct; this._rebaseMeta(); this.save(); this.render(); }
  toggleFullScreen() { if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => toast('Full screen isn\'t available here')); else document.exitFullscreen?.(); }

  /* ---------- Navigation: jump to a cell reference [Ctrl+G] ---------- */
  jumpToCell() {
    const q = prompt('Go to range (e.g. B7 or A1:C10)'); if (!q) return;
    const spec = this.parseRangeSpec(q); if (!spec) return toast('Bad range');
    if (spec.sid !== this.sid()) { this.wb.setActive(spec.sid); }
    this.anchor = { r: spec.r1, c: spec.c1 }; this.active = { r: spec.r2, c: spec.c2 }; this.selKind = 'cell';
    this.render(); this.focusGrid();
  }
  selectEntireRow() { this.selKind = 'rows'; this.anchor = { r: this.active.r, c: 0 }; this.applySelection(); }
  selectEntireCol() { this.selKind = 'cols'; this.anchor = { r: 0, c: this.active.c }; this.applySelection(); }
  moveHome(extend) { this.active = { r: this.active.r, c: 0 }; if (!extend) this.anchor = { ...this.active }; this.selKind = 'cell'; this.applySelection(); }
  moveDocHome(extend) { this.active = { r: 0, c: 0 }; if (!extend) this.anchor = { ...this.active }; this.selKind = 'cell'; this.applySelection(); }
  // Ctrl+End — jump to the last cell of the USED range (Excel), not the
  // sheet's absolute bottom-right corner.
  moveDocEnd(extend) { const t = this.usedExtent(); this.active = { ...t }; if (!extend) this.anchor = { ...t }; this.selKind = 'cell'; this.applySelection(); }
  usedExtent() {
    const sh = this.sheet(); let mr = 0, mc = 0;
    for (const key of sh.cells.keys()) { const i = key.indexOf(','); const r = +key.slice(0, i), c = +key.slice(i + 1); if (r > mr) mr = r; if (c > mc) mc = c; }
    return { r: clamp(mr, 0, sh.rows - 1), c: clamp(mc, 0, sh.cols - 1) };
  }
  // Page Up/Down (vdir) and Alt+Page Up/Down (hdir) — one screenful at a
  // time, sized from the live viewport; Shift extends the selection.
  movePage(vdir, hdir, extend) {
    const sh = this.sheet();
    const rows = Math.max(1, Math.floor((this.scrollEl?.clientHeight || 600) / 30) - 2);
    const cols = Math.max(1, Math.floor((this.scrollEl?.clientWidth || 900) / 92) - 1);
    const r = clamp(this.active.r + vdir * rows, 0, sh.rows - 1);
    const c = clamp(this.active.c + hdir * cols, 0, sh.cols - 1);
    this.active = { r, c }; if (!extend) this.anchor = { r, c }; this.selKind = 'cell'; this.applySelection();
  }
  // Ctrl+Shift+Space — select the contiguous data region around the active cell.
  selectDataRegion() {
    const sid = this.sid(); const sh = this.sheet();
    const has = (r, c) => r >= 0 && c >= 0 && r < sh.rows && c < sh.cols && this.engine.getRaw(sid, r, c) !== '';
    if (!has(this.active.r, this.active.c)) { this.selKind = 'all'; this.anchor = { r: 0, c: 0 }; this.active = { r: 0, c: 0 }; return this.applySelection(); }
    let r1 = this.active.r, r2 = r1, c1 = this.active.c, c2 = c1, grown = true;
    while (grown) {
      grown = false;
      for (let c = c1; c <= c2 && !grown; c++) { if (has(r1 - 1, c)) { r1--; grown = true; } }
      for (let c = c1; c <= c2 && !grown; c++) { if (has(r2 + 1, c)) { r2++; grown = true; } }
      for (let r = r1; r <= r2 && !grown; r++) { if (has(r, c1 - 1)) { c1--; grown = true; } }
      for (let r = r1; r <= r2 && !grown; r++) { if (has(r, c2 + 1)) { c2++; grown = true; } }
    }
    this.anchor = { r: r1, c: c1 }; this.active = { r: r2, c: c2 }; this.selKind = 'cell'; this.applySelection();
  }
  // Ctrl+Backspace — bring the active cell back into view, centered.
  scrollToActive() {
    const td = this.cellAt(this.active.r, this.active.c); if (!td || !this.scrollEl) return;
    const cr = td.getBoundingClientRect(), sr = this.scrollEl.getBoundingClientRect();
    this.scrollEl.scrollTop += cr.top - (sr.top + sr.height / 2);
    this.scrollEl.scrollLeft += cr.left - (sr.left + sr.width / 2);
  }

  /* ---------- Data: trim whitespace / remove duplicates / randomize / split ---------- */
  trimWhitespaceSel() {
    const { r1, c1, r2, c2 } = this.rect(); const sid = this.sid(); const list = [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) { const raw = this.engine.getRaw(sid, r, c); if (typeof raw === 'string' && raw.length) { const t = raw.replace(/^\s+|\s+$/g, ''); if (t !== raw) list.push({ r, c, raw: t }); } }
    if (!list.length) { toast('Nothing to trim'); return; }
    this.pushUndo(); this.engine.setCellsBatch(sid, list); this.save(); this.render();
  }
  removeDuplicatesSel() {
    const { r1, c1, r2, c2 } = this.rect();
    if (r2 <= r1) { toast('Select more than one row to remove duplicates'); return; }
    const sid = this.sid(); const seen = new Set(); const dupRows = [];
    for (let r = r1; r <= r2; r++) {
      const key = []; for (let c = c1; c <= c2; c++) key.push(this.engine.getRaw(sid, r, c));
      const k = key.join('');
      if (seen.has(k)) dupRows.push(r); else seen.add(k);
    }
    if (!dupRows.length) { toast('No duplicate rows found'); return; }
    this.pushUndo();
    for (let i = dupRows.length - 1; i >= 0; i--) this.engine.deleteRows(sid, dupRows[i], 1);
    toast(`${dupRows.length} duplicate row${dupRows.length > 1 ? 's' : ''} removed`);
    this.afterStruct();
  }
  insertSum() {
    const { r1, c1, r2, c2 } = this.rect(); const sid = this.sid();
    let range = null;
    for (let r = r1 - 1; r >= 0; r--) { if (this.engine.isNumberAt(sid, r, c1)) { range = addrToA1(r, c1) + ':' + addrToA1(r2 - 1, c2); break; } }
    if (!range) for (let c = c1 - 1; c >= 0; c--) { if (this.engine.isNumberAt(sid, r1, c)) { range = addrToA1(r1, c) + ':' + addrToA1(r2, c2 - 1); break; } }
    const formula = range ? `=SUM(${range})` : '=SUM(';
    this.beginEdit(formula);
    if (!range) this.editor.setSelectionRange(formula.length, formula.length);
  }
  insertFunction(name) {
    const formula = `=${name}(`;
    this.beginEdit(formula + ')');
    this.editor.setSelectionRange(formula.length, formula.length);
  }
  cycleAbsRef(inp) {
    const v = inp.value; const pos = inp.selectionStart;
    const re = /\$?[A-Za-z]{1,3}\$?[0-9]+/g; let m; let hit = null;
    while ((m = re.exec(v))) { if (m.index <= pos && pos <= m.index + m[0].length) { hit = m; break; } }
    if (!hit) return;
    const mm = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]+)$/.exec(hit[0]); if (!mm) return;
    const [, cd, col, rd, row] = mm;
    let next;
    if (!cd && !rd) next = `$${col}$${row}`;
    else if (cd && rd) next = `${col}$${row}`;
    else if (!cd && rd) next = `$${col}${row}`;
    else next = `${col}${row}`;
    inp.value = v.slice(0, hit.index) + next + v.slice(hit.index + hit[0].length);
    inp.setSelectionRange(hit.index + next.length, hit.index + next.length);
  }

  /* ============================================================
   *  Excel-parity pass — methods backing the rebuilt keyboard map
   *  and the toolbar/menu commands added alongside it. Several of
   *  these (autosum, openShortcutsHelp, sortColumnHeader, …) were
   *  referenced by command() / onKey but never implemented — the
   *  "most shortcuts don't exist" bug.
   * ============================================================ */

  /* ---- Alt+= — AutoSum (was referenced but undefined) ---- */
  autosum() { return this.insertSum(); }

  /* ---- F9 — recalculate all formulas ---- */
  recalc() { this.engine.recalcAll(); this.save(); this.render(); toast('Recalculated'); }

  /* ---- Ctrl+Shift+L — toggle AutoFilter on/off like Excel ---- */
  toggleFilter() { if (this.sheet().filter) return this.removeFilter(); this.createFilter(); }

  /* ---- Alt+Down — open dropdown validation or filter menu on active cell ---- */
  openActiveDropdown() {
    const { r, c } = this.active; const td = this.cellAt(r, c);
    const dv = this.validationAt(this.sid(), r, c);
    if (dv && dv.kind === 'list' && td) return this.openListDropdown(r, c, td);
    const f = this.sheet().filter;
    if (f && r === f.range.r1 && c >= f.range.c1 && c <= f.range.c2) { const ft = td?.querySelector('.ms-filt'); if (ft) return this.openFilterMenu(c, ft); }
  }

  /* ---- Shift+F10 — context menu at the active cell ---- */
  openContextAtActive() {
    const td = this.cellAt(this.active.r, this.active.c);
    const r = td ? td.getBoundingClientRect() : this.scrollEl.getBoundingClientRect();
    menus.showContextMenu(this, r.left + 8, r.bottom - 2, 'cell');
  }

  /* ---- Ctrl+F1 — hide/show the menu bar + toolbar (Excel's ribbon toggle) ---- */
  toggleToolbarChrome() {
    this._chromeHidden = !this._chromeHidden;
    this.host.querySelector('.ms')?.classList.toggle('ms-chrome-hidden', this._chromeHidden);
    toast(this._chromeHidden ? 'Toolbar hidden — Ctrl+F1 to bring it back' : 'Toolbar shown');
  }

  /* ---- Ctrl+; / Ctrl+Shift+; — insert today's date / current time ---- */
  insertToday(kind) {
    const d = new Date(); const pad = (n) => String(n).padStart(2, '0');
    const val = kind === 'time' ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
    if (this.editing) { const inp = this._activeInput(); const s = inp.selectionStart ?? inp.value.length; inp.value = inp.value.slice(0, s) + val + inp.value.slice(inp.selectionEnd ?? s); inp.setSelectionRange(s + val.length, s + val.length); this.syncFromInput(inp); return; }
    if (this.guardProtected(this.active.r, this.active.c)) return;
    this.pushUndo(); this.engine.setRaw(this.sid(), this.active.r, this.active.c, val); this.save(); this.render();
  }

  /* ---- Ctrl+' / Ctrl+" — copy formula / value from the cell above ---- */
  copyFromAbove(values) {
    const { r, c } = this.active; if (r === 0) return;
    if (this.guardProtected(r, c)) return;
    const sid = this.sid();
    const raw = values ? String(this.engine.getValue(sid, r - 1, c) ?? '') : this.engine.getRaw(sid, r - 1, c);
    this.pushUndo(); this.engine.setRaw(sid, r, c, raw ?? ''); this.save(); this.render();
  }

  /* ---- Ctrl+Enter (grid mode) — fill selection with the active cell ---- */
  fillSelectionWithActive() {
    const { r1, c1, r2, c2 } = this.rect(); if (r1 === r2 && c1 === c2) return this.beginEdit();
    const sid = this.sid(); const src = this.active; const sh = this.sheet();
    const raw0 = this.engine.getRaw(sid, src.r, src.c);
    const list = [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
      if ((r === src.r && c === src.c) || sh.isProtected(r, c)) continue;
      let raw = raw0; if (raw && raw[0] === '=') raw = this.engine.translateFormula(raw, r - src.r, c - src.c);
      list.push({ r, c, raw });
    }
    if (!list.length) return;
    this.pushUndo(); this.engine.setCellsBatch(sid, list); this.save(); this.render();
  }

  /* ---- Ctrl+Enter (edit mode) — commit the entry to every selected cell ---- */
  commitFillSelection() {
    if (!this.editing) return;
    if (this.crossSheet) return this.commitEdit();
    const o = this.editOrigin, val = this.fx.value; const sh = this.sheet();
    const { r1, c1, r2, c2 } = this.rect();
    this.editing = false; this.editor.style.display = 'none'; this.point = null; this.ac.hide();
    this.pushUndo(); const list = [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
      if (sh.isProtected(r, c)) continue;
      let raw = val; if (raw && raw[0] === '=') raw = this.engine.translateFormula(raw, r - o.r, c - o.c);
      list.push({ r, c, raw });
    }
    this.engine.setCellsBatch(o.sid, list); this.save(); this.render();
  }

  /* ---- Ctrl+Shift+V / Ctrl+Alt+V — Paste Special dialog (Excel) ---- */
  openPasteSpecial() {
    if (!this.clip) { toast('Nothing to paste — copy a range first (Ctrl+C)'); return; }
    const opts = [
      ['paste',                 'All',                'Formulas, values and formatting'],
      ['pasteValuesOnly',       'Values only',        'Computed values — no formulas, no formatting'],
      ['pasteFormatOnly',       'Formats only',       'Style and number format, values untouched'],
      ['pasteFormulasOnly',     'Formulas only',      'Exactly as copied, no reference shifting'],
      ['pasteTransposed',       'Transpose',          'Swap rows and columns'],
      ['pasteValuesAndFormat',  'Values & formats',   'Values plus styling, no formulas'],
      ['pasteAllExceptBorders', 'All except borders', 'Everything but border styling'],
    ];
    const m = this.modal(`<h3>Paste special</h3><div class="ms-ps-list">${opts.map(([cmd, label, hint]) => `<button class="ms-ps-opt" data-ps="${cmd}"><b>${label}</b><span>${hint}</span></button>`).join('')}</div><div class="modal-actions"><button class="btn btn-ghost" id="psClose">Cancel</button></div>`);
    m.querySelector('#psClose').onclick = () => m.remove();
    m.querySelectorAll('[data-ps]').forEach((b) => b.onclick = () => { m.remove(); this.command(b.dataset.ps); this.focusGrid(); });
  }

  /* ---- Ctrl+Shift+Plus — Insert dialog (cells / entire row / column) ---- */
  insertCellsDialog() {
    const opts = [
      ['insertCellsShiftDown',  'Shift cells down',  'Insert blank cells, push existing ones down'],
      ['insertCellsShiftRight', 'Shift cells right', 'Insert blank cells, push existing ones right'],
      ['insRowAbove',           'Entire row',        `Insert ${this.selRows()} row(s) above the selection`],
      ['insColLeft',            'Entire column',     `Insert ${this.selCols()} column(s) left of the selection`],
    ];
    const m = this.modal(`<h3>Insert</h3><div class="ms-ps-list">${opts.map(([cmd, label, hint]) => `<button class="ms-ps-opt" data-ps="${cmd}"><b>${label}</b><span>${hint}</span></button>`).join('')}</div><div class="modal-actions"><button class="btn btn-ghost" id="icClose">Cancel</button></div>`);
    m.querySelector('#icClose').onclick = () => m.remove();
    m.querySelectorAll('[data-ps]').forEach((b) => b.onclick = () => { m.remove(); this.command(b.dataset.ps); this.focusGrid(); });
  }

  /* ---- Ctrl+Minus / Shift+Delete — Delete dialog ---- */
  deleteCellsDialog() {
    const opts = [
      ['deleteCellsShiftUp',   'Shift cells up',   'Remove cells, pull the ones below up'],
      ['deleteCellsShiftLeft', 'Shift cells left', 'Remove cells, pull the ones to the right left'],
      ['delRow',               'Entire row',       `Delete ${this.selRows()} selected row(s)`],
      ['delCol',               'Entire column',    `Delete ${this.selCols()} selected column(s)`],
    ];
    const m = this.modal(`<h3>Delete</h3><div class="ms-ps-list">${opts.map(([cmd, label, hint]) => `<button class="ms-ps-opt" data-ps="${cmd}"><b>${label}</b><span>${hint}</span></button>`).join('')}</div><div class="modal-actions"><button class="btn btn-ghost" id="dcClose">Cancel</button></div>`);
    m.querySelector('#dcClose').onclick = () => m.remove();
    m.querySelectorAll('[data-ps]').forEach((b) => b.onclick = () => { m.remove(); this.command(b.dataset.ps); this.focusGrid(); });
  }

  /* ---- Ctrl+? — searchable shortcuts reference (was undefined) ---- */
  openShortcutsHelp() {
    const G = [
      ['Navigation', [
        ['Arrow keys', 'Move one cell'], ['Ctrl+Arrow', 'Jump to edge of data'], ['Page Up / Down', 'Move one screen up / down'],
        ['Alt+Page Up / Down', 'Move one screen left / right'], ['Tab / Shift+Tab', 'Move right / left'], ['Enter / Shift+Enter', 'Move down / up'],
        ['Ctrl+Home', 'Go to A1'], ['Ctrl+End', 'Go to last used cell'], ['Home', 'Start of row'],
        ['Ctrl+G or F5', 'Go To dialog'], ['Ctrl+Backspace', 'Scroll back to active cell'],
      ]],
      ['Selection', [
        ['Shift+Arrow', 'Extend selection'], ['Ctrl+Shift+Arrow', 'Extend to edge of data'], ['Shift+Page Up / Down', 'Extend one screen'],
        ['Shift+Space', 'Select row'], ['Ctrl+Space', 'Select column'], ['Ctrl+Shift+Space', 'Select data region'],
        ['Ctrl+A', 'Select all'], ['Ctrl+Shift+Home / End', 'Extend to A1 / last cell'],
      ]],
      ['Editing', [
        ['F2', 'Edit cell'], ['Delete / Backspace', 'Clear contents'], ['Ctrl+X / C / V', 'Cut / Copy / Paste'],
        ['Ctrl+Shift+V', 'Paste special dialog'], ['Ctrl+Z / Y', 'Undo / Redo'], ['Ctrl+D / R', 'Fill down / right'],
        ['Ctrl+Enter', 'Fill selection with entry'], ['Alt+Enter', 'New line inside the cell'], ['Ctrl+;', "Insert today's date"], ['Ctrl+Shift+;', 'Insert current time'],
        ["Ctrl+'", 'Copy formula from above'], ['Ctrl+Shift+"', 'Copy value from above'], ['Alt+=', 'AutoSum'],
        ['Ctrl+Shift++', 'Insert cells dialog'], ['Ctrl+-', 'Delete cells dialog'], ['F4 (editing)', 'Cycle $A$1 reference types'],
        ['F9', 'Recalculate'], ['F3', 'Named ranges'],
      ]],
      ['Formatting', [
        ['Ctrl+B / I / U', 'Bold / Italic / Underline'], ['Alt+Shift+5', 'Strikethrough'], ['Ctrl+1', 'Format cells dialog'],
        ['Ctrl+Shift+1…6', 'Number / Time / Date / Currency / Percent / Scientific'], ['Ctrl+Shift+~', 'General format'],
        ['Ctrl+Shift+&', 'Outline border'], ['Ctrl+Shift+-', 'Remove borders'], ['Ctrl+Shift+X or Ctrl+\\', 'Clear formatting'],
      ]],
      ['Data & view', [
        ['Ctrl+Shift+L', 'Toggle filter'], ['Ctrl+Shift+T', 'Create filtered table'], ['Alt+Down', 'Open dropdown / filter menu'],
        ['Ctrl+9 / Ctrl+0', 'Hide rows / columns'], ['Ctrl+Shift+9 / 0', 'Unhide rows / columns'],
        ['Ctrl+`', 'Show formulas'], ['Ctrl+F1', 'Toggle toolbar'], ['Shift+F11', 'New sheet'], ['F11', 'Insert chart (dashboard)'],
        ['Ctrl+Alt+D', 'Remove duplicates'],
      ]],
      ['File, find & more', [
        ['Ctrl+S', 'Save workbook'], ['Ctrl+P', 'Print'], ['Ctrl+O', 'Import a CSV file'], ['Ctrl+N', 'New sheet (browser may reserve)'],
        ['Ctrl+F / Ctrl+H', 'Find / Find & replace'],
        ['Ctrl+K', 'Insert link'], ['Ctrl+Alt+C', 'Insert comment'], ['Shift+F2', 'Insert note'],
        ['Shift+F10', 'Context menu'], ['Ctrl+?', 'This dialog'],
      ]],
      ['Alt sequences (press keys one after another)', [
        ['Alt, H, O, I / H', 'Autofit column width / row height'], ['Alt, H, D, C / R', 'Delete column / row'],
        ['Alt, H, I, C / R', 'Insert column / row'], ['Alt, D, S', 'Sort dialog'],
        ['Alt, D, F, F / R', 'Filter on / off'], ['Alt, W, F, F / U', 'Freeze at cell / unfreeze'],
        ['Alt, V, Z, O', 'Zoom to exact %'], ['Alt, F, P / S / O / N', 'Print / Save / Import / New sheet'],
        ['Alt+E / I / O / A / W…', 'Open Edit / Insert / Format / Data / View menu'],
        ['Alt+1 … Alt+9', 'Trigger the Nth toolbar button'],
      ]],
    ];
    const body = G.map(([sec, rows]) => `<div class="ms-kbd-sec">${sec}</div>` + rows.map(([kb, d]) => `<div class="ms-kbd-row"><kbd>${kb}</kbd><span>${d}</span></div>`).join('')).join('');
    const m = this.modal(`<h3>Keyboard shortcuts</h3><input id="kbdFilter" placeholder="Filter shortcuts…" style="width:100%;margin-bottom:8px"><div class="ms-kbd-list" id="kbdList">${body}</div><div class="modal-actions"><button class="btn btn-primary" id="kbdClose">Done</button></div>`);
    m.querySelector('#kbdClose').onclick = () => m.remove();
    const inp = m.querySelector('#kbdFilter'); inp.focus();
    inp.addEventListener('input', () => {
      const q = inp.value.trim().toLowerCase();
      m.querySelectorAll('.ms-kbd-row').forEach((row) => { row.style.display = !q || row.textContent.toLowerCase().includes(q) ? '' : 'none'; });
      m.querySelectorAll('.ms-kbd-sec').forEach((sec) => {
        let el = sec.nextElementSibling, any = false;
        while (el && el.classList.contains('ms-kbd-row')) { if (el.style.display !== 'none') any = true; el = el.nextElementSibling; }
        sec.style.display = any ? '' : 'none';
      });
    });
  }

  /* ---- previously referenced by menus/context menus but undefined ---- */
  sortColumnHeader(c, dir) {
    const ext = this.usedExtent();
    if (ext.r < 1) { toast('Nothing to sort'); return; }
    this.sortRangeBy({ r1: 0, c1: 0, r2: ext.r, c2: ext.c }, c, dir); // row 0 treated as header
  }
  filterByCellValue(r, c) {
    const sh = this.sheet(); const sid = sh.id; const ext = this.usedExtent();
    this.pushUndo();
    if (!sh.filter) sh.filter = { range: { r1: 0, c1: 0, r2: ext.r, c2: ext.c }, cols: {} };
    sh.growFilter(); const f = sh.filter; const keep = this.engine.getDisplay(sid, r, c);
    const hide = []; const seen = new Set();
    for (let rr = f.range.r1 + 1; rr <= f.range.r2; rr++) { const v = this.engine.getDisplay(sid, rr, c); if (v !== keep && !seen.has(v)) { seen.add(v); hide.push(v); } }
    f.cols[c] = { hidden: hide };
    this.save(); this.render();
  }
  copyCellReference(r, c) {
    const ref = this.sheet().name + '!' + addrToA1(r, c);
    try { navigator.clipboard?.writeText(ref); } catch {}
    toast('Copied reference ' + ref);
  }
  randomizeSel() {
    const { r1, c1, r2, c2 } = this.rect(); if (r1 === r2) { toast('Select multiple rows to randomize'); return; }
    const sh = this.sheet(); this.pushUndo();
    const rows = []; for (let r = r1; r <= r2; r++) { const o = {}; for (let c = c1; c <= c2; c++) o[c] = sh.getCellObj(r, c); rows.push(o); }
    for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]]; }
    for (let i = 0; i < rows.length; i++) for (let c = c1; c <= c2; c++) sh.setCellObj(r1 + i, c, rows[i][c]);
    this.engine.recalcAll(); this.save(); this.render();
  }
  splitTextToColumns() {
    const sep = prompt('Separator', ','); if (sep == null || sep === '') return;
    const { r1, c1, r2 } = this.rect(); const sid = this.sid(); const sh = this.sheet(); const list = [];
    for (let r = r1; r <= r2; r++) {
      const raw = String(this.engine.getValue(sid, r, c1) ?? ''); if (!raw.includes(sep)) continue;
      raw.split(sep).forEach((part, i) => { if (c1 + i < sh.cols) list.push({ r, c: c1 + i, raw: part.trim() }); });
    }
    if (!list.length) { toast('No separator found in the selection'); return; }
    this.pushUndo(); this.engine.setCellsBatch(sid, list); this.save(); this.render();
  }
  downloadXlsx() { this.exportCSV(); toast('Exported as CSV — native .xlsx export isn’t bundled yet'); }

  /* ============================================================
   *  Alt ribbon key sequences (Excel's Alt+H,O,I style chords) +
   *  Ctrl+O import + Alt+Enter support methods.
   * ============================================================ */

  // Nested chord table. String leaf = action; nested object = more keys;
  // '' leaf = fallback when the chord times out (usually opens a menu).
  chordTable() {
    return {
      H: { O: { I: 'resizeColFit', H: 'resizeRowFit' }, D: { C: 'delCol', R: 'delRow' }, I: { C: 'insColLeft', R: 'insRowAbove' }, '': 'menu:format' },
      D: { S: 'sortDialog', F: { F: 'createFilter', R: 'removeFilter' }, '': 'menu:data' },
      A: { S: { S: 'sortDialog' }, '': 'menu:data' },
      W: { F: { F: 'freezeHere', U: 'unfreeze' }, I: 'menu:view', '': 'menu:view' },
      V: { Z: { O: 'zoomPrompt' }, '': 'menu:view' },
      F: { P: 'print', S: 'saveNow', O: 'importFile', N: 'addSheet', I: 'openSettings', T: 'print', '': 'menu:file' },
      E: { '': 'menu:edit' },
      I: { '': 'menu:insert' },
      N: { '': 'menu:insert' },
      O: { '': 'menu:format' },
      P: { '': 'menu:format' },
      M: { '': 'openFunctionBrowser' },
      R: { '': 'menu:tools' },
      T: { '': 'menu:tools' },
    };
  }
  startChord(letter) {
    const node = this.chordTable()[letter];
    if (!node) return;
    if (typeof node === 'string') return this.runChord(node);
    this._chordNode = node; this._chordKeys = [letter];
    this.showChordHint();
    // No continuation within 2s → run the fallback (open the matching menu).
    this._chordTimer = setTimeout(() => { const fb = this._chordNode && this._chordNode['']; this.clearChord(); if (fb) this.runChord(fb); }, 2000);
  }
  clearChord() {
    if (this._chordTimer) { clearTimeout(this._chordTimer); this._chordTimer = null; }
    this._chordNode = null; this._chordKeys = [];
    document.getElementById('msChordHint')?.remove();
  }
  showChordHint() {
    if (this._chordTimer) { clearTimeout(this._chordTimer); this._chordTimer = setTimeout(() => { const fb = this._chordNode && this._chordNode['']; this.clearChord(); if (fb) this.runChord(fb); }, 2000); }
    let el = document.getElementById('msChordHint');
    if (!el) { el = document.createElement('div'); el.id = 'msChordHint'; el.className = 'ms-chord-hint'; document.body.appendChild(el); }
    const nextKeys = Object.keys(this._chordNode || {}).filter((x) => x !== '');
    el.innerHTML = `<b>Alt, ${this._chordKeys.join(', ')}</b> — next: ${nextKeys.map((x) => `<kbd>${x}</kbd>`).join(' ')} <span>Esc to cancel</span>`;
  }
  runChord(action) {
    if (action.startsWith('menu:')) {
      const btn = this.host.querySelector(`.ms-menu-btn[data-menu="${action.slice(5)}"]`);
      if (btn) btn.click();
      return;
    }
    switch (action) {
      case 'sortDialog': return this.openSortDialog();
      case 'freezeHere': return this.freezeHere();
      case 'zoomPrompt': return this.zoomPrompt();
      case 'importFile': return this.importFilePrompt();
      default: return this.command(action);
    }
  }
  // Alt+1..9 — Excel's quick-access toolbar: trigger the Nth toolbar button.
  quickAccess(n) {
    const btns = [...this.host.querySelectorAll('.cmdbar-left .cmdbar-btn')];
    const b = btns[n - 1]; if (b) b.click();
  }
  // Alt+D,S / Alt+A,S,S — Excel opens the Sort dialog.
  openSortDialog() {
    const opts = [
      ['sortAsc',  'Sort A → Z', 'Ascending, by the active column of the selection'],
      ['sortDesc', 'Sort Z → A', 'Descending, by the active column of the selection'],
    ];
    const m = this.modal(`<h3>Sort</h3><div class="ms-ps-list">${opts.map(([cmd, label, hint]) => `<button class="ms-ps-opt" data-ps="${cmd}"><b>${label}</b><span>${hint}</span></button>`).join('')}</div><div class="modal-actions"><button class="btn btn-ghost" id="soClose">Cancel</button></div>`);
    m.querySelector('#soClose').onclick = () => m.remove();
    m.querySelectorAll('[data-ps]').forEach((b) => b.onclick = () => { m.remove(); this.command(b.dataset.ps); this.focusGrid(); });
  }
  // Alt+W,F,F — freeze panes at the active cell (rows above + columns left).
  freezeHere() {
    this.pushUndo();
    this.sheet().frozen = { rows: this.active.r, cols: this.active.c };
    this.save(); this.render();
    toast(this.active.r || this.active.c ? 'Panes frozen at the active cell' : 'Nothing to freeze at A1');
  }
  // Alt+V,Z,O — zoom to an exact percentage.
  zoomPrompt() {
    const v = prompt('Zoom % (25–400)', this.sheet().zoom || 100); if (v == null) return;
    this.setZoom(clamp(parseInt(v, 10) || 100, 25, 400));
  }
  // Ctrl+O / Alt+F,O — import a CSV/TSV file into a new sheet.
  // Unified file open: CSV/TSV and full-fidelity XLSX both flow through the
  // one import engine (public/mono/import). Each imported sheet is appended so
  // the user keeps their current tabs.
  importFilePrompt() {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.csv,.tsv,.txt,.xlsx,.xlsm';
    inp.onchange = async () => {
      const f = inp.files && inp.files[0]; if (!f) return;
      try {
        toast('Importing ' + f.name + '…');
        const image = await importFileImage(f);
        const total = (image.sheets || []).reduce((n, s) => n + Object.keys(s.cells || {}).length, 0);
        if (!image.sheets || !image.sheets.length || !total) { toast('Nothing to import'); return; }
        this.commitIfEditing(); this.pushUndo();
        const ids = appendImageSheets(this.wb, image);
        if (ids.length) this.onTab(ids[0]);
        this.active = { r: 0, c: 0 }; this.anchor = { r: 0, c: 0 }; this.selKind = 'cell';
        this.engine.recalcAll(); this.save(); this.render(); this.notifySheetListChange();
        toast(`Imported ${image.sheets.length} sheet(s) from ${f.name}`);
      } catch (e) {
        toast('Import failed: ' + (e && e.message || e));
      }
    };
    inp.click();
  }
  parseCSV(text, sep = ',') {
    const rows = []; let row = []; let cur = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === sep) { row.push(cur); cur = ''; }
      else if (ch === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
      else if (ch === '\r') { /* ignore */ }
      else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every((v) => v === '')) rows.pop();
    return rows;
  }

  /* The second half of the undo safety net (the first is in undoJournal.js,
     for cells). Sheet SETTINGS - a view's configuration, a filter, frozen
     panes, a chart - are plain properties, so nothing can intercept a write
     to them; code is supposed to call pushUndo() first. Where it did not (the
     Kanban/Calendar/Gallery views change their own settings and then just
     save), the change used to be saved with no way back.
     Every render remembers what the active sheet's settings look like. A
     save() that arrives with no transaction open and different settings is
     exactly that unrecorded change, and becomes an undo step here.
     rows/cols are left out: a formula's spill grows them on its own. */
  _metaJson() { const sh = this.sheet(), o = {}; for (const k of META_KEYS) if (k !== 'rows' && k !== 'cols') o[k] = sh[k]; return JSON.stringify(o); }
  _rebaseMeta() { try { this._metaBase = { sid: this.sid(), json: this._metaJson() }; } catch { this._metaBase = null; } }
  _catchUnrecordedMeta() {
    const base = this._metaBase;
    if (!base || this.destroyed || (this._journal && this._journal.open) || base.sid !== this.sid()) return;
    const now = this._metaJson();
    if (now === base.json) return;
    const sh = this.sheet(), before = JSON.parse(base.json);
    before.rows = sh.rows; before.cols = sh.cols;
    this.undoStack.push({
      label: '', meta: new Map([[sh.id, before]]), cells: new Map(), struct: [], removedSheets: [], sheetsMoved: false,
      sheetIds: this.wb.sheets.map((x) => x.id), activeSheetId: this.wb.activeSheetId, wbName: this.wb.name,
      namedRanges: JSON.parse(JSON.stringify(this.wb.namedRanges || {})), devMeta: JSON.parse(JSON.stringify(this.wb.devMeta || [])), theme: JSON.parse(JSON.stringify(this.wb.theme || null)),
    });
    while (this.undoStack.length > MonoGrid.UNDO_DEPTH) this.undoStack.shift();
    this.redoStack = [];
    this._metaBase = { sid: base.sid, json: now };
  }
  save() { this._catchUnrecordedMeta(); this._findStale(); this.onChange(this.wb); }
}
// Macro recorder: the code Sheets' own recorder writes for each command.
MonoGrid.RECORDABLE = {
  bold: (g) => "spreadsheet.getActiveRangeList().setFontWeight('" + ((g.sheet().getStyle(g.active.r, g.active.c) || {}).b ? 'normal' : 'bold') + "');",
  italic: (g) => "spreadsheet.getActiveRangeList().setFontStyle('" + ((g.sheet().getStyle(g.active.r, g.active.c) || {}).i ? 'normal' : 'italic') + "');",
  underline: (g) => "spreadsheet.getActiveRangeList().setFontLine('" + ((g.sheet().getStyle(g.active.r, g.active.c) || {}).u ? 'none' : 'underline') + "');",
  strike: (g) => "spreadsheet.getActiveRangeList().setFontLine('" + ((g.sheet().getStyle(g.active.r, g.active.c) || {}).s ? 'none' : 'line-through') + "');",
  alignL: () => "spreadsheet.getActiveRangeList().setHorizontalAlignment('left');",
  alignC: () => "spreadsheet.getActiveRangeList().setHorizontalAlignment('center');",
  alignR: () => "spreadsheet.getActiveRangeList().setHorizontalAlignment('right');",
  vAlignTop: () => "spreadsheet.getActiveRangeList().setVerticalAlignment('top');",
  vAlignMiddle: () => "spreadsheet.getActiveRangeList().setVerticalAlignment('middle');",
  vAlignBottom: () => "spreadsheet.getActiveRangeList().setVerticalAlignment('bottom');",
  wrapWrap: () => "spreadsheet.getActiveRangeList().setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP);",
  wrapClip: () => "spreadsheet.getActiveRangeList().setWrapStrategy(SpreadsheetApp.WrapStrategy.CLIP);",
  wrapOverflow: () => "spreadsheet.getActiveRangeList().setWrapStrategy(SpreadsheetApp.WrapStrategy.OVERFLOW);",
  nfPercent: () => "spreadsheet.getActiveRangeList().setNumberFormat('0.00%');",
  nfNumber: () => "spreadsheet.getActiveRangeList().setNumberFormat('#,##0.00');",
  nfDate: () => "spreadsheet.getActiveRangeList().setNumberFormat('dd/MM/yyyy');",
  nfTime: () => "spreadsheet.getActiveRangeList().setNumberFormat('HH:mm:ss');",
  nfScientific: () => "spreadsheet.getActiveRangeList().setNumberFormat('0.00E+00');",
  clearFormat: () => 'spreadsheet.getActiveRangeList().clearFormat();',
  deleteValues: () => 'spreadsheet.getActiveRangeList().clear({contentsOnly: true, skipFilteredRows: true});',
  freezeRow: () => 'spreadsheet.getActiveSheet().setFrozenRows(1);',
  freezeCol: () => 'spreadsheet.getActiveSheet().setFrozenColumns(1);',
  unfreeze: () => 'spreadsheet.getActiveSheet().setFrozenRows(0);\n  spreadsheet.getActiveSheet().setFrozenColumns(0);',
  sortAsc: (g) => 'spreadsheet.getActiveRange().sort({column: ' + (g.active.c + 1) + ', ascending: true});',
  sortDesc: (g) => 'spreadsheet.getActiveRange().sort({column: ' + (g.active.c + 1) + ', ascending: false});',
  merge: () => 'spreadsheet.getActiveRange().merge();',
  unmerge: () => 'spreadsheet.getActiveRange().breakApart();',
  trimWhitespace: () => 'spreadsheet.getActiveRange().trimWhitespace();',
  removeDuplicates: () => 'spreadsheet.getActiveRange().removeDuplicates();',
};
export default MonoGrid;
