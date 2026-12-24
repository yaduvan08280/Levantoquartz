// ============================================================
//  Mono Scripts — the page's side of the script worker
//  ------------------------------------------------------------
//  In a browser the controller uses this instead of ScriptRuntime. It has
//  the same surface (run, compile, list, invokeCustom, applyPreview,
//  undoExecution, executions, problems) but compiles and runs NOTHING: user
//  code lives in the worker (workerCore.js), and this class
//
//    * sends one job at a time: the scripts when they changed, the sheet
//      settings that changed, and the cells that changed in sheets the
//      worker has loaded (the lazy twin, kept current);
//    * answers the worker's synchronous requests over shared memory: a
//      sheet's cells, a dialog, UrlFetchApp, cache, locks, mail, Google;
//    * takes the ONE forward step a run returns, checks it (the user's role,
//      protected ranges, its shape) and applies it through the undo journal:
//      one undo step, one save, one redraw. Preview keeps it for Apply;
//    * terminates the worker when a job passes its time limit, and starts a
//      new one.
//
//  Everything that arrives from the worker is untrusted. A script that
//  breaks out of its name allowlist in there can send any message it likes;
//  it still gets only what a script may do anyway, as the person running it.
//
//  Custom functions: the engine calls invokeCustom() in the middle of a
//  recalculation and needs an answer at once. A call seen before answers
//  from a cache. A new one shows "Loading…", is collected with the others
//  of that recalculation into one batch for the worker, and the cells that
//  asked are recalculated when the batch returns (now from the cache).
//  As in Google Sheets, a custom function is recalculated when its
//  arguments change, not when something it read by itself does.
// ============================================================
import { ScriptRuntime, SIMPLE_TRIGGERS } from './runtime.js';
import { META_KEYS } from '../model/undoJournal.js';
import { styleSignature } from '../model/workbook.js';

const CAP = 1024 * 1024;              // bytes per chunk of a synchronous answer
const TIMEOUT = 'Exceeded maximum execution time';
const STATUSES = new Set(['Completed', 'Previewed', 'Failed', 'Timed out', 'Skipped', 'Stopped']);
const STRUCT = new Set(['insertRows', 'insertCols', 'deleteRows', 'deleteCols']);
const enc = new TextEncoder();
const arr = (v) => (Array.isArray(v) ? v : []);
const strMap = (o) => { const out = {}; if (o && typeof o === 'object') for (const k of Object.keys(o)) out[k] = String(o[k]); return out; };
const safeKey = (v) => { try { return JSON.stringify(v); } catch { return null; } };

/** Remember which cells of a store change: every write goes through set /
 *  setAt / delete, whoever makes it (an edit, undo, a sync, an import). */
function hook(store, e) {
  const set = store.set, del = store.delete, setAt = store.setAt, clear = store.clear;
  const mark = (k) => { e.dirty.add(k); if (e.watch) e.watch(k); };
  store.set = function (k, v) { mark(k); return set.call(this, k, v); };
  store.delete = function (k) { mark(k); return del.call(this, k); };
  if (setAt) store.setAt = function (r, c, v) { mark(r + ',' + c); return setAt.call(this, r, c, v); };
  store.clear = function () { e.stale = true; return clear.call(this); };
}
function unhook(store) { for (const m of ['set', 'delete', 'setAt', 'clear']) delete store[m]; }

export class WorkerRuntime extends ScriptRuntime {
  /**
   * spawn(): a new Worker running scriptWorker.js (anything with postMessage,
   *   terminate and an onmessage property).
   * shared: use SharedArrayBuffer for synchronous answers. Without it the
   *   worker gets every sheet up front and dialogs/UrlFetchApp are refused.
   * grace: ms past a job's own limit before the worker is terminated. The
   *   loop checks compiled into the script (guard.js) stop it at the limit
   *   and report the line; this is for code they cannot reach.
   */
  constructor(host, { spawn, shared, grace = 2000, bridge } = {}) {
    super(host);                     // calls compile(), which waits for _built
    this.remote = true;
    this._spawn = spawn; this._grace = grace;
    this._bridgeFn = bridge || null;                // () => { url, csrf }: answers by way of the Mono server where there is no shared memory
    this._readers = new Map();                      // sheet id -> keys of cached custom-function answers that read it
    this._shared = shared !== undefined ? !!shared : (typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated !== false);
    this._queue = []; this._active = null; this._seq = 0;
    this._cache = new Map(); this._pend = new Map(); this._flight = new Map();
    this._tw = { loaded: new Map(), metas: new Map(), order: null, named: null, fresh: true };
    this._names = null; this._fnNames = []; this._map = [];
    this.ready = new Promise((r) => { this._isReady = r; });
    this._built = true;
    this._start();
    this.compile();
  }

  /* ---------- the worker ---------- */
  _start() {
    this._tw.fresh = true; this._dirtyScripts = true; this._out = null;
    try {
      const b = !this._shared && this._bridgeFn ? this._bridgeFn() : null;
      this._bridge = b && b.url ? { url: String(b.url), csrf: String(b.csrf || ''), token: Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 10)).join('') } : null;
      const w = this.worker = this._spawn({ bridge: !!this._bridge });
      w.onmessage = (e) => { if (w === this.worker) { this._fails = 0; this._on(e.data || {}); } };
      w.onerror = (e) => {
        if (w !== this.worker) return;
        const why = 'The script worker failed: ' + String((e && e.message) || e);
        if ((this._fails = (this._fails || 0) + 1) >= 3) this._dead = why;       // it will not load: stop trying
        this._restart(why);
      };
      this.sab = this._shared ? new SharedArrayBuffer(16 + CAP) : null;
      w.postMessage({ t: 'init', sab: this.sab, bridge: this._bridge });
    } catch (e) { this.worker = null; this._dead = 'Scripts cannot run in this browser: ' + String(e && e.message || e); }
  }
  /** Stop the worker (and whatever is running in it) and start a clean one. */
  _restart(error, status = 'Failed') {
    try { this.worker && this.worker.terminate(); } catch {}
    this.worker = null;
    if (!this._dead) this._start();
    if (this._active) this._settle({ status, error, failed: true, logs: [] });
    else this._pump();
  }
  /** Is a script running right now? (Custom functions and compiles do not count.) */
  get running() { return this._active && this._active.kind === 'run' ? this._active.fn : null; }
  /** Stop the running script: its worker is terminated, nothing it wrote is applied. */
  stop() { if (!this.running) return false; this._restart('Stopped before it finished', 'Stopped'); return true; }
  dispose() {
    this._disposed = true; clearTimeout(this._timer);
    try { this.worker && this.worker.terminate(); } catch {}
    this.worker = null; this._forget();
    const fail = { status: 'Failed', error: 'The workbook was closed', failed: true, logs: [] };
    const q = this._queue.splice(0); if (this._active) q.unshift(this._active);
    this._active = null;
    for (const j of q) { try { j.resolve(j.kind === 'custom' ? undefined : j.done(fail, j)); } catch {} }
  }

  _enqueue(job) { return new Promise((resolve) => { job.resolve = resolve; this._queue.push(job); this._pump(); }); }
  _pump() {
    if (this._active || this._disposed || !this._queue.length) return;
    const job = this._queue.shift();
    if (job.kind === 'custom') {
      this._customQueued = false;
      job.calls = [...this._pend.values()]; this._pend.clear();
      if (!job.calls.length) { job.resolve(); return this._pump(); }
      for (const c of job.calls) this._flight.set(c.key, c);
    }
    if (this._dead) { job.resolve(job.done({ status: 'Failed', error: this._dead, failed: true, logs: [] }, job)); return this._pump(); }
    // A run waits for the compile queued before it, so this is the project it will really run.
    if (job.kind === 'run' && this.error && !this._dirtyScripts) { job.resolve(job.done({ status: 'Failed', error: this.error, logs: [] }, job)); return this._pump(); }
    const s = this.wb.scripts || {};
    const msg = { t: 'job', id: job.id = ++this._seq, kind: job.kind };
    try {
      msg.ctx = this._ctx(); msg.sync = this._sync();
      if (this._dirtyScripts || s.rev !== this._sentRev) { msg.scripts = { ...s, history: undefined }; this._dirtyScripts = false; this._sentRev = s.rev; }
      if (job.kind === 'run') { msg.fn = job.fn; msg.opts = job.opts; if (job.exec) job.exec.start = Date.now(); }
      if (job.kind === 'custom') msg.calls = job.calls.map(({ key, name, args, fmts }) => ({ key, name, args, fmts }));
      this._active = job; job.t0 = Date.now(); job.deadline = job.t0 + job.limit + this._grace;
      this._watch();
      this.worker.postMessage(msg);
      if (job.kind === 'run' && this.onBusy) { try { this.onBusy(job.fn); } catch {} }
    } catch (e) { this._active = job; this._tw.fresh = true; this._settle({ status: 'Failed', error: String(e && e.message || e), failed: true, logs: [] }); }
  }
  _watch() {
    clearTimeout(this._timer);
    const job = this._active; if (!job) return;
    this._timer = setTimeout(() => {
      if (this._active !== job) return;
      if (Date.now() < job.deadline) return this._watch();
      this._restart(TIMEOUT, 'Timed out');          // the limit that cannot be ignored
    }, Math.max(20, job.deadline - Date.now()));
  }
  _settle(result) {
    const job = this._active; this._active = null; clearTimeout(this._timer);
    if (!job) return;
    if (result && result.project) this._project(result.project);
    if (result && typeof result.loads === 'number') this.sheetLoads = result.loads;
    if (job.kind === 'run' && this.onBusy) { try { this.onBusy(null); } catch {} }
    let out; try { out = job.done(result || {}, job); } catch (e) { out = undefined; if (typeof console !== 'undefined') console.error('[scripts]', e); }
    job.resolve(out);
    this._pump();
  }

  /* ---------- messages from the worker (untrusted) ---------- */
  _on(m) {
    const job = this._active;
    if (m.t === 'call') return this._answer(job, m);
    if (m.t === 'next') return this._chunk();
    if (!job) return;
    if (m.t === 'ui') {
      const ui = this.host.ui || {};
      if (m.kind === 'toast' && ui.toast) ui.toast(String(m.m ?? ''), String(m.title ?? ''), m.s == null ? undefined : Number(m.s));
      else if (m.kind === 'html' && ui.showHtml && m.spec && job.kind === 'run') {
        const sp = m.spec; const mode = /^[a-z]+$/i.test(String(sp.mode)) ? String(sp.mode) : 'modal';
        ui.showHtml({ mode, html: String(sp.html ?? ''), title: String(sp.title ?? ''), width: Number(sp.width) || undefined, height: Number(sp.height) || undefined });
      }
      return;
    }
    if (m.t === 'done' && m.id === job.id) this._settle(m.result && typeof m.result === 'object' ? m.result : {});
  }
  /** A synchronous request: the worker sleeps until the answer is written. */
  _answer(job, m) {
    if (!this.sab && !this._bridge) return;
    const t0 = Date.now(); let value;
    try { if (!job) throw new Error('No script is running.'); value = this._op(job, String(m.op), m.args && typeof m.args === 'object' ? m.args : {}); }
    catch (e) { value = { __error: String(e && e.message || e) }; }
    if (job) { job.deadline += Date.now() - t0; }   // time spent answering (a dialog left open) is not the script's
    const text = JSON.stringify(value === undefined ? null : value);
    if (this.sab) { this._out = enc.encode(text); this._chunk(); return; }
    const br = this._bridge;
    fetch(br.url + 'answer', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mono-CSRF': br.csrf }, body: JSON.stringify({ token: br.token, n: Number(m.n) | 0, value: text }) }).catch(() => {});
  }
  _chunk() {
    if (!this._out || !this.sab) return;
    const ctrl = new Int32Array(this.sab, 0, 4), data = new Uint8Array(this.sab, 16);
    const part = this._out.subarray(0, CAP); this._out = this._out.subarray(part.length);
    data.set(part); ctrl[1] = part.length;
    const more = this._out.length > 0; if (!more) this._out = null;
    Atomics.store(ctrl, 0, more ? 1 : 2); Atomics.notify(ctrl, 0);
  }
  _op(job, op, a) {
    const h = this.host;
    const need = (f, what) => { if (!f) throw new Error(what + ' needs the Mono server.'); return f; };
    // Code that runs by itself for whoever has the workbook open (a simple
    // trigger, a custom function, top-level code) may not act AS that person.
    const asUser = job.kind === 'run' && !(job.opts && job.opts.simple);
    const mine = (what) => { if (!asUser) throw new Error('You do not have permission to call ' + what + ' from here. Use an installable trigger instead (Triggers > Add trigger).'); };
    switch (op) {
      case 'sheet': return this._payload(String(a.sid));
      case 'deps': {                                 // formulas that depend, directly or not, on these cells
        const seeds = arr(a.seeds).filter((k) => typeof k === 'string'), own = new Set(seeds), out = [];
        for (const k of this.engine.graph.expandDirty(seeds)) if (!own.has(k)) out.push(k);
        return out;
      }
      case 'ask': if (job.kind !== 'run') throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); return need(h.ui && h.ui.ask, 'A dialog')({ kind: String(a.kind), title: String(a.title ?? ''), text: String(a.text ?? ''), buttons: String(a.buttons ?? '') });
      case 'fetch': return need(h.fetchSync, 'UrlFetchApp')(a);
      case 'cache': return need(h.cacheOp, 'CacheService')(a.op, a.scope, a.args);
      case 'lock': return need(h.lockOp, 'LockService')(a.op, a.scope, a.ms);
      case 'mail': mine('MailApp.sendEmail'); need(h.mail, 'MailApp')(a); return null;
      case 'mailQuota': return need(h.mailQuota, 'MailApp')();
      case 'google': mine(String(a.service)); return need(h.google, 'Google services')(a.service, a.req);
      case 'renderChart': return need(h.renderChart, 'Charts')(a.config, Number(a.w), Number(a.h));
      case 'collaborators': return need(h.collaborators, 'Sharing')(a.kind);
      case 'owner': return need(h.owner, 'Sharing')();
      case 'share': mine('sharing'); need(h.share, 'Sharing')(String(a.u), a.role == null ? null : String(a.role)); return null;
      default: throw new Error('Unknown request: ' + op);
    }
  }

  /* ---------- keeping the worker's twin current ---------- */
  _ctx() {
    const h = this.host, has = {};
    for (const k of ['fetchSync', 'cacheOp', 'lockOp', 'mail', 'mailQuota', 'google', 'renderChart', 'collaborators', 'owner', 'share']) has[k] = !!h[k];
    let displayName = null; try { displayName = typeof localStorage !== 'undefined' ? localStorage.getItem('mono.settings.displayName') : null; } catch {}
    return {
      activeSheetId: h.activeSheetId(), sel: h.activeRange ? { ...h.activeRange() } : null,
      canEdit: h.canEdit ? !!h.canEdit() : true, isOwner: h.isOwner ? !!h.isOwner() : true,
      user: h.userEmail ? String(h.userEmail() || '') : '', onServer: !!h.serverRunner, url: h.urlFor ? h.urlFor(this.wb.id) : null,
      displayName, has,
    };
  }
  _forget() {
    for (const e of this._tw.loaded.values()) unhook(e.store);
    this._tw.loaded.clear(); this._tw.metas.clear();
    // Nothing watches those sheets now: answers that read them are asked again.
    if (this._readers.size) { const all = new Set(); for (const set of this._readers.values()) for (const k of set) all.add(k); queueMicrotask(() => this._reask(all)); }
  }
  /** One sheet's cells for the worker, with the values this engine computed. */
  _payload(sid) {
    const sh = this.wb.sheets.find((s) => s.id === sid);
    if (!sh) throw new Error('No such sheet');
    // Packed, not one object per cell: a column of positions, and for each
    // cell an index into a table of distinct values, styles and formats. A
    // sheet is mostly repeats (your largest workbook: 463,661 cells, 15,205
    // distinct texts), and the worker keeps it in this form (PackedStore).
    const eng = this.engine, vals = [], spills = [];
    const keys = [], raw = [], st = [], nf = [], tab = [], styles = [], nfs = [], extra = {};
    const tabAt = new Map(), styleRef = new Map(), styleSig = new Map(), nfAt = new Map();
    for (const [k, cell] of sh.cells) {
      if (!cell) continue;
      const i = k.indexOf(','), r = +k.slice(0, i), c = +k.slice(i + 1);
      keys.push(r * 65536 + c);
      const v = cell.raw;
      if (v === undefined) raw.push(-1);
      else {
        let t = tabAt.get(v); if (t === undefined) { t = tab.length; tab.push(v); tabAt.set(v, t); }
        raw.push(t);
        if (typeof v === 'string' && v.charCodeAt(0) === 61) { const val = eng.values.get(sid + '|' + r + '|' + c); if (val !== undefined) vals.push([k, val]); }
      }
      if (!cell.st) st.push(-1);
      else {
        let t = styleRef.get(cell.st);
        if (t === undefined) { const sig = styleSignature(cell.st); t = styleSig.get(sig); if (t === undefined) { t = styles.length; styles.push(cell.st); styleSig.set(sig, t); } styleRef.set(cell.st, t); }
        st.push(t);
      }
      if (!cell.nf) nf.push(-1); else { let t = nfAt.get(cell.nf); if (t === undefined) { t = nfs.length; nfs.push(cell.nf); nfAt.set(cell.nf, t); } nf.push(t); }
      if (cell.note || cell.cm) extra[k] = { note: cell.note, cm: cell.cm };
    }
    for (const sp of eng.spills.values()) if (sp.sid === sid) spills.push({ r: sp.r, c: sp.c, rows: sp.rows, cols: sp.cols, data: sp.data });
    if (!this._tw.loaded.has(sid)) { const e = { store: sh.cells, dirty: new Set(), stale: false, watch: (k) => this._touched(sid, k) }; hook(sh.cells, e); this._tw.loaded.set(sid, e); }
    return { pack: { keys, raw, st, nf, tab, styles, nfs, extra }, vals, spills };
  }
  /** What changed since the last job. Anything other than cell edits in a
   *  loaded sheet (a sheet added or renamed, rows inserted, a named range)
   *  starts the twin again: every sheet unloaded, fetched when next touched. */
  _sync() {
    const wb = this.wb, tw = this._tw;
    const out = { wb: { id: wb.id, name: wb.name, namedRanges: wb.namedRanges, devMeta: wb.devMeta, theme: wb.theme } };
    const order = wb.sheets.map((s) => s.id + '\u0001' + s.name).join('\u0002'), named = JSON.stringify(wb.namedRanges || {});
    let reset = tw.fresh || order !== tw.order || named !== tw.named;
    if (!reset) for (const [sid, e] of tw.loaded) { const sh = wb.sheets.find((s) => s.id === sid); if (!sh || sh.cells !== e.store || e.stale || e.dirty.size > 50000) { reset = true; break; } }
    if (reset) { this._forget(); tw.fresh = false; tw.order = order; tw.named = named; out.reset = true; out.order = wb.sheets.map((s) => s.id); }
    out.metas = {};
    for (const sh of wb.sheets) {
      const meta = {}; for (const k of META_KEYS) meta[k] = sh[k];
      const sig = JSON.stringify(meta);
      if (tw.metas.get(sh.id) !== sig) { tw.metas.set(sh.id, sig); out.metas[sh.id] = meta; }
    }
    if (reset) {
      if (!this.sab && !this._bridge) { out.all = {}; for (const sh of wb.sheets) out.all[sh.id] = this._payload(sh.id); }
      return out;
    }
    out.cells = {};
    for (const [sid, e] of tw.loaded) {
      if (!e.dirty.size) continue;
      out.cells[sid] = [...e.dirty].map((k) => [k, e.store.get(k) || null]);
      e.dirty.clear();
    }
    return out;
  }

  /* ---------- the project ---------- */
  /** Nothing is compiled here. The worker compiles when it gets the files and
   *  reports what it found; this resolves to the error (or null). */
  compile() {
    if (!this._built) return null;
    this._dirtyScripts = true;
    return this._enqueue({ kind: 'compile', limit: this.limits().simpleTrigger, done: (r) => { if (r.failed && !r.project) this._project({ error: r.error || 'The script worker failed' }); return this.error; } });
  }
  _project(p) {
    const had = (this._names || []).length;
    this.error = p.error ? String(p.error) : null;
    this.problems = arr(p.problems).map((x) => ({ severity: x.severity === 'warning' ? 'warning' : 'error', file: x.file == null ? undefined : String(x.file), line: Number(x.line) || null, message: String(x.message ?? '') }));
    this._names = arr(p.names).map(String); this._fnNames = arr(p.fnNames).map(String);
    this._map = arr(p.map).map((m) => ({ name: String(m.name), from: Number(m.from), to: Number(m.to) }));
    this._upper = new Set(this._names.map((n) => n.toUpperCase()));
    this._cache.clear(); this._readers.clear();
    this._isReady();
    if (this.onProject) { try { this.onProject({ hadCustom: had > 0 }); } catch {} }
  }
  _scope() { throw new Error('Scripts run only in the script worker, never on the page.'); }
  evalTemplate() { return this._scope(); }

  /* ---------- runs ---------- */
  run(name, opts = {}) {
    const type = opts.type || 'Editor';
    const exec = { id: 'w' + (++this._seq), fn: String(name), type, start: Date.now(), status: 'Running', preview: !!opts.preview, logs: [], trace: [], changes: [], cellsChanged: 0, durationMs: 0 };
    if (this.paused() && !opts.force) { exec.status = 'Skipped'; exec.error = 'Scripts are paused in this workbook'; return Promise.resolve(this._record(exec)); }
    if (opts.argsFn) throw new Error('In a browser a run takes eventDesc or args, not argsFn: the arguments are built in the script worker.');
    const L = this.limits();
    const limit = opts.limitMs || (SIMPLE_TRIGGERS.includes(name) && type === 'Trigger' ? L.simpleTrigger : type === 'Trigger' || type === 'Time-driven' ? L.trigger : L.run);
    return this._enqueue({
      kind: 'run', fn: exec.fn, exec, limit,
      opts: { type, simple: !!opts.simple, preview: !!opts.preview, limitMs: limit, eventDesc: opts.eventDesc || null, args: opts.args || null },
      done: (r) => this._finishRun(exec, opts, r),
    });
  }
  _finishRun(exec, opts, r) {
    exec.durationMs = Date.now() - exec.start;
    exec.logs = arr(r.logs); exec.trace = arr(r.trace); exec.result = r.result; exec.menus = arr(r.menus);
    exec.status = STATUSES.has(r.status) ? r.status : 'Failed';
    if (r.error != null) exec.error = String(r.error);
    if (r.file) exec.file = String(r.file);
    if (r.line) exec.line = Number(r.line) || undefined;
    if (r.scripts) this._takeScripts(r.scripts, r.fx);
    if (exec.status === 'Previewed') {
      const bad = r.redo ? this._check(r.redo) : 'The run returned no changes to apply.';
      if (bad) { exec.status = 'Failed'; exec.error = bad; }
      else {
        exec.changes = arr(r.changes); if (r.changesStructural) exec.changes.structural = true;
        exec.cellsChanged = exec.changes.length;
        exec.redo = r.redo;
        if (!opts.preview) {
          try { super.applyPreview(exec); }
          catch (e) { exec.status = 'Failed'; exec.error = 'The changes could not be applied: ' + String(e && e.message || e); exec.changes = []; exec.cellsChanged = 0; this._tw.fresh = true; if (this.host.rebuildEngine) this.host.rebuildEngine(); }
          exec.redo = null;
        }
      }
    }
    const fx = r.fx && typeof r.fx === 'object' ? r.fx : {};
    if (exec.status === 'Completed' || exec.status === 'Previewed') {
      const h = this.host, on = (sid) => this.wb.sheets.some((s) => s.id === sid);
      const n = (v) => Math.max(0, Number(v) || 0);
      if (fx.structural && h.markStructure) h.markStructure();
      if (fx.activate && on(fx.activate) && h.activateSheet) h.activateSheet(fx.activate);
      if (fx.select && on(fx.select.sid) && h.select) h.select({ sid: fx.select.sid, r1: n(fx.select.r1), c1: n(fx.select.c1), r2: n(fx.select.r2), c2: n(fx.select.c2), current: !!fx.select.current });
    }
    return this._record(exec);
  }
  applyPreview(exec) {
    if (!exec || !exec.redo || exec.applied) return false;
    const bad = this._check(exec.redo);              // again: the sheet may have been protected since
    if (bad) { exec.status = 'Failed'; exec.error = bad; exec.redo = null; return false; }
    return super.applyPreview(exec);
  }
  /** Is this step one the person at this page may apply? Returns the reason it is not. */
  _check(tx, depth = 0) {
    const h = this.host;
    if (h.canEdit && !h.canEdit()) return 'You do not have permission to edit this spreadsheet';
    const shape = 'The script worker returned changes in a form Mono does not accept.';
    if (!tx || typeof tx !== 'object') return shape;
    if (tx.parts) {
      if (depth || !Array.isArray(tx.parts) || tx.parts.length > 10000) return shape;
      for (const p of tx.parts) { const bad = this._check(p, 1); if (bad) return bad; }
      return null;
    }
    if (!(tx.cells instanceof Map) || !(tx.meta instanceof Map) || !Array.isArray(tx.struct) || !Array.isArray(tx.sheetIds) || !Array.isArray(tx.removedSheets)) return shape;
    if (typeof tx.wbName !== 'string' || !tx.namedRanges || typeof tx.namedRanges !== 'object' || !tx.sheetIds.every((x) => typeof x === 'string')) return shape;
    const sheets = new Map(this.wb.sheets.map((s) => [s.id, s]));
    for (const [key, cell] of tx.cells) {
      const m = typeof key === 'string' ? /^(.*)\|(\d+),(\d+)$/.exec(key) : null;
      if (!m) return shape;
      if (cell != null && (typeof cell !== 'object' || !['undefined', 'string', 'number'].includes(typeof cell.raw))) return shape;
      const sh = sheets.get(m[1]);
      if (sh && sh.isProtected(+m[2], +m[3])) return 'You are trying to edit a protected cell or object. Please contact the spreadsheet owner to remove protection if you need to edit.';
    }
    for (const op of tx.struct) if (!op || !STRUCT.has(op.kind) || typeof op.sid !== 'string' || !(op.at >= 0) || !(op.count > 0)) return shape;
    for (const [sid, meta] of tx.meta) if (typeof sid !== 'string' || !meta || typeof meta !== 'object' || typeof meta.name !== 'string' || !(meta.rows >= 0) || !(meta.cols >= 0)) return shape;
    for (const r of tx.removedSheets) if (!r || !r.json || typeof r.json.id !== 'string' || typeof r.json.name !== 'string') return shape;
    return null;
  }
  /** Properties and triggers a run changed. A script owns its own properties
   *  and its runner's triggers, nobody else's. */
  _takeScripts(sc, fx) {
    const s = this.wb.scripts || (this.wb.scripts = {}), h = this.host;
    const me = (h.userEmail && h.userEmail()) || '';
    const before = JSON.stringify([s.props, s.triggers]);
    if (sc.props && typeof sc.props === 'object') {
      const users = { ...((s.props && s.props.user) || {}) };
      const mine = sc.props.user && sc.props.user[me || '_'];
      if (mine && typeof mine === 'object') users[me || '_'] = strMap(mine);
      const next = { ...(s.props || {}), script: strMap(sc.props.script), document: strMap(sc.props.document) };
      if (Object.keys(users).length || (s.props && s.props.user)) next.user = users;
      s.props = next;
    }
    if (Array.isArray(sc.triggers)) {
      const old = new Map(arr(s.triggers).map((t) => [t.id, t])), seen = new Set(), next = [];
      for (const t of sc.triggers) {
        if (!t || typeof t !== 'object' || t.id == null || seen.has(String(t.id))) continue;
        seen.add(String(t.id));
        next.push(old.get(t.id) || { ...t, id: String(t.id), fn: String(t.fn), owner: me, runsOn: t.runsOn === 'server' ? 'server' : 'browser' });
      }
      for (const t of arr(s.triggers)) if (!seen.has(String(t.id)) && t.owner && t.owner !== me) next.push(t);   // someone else's: not this run's to delete
      s.triggers = next;
    }
    if (JSON.stringify([s.props, s.triggers]) === before) return;
    if (fx && fx.triggers && h.onTriggersChanged) h.onTriggersChanged();
    else if (h.saveProps) h.saveProps(); else if (h.save) h.save();
  }

  /* ---------- custom functions ---------- */
  invokeCustom(name, args, fmts) {
    if (this.paused() || this.error || this._disposed) return undefined;
    const upper = String(name).toUpperCase();
    if (this._names && !this._upper.has(upper)) return undefined;        // not a function of this project: #NAME?
    const key = safeKey([upper, args, fmts]);
    if (key == null) throw new Error('This argument cannot be passed to a custom function');
    const hit = this._cache.get(key);
    if (hit) { if (hit.e != null) throw new Error(hit.e); return hit.missing ? undefined : hit.v; }
    let c = this._flight.get(key) || this._pend.get(key);
    if (!c) { c = { key, name: upper, args, fmts, cells: new Set() }; this._pend.set(key, c); }
    const at = this.engine && this.engine._customAt; if (at) c.cells.add(at);
    if (!this._customQueued) {
      this._customQueued = true;
      // after this recalculation, so the whole of it goes in one batch
      queueMicrotask(() => { const L = this.limits(); this._enqueue({ kind: 'custom', limit: L.customBudget + L.custom, done: (r, job) => this._finishCustom(r, job) }); });
    }
    return 'Loading…';
  }
  _finishCustom(r, job) {
    const seeds = new Set();
    const res = new Map(arr(r.results).filter((x) => x && typeof x.key === 'string').map((x) => [x.key, x]));
    // The batch's budget ran out before some calls: they go in the next
    // batch, as long as this one answered something. If it only timed out
    // (a sheet of endless functions), the rest fail now instead of grinding.
    const progress = [...res.values()].some((x) => !x.later && x.e == null);
    for (const c of job.calls) {
      this._flight.delete(c.key);
      const x = res.get(c.key);
      if (x && x.later && progress) { this._pend.set(c.key, c); continue; }
      const ent = !x || x.later ? { e: r.status === 'Timed out' || !r.error ? TIMEOUT : String(r.error) } : x.missing ? { missing: true } : x.e != null ? { e: String(x.e) } : { v: x.v };
      // It read cells by itself: remember which, and who asked, so a change there asks again.
      if (x && x.reads && typeof x.reads === 'object') {
        ent.reads = {}; ent.cells = c.cells;
        for (const [sid, b] of Object.entries(x.reads)) if (Array.isArray(b) && b.length === 4 && b.every(Number.isFinite)) { ent.reads[sid] = b; let set = this._readers.get(sid); if (!set) this._readers.set(sid, set = new Set()); set.add(c.key); }
      }
      this._cache.set(c.key, ent);
      for (const a of c.cells) seeds.add(a);
    }
    if (this._pend.size && !this._customQueued) { this._customQueued = true; const L = this.limits(); this._enqueue({ kind: 'custom', limit: L.customBudget + L.custom, done: (r2, j2) => this._finishCustom(r2, j2) }); }
    // ponytail: oldest-first eviction at 50,000 answers; make it an LRU if a workbook ever shows churn
    while (this._cache.size > 50000) this._cache.delete(this._cache.keys().next().value);
    if (seeds.size) { try { this.engine.recompute([...seeds]); } catch {} if (this.host.render) this.host.render(); }
    if (this.onCustomBatch) { try { this.onCustomBatch({ calls: job.calls.length, ms: Date.now() - job.t0 }); } catch {} }
  }
  /** A cell of a loaded sheet changed on the page: did a cached answer read it? */
  _touched(sid, k) {
    const set = this._readers.get(sid); if (!set || !set.size) return;
    const i = k.indexOf(','), r = +k.slice(0, i), c = +k.slice(i + 1);
    for (const key of set) {
      const ent = this._cache.get(key), b = ent && ent.reads && ent.reads[sid];
      if (!b) { set.delete(key); continue; }
      if (r >= b[0] && r <= b[2] && c >= b[1] && c <= b[3]) (this._asking || (this._asking = new Set())).add(key);
    }
    if (this._asking && !this._askQueued) { this._askQueued = true; queueMicrotask(() => { this._askQueued = false; const keys = this._asking; this._asking = null; this._reask(keys); }); }
  }
  /** Forget these answers and recalculate the cells that used them (they ask the worker again). */
  _reask(keys) {
    if (this._disposed || !keys || !keys.size) return;
    const seeds = new Set();
    for (const key of keys) { const ent = this._cache.get(key); if (!ent) continue; this._cache.delete(key); for (const a of ent.cells || []) seeds.add(a); }
    for (const set of this._readers.values()) for (const key of keys) set.delete(key);
    if (seeds.size) { try { this.engine.recompute([...seeds]); } catch {} if (this.host.render) this.host.render(); }
  }
  clearCustomCache() { this._cache.clear(); this._readers.clear(); }
}

export default WorkerRuntime;
