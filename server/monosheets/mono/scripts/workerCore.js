// ============================================================
//  Mono Scripts — the script worker (what runs inside it)
//  ------------------------------------------------------------
//  In a browser, user code never runs on the page. It runs here, in a Web
//  Worker (scriptWorker.js is the entry): a thread with no DOM, no cookies
//  and, by its own Content-Security-Policy, no network. The page terminates
//  it when a run passes its time limit. Its only way out is messages, and the
//  page treats every one of them as untrusted (workerRuntime.js).
//
//  THE LAZY TWIN
//  The worker holds a copy ("twin") of the workbook, but only of the sheets
//  a script actually touches. Every sheet is known by its settings (name,
//  size, merges, ...); its CELLS are fetched from the page the first time
//  anything reads them - the script, or a formula in a loaded sheet that
//  names it (so a loaded sheet always has everything it depends on). The
//  page sends the cells with the values its own engine already computed, so
//  loading a sheet parses formulas but evaluates nothing. Between runs the
//  page sends the cells that changed since (edits the grid recorded), and
//  the twin recalculates their dependents itself.
//
//  A RUN IS A PREVIEW
//  Every run here is a preview run: the runtime plays the script against the
//  twin, works out the list of changes, rolls the twin back, and hands the
//  page ONE forward step. Run applies it straight away, Preview shows it
//  first; either way the page applies it through the same undo journal the
//  grid uses: one undo step, one save, one redraw. The twin then gets those
//  cells back like any other edit, so it never has to be trusted to be right.
//
//  CUSTOM FUNCTIONS
//  The page's engine cannot wait for a worker in the middle of a
//  recalculation, so it does not: it collects the calls it has no answer for
//  ("batched per recalculation"), this worker runs the batch with the usual
//  limits (30 s a call, one budget for the batch, read-only), and the page
//  recalculates the cells that asked. See WorkerRuntime.invokeCustom.
// ============================================================
import { MonoWorkbook, MonoSheet } from '../model/workbook.js';
import { META_KEYS, UndoJournal, setActiveJournal } from '../model/undoJournal.js';
import { Engine } from '../engine/engine.js';
import { Graph } from '../engine/depgraph.js';
import { err } from '../engine/errors.js';
import { ScriptRuntime } from './runtime.js';

const NO_SYNC = 'This needs an answer from the page while the script waits, which this browser session cannot give (the Mono server must send its cross-origin isolation headers, and the browser must support them).';

/** A synchronous call to the page over shared memory: post the request,
 *  sleep until the page writes the answer (JSON, in chunks). The same
 *  protocol as the server runner's (src/scriptRunner/worker.mjs). */
const { wait, load, store } = typeof Atomics !== 'undefined' ? Atomics : {};     // taken now: the worker entry removes the global
export function makeCall(sab, post) {
  const ctrl = new Int32Array(sab, 0, 4), data = new Uint8Array(sab, 16);
  const dec = new TextDecoder();
  return (op, args) => {
    store(ctrl, 0, 0);
    post({ t: 'call', op, args });
    let text = '';
    for (;;) {
      wait(ctrl, 0, 0);
      const state = load(ctrl, 0);
      text += dec.decode(data.slice(0, ctrl[1]), { stream: state !== 2 });     // slice: a decoder will not read shared memory
      if (state === 2) break;
      store(ctrl, 0, 0);
      post({ t: 'next' });
    }
    const out = JSON.parse(text);
    if (out && out.__error) throw new Error(out.__error);
    return out;
  };
}

/** The same call where there is no shared memory (Safari): a synchronous
 *  request to the Mono server, which holds it until this worker's own page
 *  posts the answer (src/scriptBridge.js). XHR is handed in because the
 *  worker entry removes it from the global object. */
export function makeBridgeCall({ url, csrf, token }, post, XHR) {
  let n = 0;
  return (op, args) => {
    const id = ++n;
    post({ t: 'call', n: id, op, args });
    for (;;) {
      const x = new XHR();
      x.open('POST', url + 'wait', false);
      x.setRequestHeader('Content-Type', 'application/json'); x.setRequestHeader('X-Mono-CSRF', csrf);
      x.send(JSON.stringify({ token, n: id }));
      if (x.status !== 200) throw new Error('The page could not be reached for an answer (' + x.status + ').');
      const b = JSON.parse(x.responseText);
      if (b.retry) continue;                       // still waiting (a dialog left open): ask again
      const out = JSON.parse(b.value);
      if (out && out.__error) throw new Error(out.__error);
      return out;
    }
  };
}

const safe = (v) => { try { return v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch { return String(v); } };
const revive = (v) => (v && v.__error ? err(v.type, v.message) : v);
const formulaCells = (sh, fn) => {
  for (const [k, cell] of sh.cells) {
    const raw = cell && cell.raw;
    if (typeof raw !== 'string' || raw.charCodeAt(0) !== 61) continue;      // 61 = '='
    const i = k.indexOf(',');
    fn(+k.slice(0, i), +k.slice(i + 1), k);
  }
};

/* ---------- the twin's cells ----------
   A Map-shaped store ("r,c" -> { raw?, st?, nf?, note?, cm? }) that holds a
   sheet the way the page sent it: sorted positions plus, per cell, an index
   into tables of distinct values, styles and formats. About 20 bytes a cell
   instead of ~300 as objects: your 463,661-cell workbook is ~15 MB in the
   worker, not ~210 MB. A script's own writes go in an ordinary Map on top.
   Like the tiled CellStore, get() builds a fresh object: change it, then set(). */
const POS = (k) => { const i = k.indexOf(','); return +k.slice(0, i) * 65536 + +k.slice(i + 1); };
const KEY = (p) => Math.floor(p / 65536) + ',' + (p % 65536);
export class PackedStore {
  constructor({ keys, raw, st, nf, tab, styles, nfs, extra }) {
    const n = keys.length, order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    order.sort((a, b) => keys[a] - keys[b]);
    this._k = new Float64Array(n); this._raw = new Int32Array(n); this._st = new Int32Array(n); this._nf = new Int32Array(n);
    for (let i = 0; i < n; i++) { const j = order[i]; this._k[i] = keys[j]; this._raw[i] = raw[j]; this._st[i] = st[j]; this._nf[i] = nf[j]; }
    this._tab = tab; this._styles = styles; this._nfs = nfs;
    this._extra = new Map(Object.entries(extra || {}));
    this._over = new Map();        // written here: key -> cell, or null when deleted
    this.size = n;
    // Formula cells are real objects from the start: the engine rewrites
    // their text in place when rows or columns move. They are few.
    for (let i = 0; i < n; i++) { const v = this._raw[i] >= 0 ? tab[this._raw[i]] : null; if (typeof v === 'string' && v.charCodeAt(0) === 61) { const k = KEY(this._k[i]); this._over.set(k, this._cell(i, k)); } }
  }
  _find(k) {
    const p = POS(k), a = this._k; let lo = 0, hi = a.length - 1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (a[m] < p) lo = m + 1; else if (a[m] > p) hi = m - 1; else return m; }
    return -1;
  }
  _cell(i, k) {
    const out = {};
    if (this._raw[i] >= 0) out.raw = this._tab[this._raw[i]];
    if (this._st[i] >= 0) out.st = this._styles[this._st[i]];
    if (this._nf[i] >= 0) out.nf = this._nfs[this._nf[i]];
    if (this._extra.size) { const x = this._extra.get(k); if (x) { if (x.note) out.note = x.note; if (x.cm) out.cm = x.cm; } }
    return out;
  }
  get(k) {
    if (this._over.size) { const o = this._over.get(k); if (o !== undefined) return o === null ? undefined : o; }
    const i = this._find(k); return i < 0 ? undefined : this._cell(i, k);
  }
  has(k) { const o = this._over.get(k); return o !== undefined ? o !== null : this._find(k) >= 0; }
  set(k, v) { if (!this.has(k)) this.size++; this._over.set(k, v); return this; }
  delete(k) {
    if (!this.has(k)) return false;
    this.size--;
    if (this._find(k) >= 0) this._over.set(k, null); else this._over.delete(k);
    return true;
  }
  clear() { this._k = new Float64Array(0); this._extra.clear(); this._over.clear(); this.size = 0; }
  * entries() {
    const a = this._k, over = this._over;
    for (let i = 0; i < a.length; i++) { const k = KEY(a[i]); if (over.size && over.has(k)) continue; yield [k, this._cell(i, k)]; }
    for (const e of over) if (e[1] !== null) yield e;
  }
  [Symbol.iterator]() { return this.entries(); }
  * keys() { for (const e of this.entries()) yield e[0]; }
  * values() { for (const e of this.entries()) yield e[1]; }
  forEach(cb, thisArg) { for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this); }
}

/**
 * post(message): to the page.
 * call(op, args): synchronous answer from the page, or null when there is no
 *   shared memory (then the page sends every sheet up front and services
 *   that need an answer throw).
 * later(fn): run fn in a NEW task. A job's result is only posted from there,
 *   so the page never accepts a result while script code is still running in
 *   a promise callback; code that never lets go is terminated instead.
 */
export function createScriptWorker({ post, call, later }) {
  let wb = null, engine = null, rt = null, ctx = { has: {} }, fx = {}, filesSig = null;
  const loaded = new Set();          // sheet ids whose cells are here
  const preload = new Map();         // sheet id -> cells sent ahead (no shared memory)
  const stats = { loads: 0 };
  // Cells this job recalculated. A sheet loaded later carries the page's
  // values from BEFORE the job, so its formulas are caught up from these.
  let runSeeds = new Set(), depth = 0, redo = false;
  const asked = new Set();           // cells whose dependents the page was already asked for (this job)
  const farDeps = new Set();           // formulas a write reached in sheets that are not loaded
  const canSync = () => !!(call && call());
  const stray = new UndoJournal();   // catches writes made after a run ended
  const sync = (op, args) => { const f = call && call(); if (!f) throw new Error(NO_SYNC); return f(op, args); };
  const byId = (id) => wb.sheets.find((s) => s.id === id);

  /* ---------- the twin ---------- */
  function stub(id, meta) {
    const sh = new MonoSheet({ id, ...meta });
    Object.defineProperty(sh, 'cells', {
      configurable: true, enumerable: true,
      get() { ensure(sh, engine); return sh.cells; },
      set(v) { Object.defineProperty(sh, 'cells', { value: v, writable: true, configurable: true, enumerable: true }); loaded.add(id); },
    });
    return sh;
  }
  /** Bring a sheet's cells over, once. */
  function ensure(sh, e) {
    if (!sh || loaded.has(sh.id)) return;
    const d = Object.getOwnPropertyDescriptor(sh, 'cells');
    loaded.add(sh.id);
    if (!d || !d.get) return;                       // a sheet this run created: its cells are already here
    let p;
    try { p = preload.get(sh.id) || sync('sheet', { sid: sh.id }); } catch (e2) { loaded.delete(sh.id); throw e2; }
    preload.delete(sh.id);
    Object.defineProperty(sh, 'cells', { value: new PackedStore(p.pack), writable: true, configurable: true, enumerable: true });
    stats.loads++;
    if (e) register(e, sh, p);
  }
  /** A loaded sheet's formulas get the values the page computed, and are NOT
   *  parsed: the page already holds the whole dependency graph, so when
   *  something is written the twin asks it which formulas depend on that
   *  (TwinEngine.recompute) and parses only those. A graph of its own cost
   *  ~65 MB on your largest workbook for 33 formulas over long ranges.
   *  What is done here: the sheets these formulas name are loaded too, so the
   *  page tells the twin about edits to anything this sheet depends on.
   *  (Without a way to ask the page, every formula is parsed, as before.) */
  function register(e, sh, p) {
    const sid = sh.id, have = new Set(), need = [];
    for (const [k, v] of p.vals || []) { have.add(k); e.values.set(sid + '|' + k.replace(',', '|'), revive(v)); }
    const lazy = canSync(), others = lazy ? wb.sheets.filter((x) => x !== sh && !loaded.has(x.id)).map((x) => [x, x.name.toLowerCase() + '!', x.name.toLowerCase() + "'!"]) : [];
    const names = lazy ? Object.entries(wb.namedRanges || {}) : [];
    formulaCells(sh, (r, c, k) => {
      const key = e.key(sid, r, c);
      if (!lazy || !have.has(k) || farDeps.has(key)) { e.parseCellAt(sid, r, c); if (!have.has(k) || farDeps.delete(key)) need.push(key); return; }
      const raw = sh.cells.get(k).raw.toLowerCase();
      if (raw.includes('!')) for (const o of others) if (!loaded.has(o[0].id) && (raw.includes(o[1]) || raw.includes(o[2]))) ensure(o[0], e);
      for (const [name, nr] of names) if (!loaded.has(nr.sid) && raw.includes(name)) ensure(byId(nr.sid), e);
    });
    for (const s of p.spills || []) {
      const anchor = e.key(sid, s.r, s.c), wish = [];
      e.spills.set(anchor, { rows: s.rows, cols: s.cols, data: s.data.map((row) => row.map(revive)), sid, r: s.r, c: s.c });
      for (let dr = 0; dr < s.rows; dr++) for (let dc = 0; dc < s.cols; dc++) { if (!dr && !dc) continue; const tk = e.key(sid, s.r + dr, s.c + dc); e.spillOwner.set(tk, anchor); wish.push(tk); }
      e._setWish(anchor, wish);
    }
    for (const k of need) runSeeds.add(k);
    if (!runSeeds.size) return;
    if (depth > 0) redo = true; else e.recompute([...runSeeds]);
  }

  class TwinEngine extends Engine {
    sheetById(id) { const sh = super.sheetById(id); if (sh && !loaded.has(id)) ensure(sh, this); return sh; }
    // A formula that names a sheet depends on it: load it now, so the graph
    // has the edge before anything is written.
    resolveId(name) { const id = super.resolveId(name); if (id != null && !loaded.has(id)) ensure(super.sheetById(id), this); return id; }
    valueAt(sid, r, c) { if (reading) noteRead(sid, r, c); if (!loaded.has(sid)) this.sheetById(sid); return super.valueAt(sid, r, c); }
    getRaw(sid, r, c) { if (reading) noteRead(sid, r, c); return super.getRaw(sid, r, c); }
    /** Loaded sheets only. (The base walks every sheet's cells, which would
     *  load them all.) A sheet a formula reaches while this runs is loaded
     *  and registered on the spot. */
    recalcAll() {
      engine = this;                               // the base constructor calls this before `new` returns
      this.graph = new Graph(); this.asts.clear(); this.values.clear(); this.volatile.clear();
      this.spills.clear(); this.spillOwner.clear(); this.anchorWish.clear(); this.wishIndex.clear(); this._pending = new Set();
      const all = [];
      for (const sh of this.wb.sheets) { if (loaded.has(sh.id)) formulaCells(sh, (r, c) => { this.parseCellAt(sh.id, r, c); all.push(this.key(sh.id, r, c)); }); }
      if (all.length) this.recompute(all);
    }
    recompute(seeds) {
      const list = [...seeds];
      if (canSync()) {
        // Which formulas depend on these cells? The page knows; parse those.
        const ask = list.filter((k) => !asked.has(k));
        if (ask.length) {
          for (const k of ask) asked.add(k);
          for (const k of sync('deps', { seeds: ask })) {
            const at = this.parseKey(k);
            if (!loaded.has(at.sid)) { farDeps.add(k); continue; }      // its sheet is not here: caught up if it is ever loaded
            if (!this.asts.has(k)) this.parseCellAt(at.sid, at.r, at.c);
            list.push(k);
          }
        }
      }
      for (const s of list) runSeeds.add(s);
      if (readers.size) for (const s of list) { const at = this.parseKey(s); touched(at.sid, at.r, at.c); }
      let out;
      depth++; try { out = super.recompute(list); } finally { depth--; }
      while (depth === 0 && redo) { redo = false; depth++; try { out = super.recompute([...runSeeds]); } finally { depth--; } }
      return out;
    }
  }
  function newEngine() {
    engine = new TwinEngine(wb);
    engine.setCustomResolver(custom);
  }
  /* One answer per (function, arguments) until the code changes: the same
     rule the page's cache follows. The twin's own recalculation and the
     page's batches share it, so a custom function runs once, not once each. */
  const answers = new Map();
  /* A custom function may also read the sheet by itself (SpreadsheetApp...
     getValue()). What it read is recorded, as one box of cells per sheet,
     and kept with its answer: when a cell in a box changes, that answer is
     dropped here, and the page (which gets the boxes too) recalculates the
     cells that used it. So =TOTAL_OF("Orders") follows the Orders sheet. */
  let reading = null;                // sheet id -> [r1, c1, r2, c2] while a custom function runs
  const readers = new Map();         // sheet id -> keys of answers that read it
  function noteRead(sid, r, c) {
    const b = reading.get(sid);
    if (!b) reading.set(sid, [r, c, r, c]);
    else { if (r < b[0]) b[0] = r; if (c < b[1]) b[1] = c; if (r > b[2]) b[2] = r; if (c > b[3]) b[3] = c; }
  }
  function touched(sid, r, c) {
    const set = readers.get(sid); if (!set) return;
    for (const key of set) {
      const a = answers.get(key), b = a && a.reads && a.reads[sid];
      if (!b) { set.delete(key); continue; }
      if (r >= b[0] && r <= b[2] && c >= b[1] && c <= b[3]) { answers.delete(key); set.delete(key); }
    }
  }
  const keep = (key, a) => {
    if (!key) return a;
    answers.set(key, a);
    if (a.reads) for (const sid of Object.keys(a.reads)) { let set = readers.get(sid); if (!set) readers.set(sid, set = new Set()); set.add(key); }
    if (answers.size > 50000) answers.delete(answers.keys().next().value);
    return a;
  };
  /** { v } or { e }, with { reads } when the function read cells; { again } when only the batch's budget stopped it. */
  function answer(name, args, fmts) {
    if (!rt || rt.paused()) return { v: undefined };
    let key = null; try { key = JSON.stringify([String(name).toUpperCase(), args, fmts]); } catch {}
    const hit = key && answers.get(key);
    if (hit) return hit;
    const t = Date.now(), outer = reading;
    reading = new Map();
    const reads = () => (reading.size ? Object.fromEntries(reading) : undefined);
    try { return keep(key, { v: rt.invokeCustom(name, args, fmts), reads: reads() }); }
    catch (e) {
      // Cut short (or refused) because the BATCH's budget ran out, before the
      // call's own limit: not this call's answer. It is asked again.
      if (e && e.timedOut && Date.now() - t < rt.limits().custom - 5) return { again: true, e: String(e.message) };
      return keep(key, { e: String(e && e.message || e), reads: reads() });
    }
    finally { reading = outer; }
  }
  function custom(name, args, fmts) { const a = answer(name, args, fmts); if (a.e != null) throw new Error(a.e); return a.v; }

  /** Bring the twin up to date with the page. */
  function applySync(s) {
    if (s.reset || !wb) {
      const scripts = wb ? wb.scripts : undefined;
      loaded.clear(); preload.clear();
      wb = new MonoWorkbook({ id: s.wb.id, name: s.wb.name, namedRanges: s.wb.namedRanges, devMeta: s.wb.devMeta, theme: s.wb.theme, scripts, sheets: s.order.map((id) => stub(id, s.metas[id])) });
      // a named range is a dependency on its sheet, like a sheet name in a formula
      wb.getNamedRange = (name) => { const nr = MonoWorkbook.prototype.getNamedRange.call(wb, name); if (nr && !loaded.has(nr.sid)) ensure(byId(nr.sid), engine); return nr; };
      newEngine();
      if (s.all) { for (const [sid, p] of Object.entries(s.all)) preload.set(sid, p); for (const sh of wb.sheets) ensure(sh, engine); }
    } else {
      for (const [sid, meta] of Object.entries(s.metas || {})) { const sh = byId(sid); if (sh) for (const k of META_KEYS) sh[k] = meta[k]; }
      wb.name = s.wb.name; wb.devMeta = s.wb.devMeta || []; wb.theme = s.wb.theme || null;
      const seeds = [];
      for (const [sid, list] of Object.entries(s.cells || {})) {
        const sh = byId(sid); if (!sh || !loaded.has(sid)) continue;
        for (const [k, cell] of list) {
          if (cell) sh.cells.set(k, cell); else sh.cells.delete(k);
          const i = k.indexOf(','), r = +k.slice(0, i), c = +k.slice(i + 1);
          engine.parseCellAt(sid, r, c);
          engine.values.delete(engine.key(sid, r, c));
          const key = engine.key(sid, r, c); seeds.push(key);
          const o = engine.spillOwner.get(key); if (o) seeds.push(o);
          const w = engine.wishIndex.get(key); if (w) for (const an of w) seeds.push(an);
        }
      }
      if (seeds.length) engine.recompute(seeds);
    }
    if (ctx.activeSheetId) wb.setActive(ctx.activeSheetId);
  }

  /* ---------- what the API gets instead of the page ---------- */
  const via = (name, fn) => ({ get() { return ctx.has && ctx.has[name] ? fn : undefined; }, enumerable: true });
  const host = Object.defineProperties({
    get engine() { return engine; }, get wb() { return wb; },
    activeSheetId: () => ctx.activeSheetId,
    activeRange: () => ctx.sel || { sid: ctx.activeSheetId, r1: 0, c1: 0, r2: 0, c2: 0 },
    canEdit: () => ctx.canEdit !== false, isOwner: () => ctx.isOwner !== false,
    userEmail: () => ctx.user || '',
    get props() { return wb.scripts.props || (wb.scripts.props = {}); },
    get serverRunner() { return !!ctx.onServer; },
    ui: {
      toast: (m, t, s) => post({ t: 'ui', kind: 'toast', m: String(m), title: String(t ?? ''), s: s == null ? null : Number(s) }),
      ask: (o) => sync('ask', o),
      showHtml: (spec) => post({ t: 'ui', kind: 'html', spec: safe(spec) }),
    },
    // The run's transaction is handed to the page; nothing is saved or drawn here.
    commit() {}, save() {}, saveProps() {}, render() {},
    rebuildEngine: newEngine,
    select(sel) { const cur = !!sel.current; ctx.sel = { sid: sel.sid, r1: sel.r1, c1: sel.c1, r2: sel.r2, c2: sel.c2, cr: cur ? sel.r1 : sel.r2, cc: cur ? sel.c1 : sel.c2 }; ctx.activeSheetId = sel.sid; wb.setActive(sel.sid); fx.select = { ...sel }; },
    activateSheet(sid) { wb.setActive(sid); ctx.activeSheetId = sid; fx.activate = sid; },
    markStructure() { fx.structural = true; },
    onTriggersChanged() { fx.triggers = true; },
  }, {
    // Services the page (or, through it, the Mono server) answers.
    fetchSync: via('fetchSync', (req) => sync('fetch', req)),
    cacheOp: via('cacheOp', (op, scope, args) => sync('cache', { op, scope, args })),
    lockOp: via('lockOp', (op, scope, ms) => sync('lock', { op, scope, ms })),
    mail: via('mail', (message) => { sync('mail', message); }),
    mailQuota: via('mailQuota', () => sync('mailQuota', {})),
    google: via('google', (service, req) => sync('google', { service, req })),
    renderChart: via('renderChart', (config, w, h) => sync('renderChart', { config: safe(config), w, h })),
    collaborators: via('collaborators', (kind) => sync('collaborators', { kind })),
    owner: via('owner', () => sync('owner', {})),
    share: via('share', (u, role) => { sync('share', { u, role }); }),
    urlFor: { get() { return ctx.url ? () => ctx.url : undefined; }, enumerable: true },
  });

  const project = () => ({ error: rt.error, problems: rt.problems, names: rt._names || [], fnNames: rt._fnNames || [], map: rt._map || [], source: !!(rt._source && rt._source.trim()) });
  const scriptState = () => JSON.stringify([wb.scripts.props || {}, wb.scripts.triggers || []]);

  async function runJob(m) {
    const o = m.opts || {};
    const before = scriptState();
    const ex = await rt.run(m.fn, { type: o.type, simple: !!o.simple, preview: true, force: true, limitMs: o.limitMs, eventDesc: o.eventDesc || undefined, args: o.args || undefined });
    const out = {
      status: ex.status, error: ex.error || null, file: ex.file || null, line: ex.line || null,
      logs: safe(ex.logs) || [], trace: ex.trace || [], changes: [...(ex.changes || [])], changesStructural: !!(ex.changes && ex.changes.structural),
      cellsChanged: ex.cellsChanged || 0, result: safe(ex.result), menus: safe(ex.menus) || [], redo: ex.redo || null, fx,
    };
    if (scriptState() !== before) out.scripts = { props: wb.scripts.props || {}, triggers: wb.scripts.triggers || [] };
    return out;
  }
  /** One batch = one recalculation's worth of calls: one scope, one budget. */
  function customJob(m) {
    const results = [], t0 = Date.now(), budget = rt.limits().customBudget;
    for (const c of m.calls || []) {
      // Out of budget: the page asks again in its next batch, unless this one got nowhere.
      if (Date.now() - t0 >= budget) { results.push({ key: c.key, later: true }); continue; }
      const a = answer(c.name, c.args, c.fmts);
      results.push(a.again ? { key: c.key, later: true } : a.e != null ? { key: c.key, e: a.e, reads: a.reads } : a.v === undefined ? { key: c.key, missing: true } : { key: c.key, v: a.v, reads: a.reads });
    }
    return { results };
  }

  async function handle(m) {
    let result;
    try {
      ctx = m.ctx || { has: {} }; fx = {};
      // The engine stamps "last modified by" from this setting; a worker has no storage of its own.
      if (typeof localStorage === 'undefined' || localStorage.monoShim) globalThis.localStorage = { monoShim: true, getItem: (k) => (k === 'mono.settings.displayName' ? ctx.displayName || null : null) };
      // A promise callback may have written to the twin after the last run
      // ended. Nothing of that reaches the page; undo it here too.
      if (wb && stray.open) { setActiveJournal(null); const tx = stray.commit(wb); if (tx && rt) rt._undoTx(tx); }
      runSeeds = new Set(); redo = false; asked.clear(); farDeps.clear();
      applySync(m.sync);
      let info = null;
      if (m.scripts) {
        wb.scripts = m.scripts;
        const sig = JSON.stringify([m.scripts.files, m.scripts.libraries]);
        if (!rt) { rt = new ScriptRuntime(host); info = project(); }
        else if (sig !== filesSig) { rt.compile(); info = project(); }
        if (sig !== filesSig) { answers.clear(); readers.clear(); }
        filesSig = sig;
      }
      if (!rt) throw new Error('The script worker has no project yet.');
      runSeeds = new Set(); redo = false; farDeps.clear();
      stray.begin(wb); setActiveJournal(stray);
      result = m.kind === 'run' ? await runJob(m) : m.kind === 'custom' ? customJob(m) : {};
      if (info) result.project = info;
      result.loads = stats.loads;
    } catch (e) { result = { status: 'Failed', error: String(e && e.message || e), logs: [], failed: true }; }
    later(() => {
      try { post({ t: 'done', id: m.id, result }); }
      catch (e) { post({ t: 'done', id: m.id, result: { status: 'Failed', error: 'The script returned something that cannot be sent to the page: ' + String(e && e.message || e), logs: [], failed: true } }); }
    });
  }
  return { handle, stats };
}
