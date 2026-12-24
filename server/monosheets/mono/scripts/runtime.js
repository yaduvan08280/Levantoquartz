// ============================================================
//  Mono Scripts — runtime
//  ------------------------------------------------------------
//  One runner for every kind of run: editor, menu, macro, trigger, custom
//  function. There used to be two (a Web Worker on a capped copy of the
//  workbook, and the main thread), and they disagreed: the worker saw only
//  2,000 rows x 200 columns, returned "TRUE" where the main thread returned
//  true, and copied the whole workbook (3.4 MB, ~1 s) before every onEdit.
//
//  WHERE this runs: in Node (tests, the server's sandboxed child) and, in a
//  browser, inside the script worker only (scriptWorker.js / workerCore.js),
//  against the worker's copy of the sheets a script touches. The page never
//  compiles user code: it talks to the worker through WorkerRuntime, which
//  applies a run's changes to the live workbook as one transaction.
//
//  Every run is a TRANSACTION:
//    * the script writes to the live workbook, recorded by an undo journal;
//    * on success the journal becomes ONE undo step, the workbook is saved
//      once and the grid redrawn once - not once per setValue;
//    * on failure or timeout the journal is played backwards: nothing the
//      run wrote survives;
//    * a PREVIEW run does the same backwards play on success too, and keeps
//      the forward step so Apply can replay it exactly (no re-run, so a
//      script using Date or Math.random applies what you reviewed).
//
//  Each run gets a fresh global scope, as each Apps Script execution does,
//  so state left in a global by one run never leaks into the next.
//  Custom functions share one scope per recalculation instead: a sheet with
//  412 =GRADE_SCORE() cells compiles once, not 412 times.
// ============================================================
import { buildApi } from './api.js';
import { instrument, makeClock, ScriptTimeout, tokenize } from './guard.js';
import { UndoJournal, applyInverse, activeJournal, setActiveJournal } from '../model/undoJournal.js';
import { MonoSheet } from '../model/workbook.js';
import { defaultTimeZone, cellToScript, dateToSerial } from './values.js';
import { templateOutput } from './htmlTemplate.js';
import { makeScope, snapshotIntrinsics } from './sandbox.js';

export const DANGEROUS = ['window', 'document', 'globalThis', 'self', 'top', 'parent', 'frames', 'location', 'navigator', 'history', 'screen',
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'localStorage', 'sessionStorage', 'indexedDB', 'caches', 'Worker', 'SharedWorker',
  'importScripts', 'Function', 'require', 'module', 'exports', 'process', 'postMessage', 'alert', 'confirm', 'prompt', 'open', 'close',
  'print', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'requestAnimationFrame', 'crypto',
  'Proxy', 'Reflect', 'WebAssembly', 'Deno', 'Bun', 'MonoAuth', 'App', 'opener', 'customElements', 'BroadcastChannel', 'Notification',
  'URL', 'Blob', 'FileReader', 'Image', 'Audio', 'Option', 'performance', 'origin', 'external', 'chrome', 'trustedTypes', 'cookieStore'];

export const DEFAULT_LIMITS = { run: 6 * 60000, trigger: 6 * 60000, simpleTrigger: 30000, custom: 30000, customBudget: 30000 };
export const SIMPLE_TRIGGERS = ['onOpen', 'onEdit', 'onSelectionChange', 'onInstall'];

/* ---------- source layout: files joined into one scope, in file order ---------- */
/** Script files run; HTML pages, tests and the manifest don't. */
export function isScriptFile(f) {
  const name = String(f.name || 'Code.gs');
  if (f.type) return f.type === 'script';
  if (/\.test\.(gs|js)$/i.test(name)) return false;
  return /\.(gs|js|ts)$/i.test(name) || !/\./.test(name);
}
/** A library pinned to a GitHub tag, as one script file:
 *  var Name = (function () { <its files> return { <public functions> }; })();
 *  Functions ending in _ stay private, as in Apps Script libraries. It is part
 *  of the compiled source, so the debugger steps into it. */
export function libraryFile(lib) {
  const code = (lib.files || []).map((f) => String(f.source || '')).join('\n;\n');
  const pub = [...topLevelNames(code)].filter((n) => !n.endsWith('_') && /^[A-Za-z_$][\w$]*$/.test(n));
  return { name: lib.symbol + '@' + lib.tag + '.gs', type: 'script', library: true, source: 'var ' + lib.symbol + ' = (function () {\n' + code + '\nreturn { ' + pub.join(', ') + ' };\n})();' };
}
export function joinFiles(files) {
  const parts = []; const map = []; let line = 1;
  for (const f of files) {
    if (!isScriptFile(f)) continue;
    const src = runnableSource(f) ?? '';            // a .ts file runs its compiled text (same lines)
    const n = src.split('\n').length;
    map.push({ name: f.name || 'Code.gs', from: line, to: line + n - 1 });
    parts.push(src);
    line += n + 1;                     // one separator line ";" between files
  }
  return { source: parts.join('\n;\n'), map };
}
export function locate(map, line) {
  for (const m of map) if (line >= m.from && line <= m.to) return { file: m.name, line: line - m.from + 1 };
  return null;
}

/** Names declared at the top level of the source: function, class, const/let/var. */
export function topLevelNames(src) {
  const tk = tokenize(src); const out = new Set(); let depth = 0;
  for (let k = 0; k < tk.length; k++) {
    const t = tk[k];
    if (t.t === 'p') { if (t.v === '{' || t.v === '(' || t.v === '[') depth++; else if (t.v === '}' || t.v === ')' || t.v === ']') depth--; continue; }
    if (depth !== 0 || t.t !== 'id') continue;
    const prev = tk[k - 1];
    if (prev && prev.t === 'p' && (prev.v === '.' || prev.v === '?.')) continue;
    if (t.v === 'function' || t.v === 'class') {
      let j = k + 1; if (tk[j] && tk[j].v === '*') j++;
      if (tk[j] && tk[j].t === 'id') out.add(tk[j].v);
    } else if (t.v === 'const' || t.v === 'let' || t.v === 'var') {
      // simple declarators only: const a = ..., b = ...
      let j = k + 1;
      while (tk[j] && tk[j].t === 'id') {
        out.add(tk[j].v);
        // skip to the next top-level comma or end of statement
        let d = 0; j++;
        while (tk[j]) {
          const u = tk[j];
          if (u.t === 'p' && (u.v === '(' || u.v === '[' || u.v === '{')) d++;
          else if (u.t === 'p' && (u.v === ')' || u.v === ']' || u.v === '}')) { if (d === 0) break; d--; }
          else if (d === 0 && u.t === 'p' && (u.v === ',' || u.v === ';')) break;
          j++;
        }
        if (tk[j] && tk[j].v === ',') { j++; continue; }
        break;
      }
    }
  }
  return [...out].filter((n) => !n.startsWith('__mono_'));
}

import { errorLine, callerLine, HEADER_LINES } from './runtime-lines.js';
import { isTs, runnableSource } from './typescript.js';
export { errorLine, callerLine, HEADER_LINES };

/* ---------- where user code may run ----------
   Never on a web page. In a browser it runs in the script worker
   (scriptWorker.js: its own thread, no DOM, no network, killed at its time
   limit); in Node it runs here (tests, and the server's sandboxed child).
   This is the one gate in front of every `new Function` below. */
function offPage() {
  if (typeof document !== 'undefined') throw new Error('Scripts run only in the script worker, never on the page.');
}

/* ---------- event objects ----------
   What a trigger passes to its function, built from plain data so the same
   description works here and across a message to the script worker. */
export function eventArgs(api, d) {
  const SS = api.SpreadsheetApp, auth = api.ScriptApp.AuthMode;
  const base = (mode) => ({ authMode: auth[mode], source: SS.getActive(), user: api.Session.getActiveUser() });
  const rangeOf = (s) => {
    const sheet = SS.getActive().getSheets().find((x) => x._sid() === s.sid) || SS.getActiveSheet();
    return sheet.getRange(s.r1 + 1, s.c1 + 1, s.r2 - s.r1 + 1, s.c2 - s.c1 + 1);
  };
  if (d.kind === 'open') return [{ ...base('LIMITED'), triggerUid: d.triggerUid }];
  if (d.kind === 'edit') {
    const ev = d.ev, range = rangeOf(ev);
    const e = { authMode: auth[d.triggerUid ? 'FULL' : 'LIMITED'], range, source: SS.getActive(), user: api.Session.getActiveUser(), triggerUid: d.triggerUid };
    if (ev.r1 === ev.r2 && ev.c1 === ev.c2) { e.value = range.getValue(); if (ev.oldValue !== undefined && ev.oldValue !== '') e.oldValue = ev.oldValue; }
    return [e];
  }
  if (d.kind === 'change') return [{ ...base('FULL'), authMode: auth.FULL, changeType: d.changeType || 'EDIT', triggerUid: d.triggerUid }];
  if (d.kind === 'selection') { const b = base('LIMITED'); return [{ authMode: b.authMode, range: rangeOf(d.sel), source: b.source, user: b.user }]; }
  if (d.kind === 'clock') {
    const tz = d.tz || defaultTimeZone();
    const p = api.Utilities.formatDate(new Date(d.now), tz, 'yyyy M d H m s u w').split(' ').map(Number);
    return [{ authMode: auth.FULL, year: p[0], month: p[1], 'day-of-month': p[2], hour: p[3], minute: p[4], second: p[5], 'day-of-week': p[6], 'week-of-year': p[7], timezone: tz, triggerUid: d.triggerUid }];
  }
  if (d.kind === 'html') return unblob(d.args || [], api);
  return [];
}
/** File inputs from a dialog's <form> arrive as { __monoBlob }; scripts get a Blob. */
function unblob(v, api) {
  if (Array.isArray(v)) return v.map((x) => unblob(x, api));
  if (v && typeof v === 'object') {
    if (v.__monoBlob) { const b = v.__monoBlob; return api.Utilities.newBlob(api.Utilities.base64Decode(b.b64 || ''), b.type || null, b.name || null); }
    const o = {}; for (const k of Object.keys(v)) o[k] = unblob(v[k], api); return o;
  }
  return v;
}

/* ---------- compile one fresh scope ---------- */
/** raw: compile the user's code untouched (debug runs on the server, where the
 *  process is killed at the time limit), so the debugger stops on real lines. */
export function compileScope(source, api, clock, raw = false) {
  offPage();
  let body = source, guarded = true;
  try { if (!raw) body = instrument(source); }
  catch (e) {
    // The source itself may be fine (a token-level slip, e.g. a regex the
    // tokenizer read as division). Let the real parser decide: if the raw
    // source compiles, run it unguarded and say so; otherwise report.
    try { new Function('"use strict";\n' + source); guarded = false; }      // eslint-disable-line no-new-func
    catch { throw e; }
  }
  const names = topLevelNames(source);
  const getters = names.map((n) => JSON.stringify(n) + ':function(){return typeof ' + n + '!=="undefined"?' + n + ':undefined}').join(',');
  // User code is compiled inside `with (scope)`: every name the page has is
  // answered by the scope (see sandbox.js), which knows plain JavaScript and
  // Mono's API and nothing else. The strict inner function is the user's
  // global scope. Its only parameters are the two deadline hooks, which are
  // called from every loop and must not pay for a lookup through the scope.
  // The body still starts on line 2, so error line numbers are unchanged.
  const code = 'with(__mono_scope){return (function(__mono_t,__mono_it){"use strict";\n' + body + '\n;return {' + getters + '};\n}).call(undefined,__mono_tick,__mono_iter)}\n//# sourceURL=mono-script.js';
  const f = new Function('__mono_scope', '__mono_tick', '__mono_iter', code);     // eslint-disable-line no-new-func
  const out = f(makeScope(api), clock.tick, clock.iter) || {};
  const scope = { names, guarded, get(name) {
    const parts = String(name).split('.');
    const g = out[parts[0]]; if (typeof g !== 'function') return undefined;
    let v = g();
    for (let i = 1; i < parts.length && v != null; i++) v = v[parts[i]];
    return v;
  } };
  return scope;
}

/* ---------- constructor lock ----------
   Hiding names is not a sandbox: (()=>{}).constructor is Function, and
   Function('return fetch')() reaches the page. While user code runs, the
   constructor of every function kind is replaced by a thrower. */
const FN_PROTOS = (() => {
  const out = [];
  try { out.push(Object.getPrototypeOf(function () {})); } catch {}
  try { out.push(Object.getPrototypeOf(async function () {})); } catch {}
  try { out.push(Object.getPrototypeOf(function* () {})); } catch {}
  try { out.push(Object.getPrototypeOf(async function* () {})); } catch {}
  return out;
})();
let _lockDepth = 0; let _saved = null; let _savedEval = null;
function blocked() { throw new Error('Function constructors are not available in Mono Scripts'); }
function blockedEval() { throw new Error('eval is not available in Mono Scripts'); }
// `eval` can't be a parameter name in strict code, so it can't be shadowed
// like the other names. While user code runs the global eval is swapped for
// a thrower instead: a call to that is no longer a direct eval, so neither
// eval('...') nor (0, eval)('...') can run code.
export function lockConstructors() {
  if (_lockDepth++ > 0) return;
  _saved = FN_PROTOS.map((p) => Object.getOwnPropertyDescriptor(p, 'constructor'));
  for (const p of FN_PROTOS) { try { Object.defineProperty(p, 'constructor', { value: blocked, configurable: true, writable: false }); } catch {} }
  _savedEval = Object.getOwnPropertyDescriptor(globalThis, 'eval');
  try { Object.defineProperty(globalThis, 'eval', { value: blockedEval, configurable: true, writable: true }); } catch {}
}
// On a web page the block is never lifted once a script has run. Lifting it
// when the run "ended" left a gap: a script's promise callback runs AFTER the
// run, when (()=>{}).constructor was Function again, so one line -
//   Promise.resolve().then(() => (()=>{}).constructor('return window')())
// - reached the whole page. Mono itself never uses these, so nothing is lost.
// In Node (tests, and the server's worker, which is its own throwaway thread
// in a locked-down process) the original behaviour is kept.
let STICKY = typeof document !== 'undefined' && typeof window !== 'undefined';
/** Tests only: behave as on a web page. */
export function _setStickyLock(on) { STICKY = !!on; if (!on) { _lockDepth = 1; unlockConstructors(); } }
export function unlockConstructors() {
  if (STICKY) { if (_lockDepth > 1) _lockDepth--; return; }
  if (--_lockDepth > 0) return;
  FN_PROTOS.forEach((p, i) => { try { if (_saved[i]) Object.defineProperty(p, 'constructor', _saved[i]); } catch {} });
  try { if (_savedEval) Object.defineProperty(globalThis, 'eval', _savedEval); } catch {}
  _saved = null; _savedEval = null;
}

/* ---------- the runtime ---------- */
let _execSeq = 0;

export class ScriptRuntime {
  /**
   * host: {
   *   engine (getter), wb (getter), activeSheetId(), activeRange(),
   *   canEdit(): boolean,
   *   ui: { toast, alert, prompt, showDialog?, showSidebar? },
   *   props: { script, document, user },
   *   commit(tx): record a finished run as one undo step,
   *   save(), render(), rebuildEngine(),
   * }
   */
  constructor(host) {
    this.host = host;
    this.menus = [];
    this.executions = [];
    this.maxExecutions = 200;
    this.error = null; this.problems = [];
    this._customScope = null;
    this._customTurn = null;
    this.compile();
  }
  get wb() { return this.host.wb; }
  get engine() { return this.host.engine; }
  settings() { return this.wb.scripts || {}; }
  limits() { return { ...DEFAULT_LIMITS, ...(this.settings().limits || {}) }; }
  timeZone() { return this.settings().timeZone || defaultTimeZone(); }
  /** The project's files, with pinned libraries bundled in front (Phase 6). */
  files() { const sc = this.wb.scripts || {}; return [...(sc.libraries || []).map(libraryFile), ...(sc.files || [])]; }
  paused() { return !!this.settings().paused || !!this.sessionPaused; }

  /** Check the project compiles; records problems. Runs top-level code once. */
  compile() {
    this.error = null; this.problems = []; this._customScope = null; this._names = []; this._fnNames = [];
    const stale = this.files().find((f) => isTs(f) && runnableSource(f) == null);
    if (stale) { this.error = stale.compileError ? stale.name + (stale.compileLine ? ':' + stale.compileLine : '') + ': ' + stale.compileError : stale.name + ' is TypeScript and has not been compiled yet: save it on a Mono server.'; this.problems = [{ severity: 'error', file: stale.name, line: stale.compileLine || 1, message: this.error }]; return this.error; }
    const { source, map } = joinFiles(this.files());
    this._source = source; this._map = map;
    if (!source.trim()) return null;
    try {
      const run = this._newRun('compile', 'Compile', { quiet: true });
      const scope = this._scope(run, this.limits().simpleTrigger);
      this._names = scope.names;
      this._fnNames = scope.names.filter((n) => { const f = scope.get(n); return typeof f === 'function' && !/^class[\s{]/.test(Function.prototype.toString.call(f)); });
      if (!scope.guarded) this.problems.push({ severity: 'warning', file: map[0]?.name, line: 1, message: 'Time limits could not be added to this code, so an endless loop here would freeze the tab. Check for an unusual regular expression.' });
      this._rollbackIfDirty(run);
    } catch (e) {
      this.error = String(e && e.message || e);
      if (/unsafe-eval|Content Security Policy/i.test(this.error)) this.error = 'Scripts can\'t run on this server yet: its security policy blocks compiling code. Restart the Mono server so it picks up the updated policy (src/app.js).';
      const at = (e && e.lineNumber) || errorLine(e);
      const where = at ? locate(map, at) : null;
      this.problems.push({ severity: 'error', file: where?.file || map[0]?.name, line: where?.line || null, message: this.error });
    }
    return this.error;
  }

  /** Runnable functions (top-level functions), in source order. */
  list() { return this.error ? [] : (this._fnNames || []).filter((n) => !n.endsWith('_')); }
  has(name) { return this.list().includes(name); }

  _newRun(fn, type, { preview = false, quiet = false, event = null } = {}) {
    return {
      id: 'x' + (++_execSeq), fn, type, preview, quiet, event,
      start: Date.now(), logs: [], menus: [], trace: [], dirty: new Set(),
      journal: new UndoJournal(), lastRow: new Map(), pending: [], writes: 0, lines: new Map(), structural: false,
    };
  }
  _scope(run, limitMs) {
    if (!run.restoreBuiltins) run.restoreBuiltins = snapshotIntrinsics();
    const api = buildApi(this.host, run, this);
    const clock = makeClock(); clock.arm(limitMs);
    run.clock = clock; run.api = api;
    this.wb && run.journal.open === false && run.journal.begin(this.wb);
    lockConstructors();
    try { run.scope = compileScope(this._source, api, clock, !!this.host.noInstrument); return run.scope; } finally { unlockConstructors(); }
  }

  /** Evaluate a compiled HtmlService template inside the running script's
   *  scope, so scriptlets can call the project's own functions. */
  evalTemplate(tpl, vars, run) {
    if (!run || !run.scope) throw new Error('Templates can only be evaluated while a script runs.');
    offPage();
    let body = tpl.code;
    try { body = instrument(body); } catch { /* fall back to the raw template code */ }
    // Same allowlist as the script itself: the API, then the project's own
    // top-level names, then the template's variables (which win).
    const table = { ...run.api };
    for (const n of run.scope.names) table[n] = run.scope.get(n);
    Object.assign(table, vars);
    const code = 'with(__mono_scope){return (function(__mono_t,__mono_it,__mono_tpl){"use strict";\n' + body + '\n}).call(undefined,__mono_tick,__mono_iter,__mono_out)}\n//# sourceURL=mono-template.js';
    const f = new Function('__mono_scope', '__mono_tick', '__mono_iter', '__mono_out', code);   // eslint-disable-line no-new-func
    lockConstructors();
    try { return f(makeScope(table), run.clock.tick, run.clock.iter, { init: templateOutput }); }
    finally { unlockConstructors(); }
  }

  /**
   * Run a function as one transaction.
   * opts: { type: 'Editor'|'Menu'|'Macro'|'Trigger'|'Time-driven'|..., preview, args, limitMs, event }
   * Returns the execution record.
   */
  run(name, opts = {}) {
    const type = opts.type || 'Editor';
    const run = this._newRun(name, type, { preview: !!opts.preview, event: opts.event || null });
    // A SIMPLE trigger (onOpen, onEdit, onSelectionChange) fires for whoever has
    // the workbook open, whoever wrote it. As in Apps Script it may not use
    // services that act as that person - see google.js and MailApp.
    run.simple = !!opts.simple;
    const exec = { id: run.id, fn: name, type, start: run.start, status: 'Running', preview: run.preview, logs: run.logs, trace: run.trace, changes: [], cellsChanged: 0, durationMs: 0 };
    if (this.paused() && !opts.force) { exec.status = 'Skipped'; exec.error = 'Scripts are paused in this workbook'; return this._record(exec); }
    if (this.error) { exec.status = 'Failed'; exec.error = this.error; return this._record(exec); }
    const limit = opts.limitMs || (SIMPLE_TRIGGERS.includes(name) && type === 'Trigger' ? this.limits().simpleTrigger : type === 'Trigger' || type === 'Time-driven' ? this.limits().trigger : this.limits().run);
    let result, error = null;
    try {
      const scope = this._scope(run, limit);
      const fn = scope.get(name);
      if (typeof fn !== 'function') throw new Error('Script function not found: ' + name);
      const args = opts.argsFn ? opts.argsFn(run.api) : opts.eventDesc ? eventArgs(run.api, opts.eventDesc) : (opts.args || []);
      lockConstructors();
      try { result = fn.apply(null, args); } finally { unlockConstructors(); }
      if (result && typeof result.then === 'function') {
        // Apps Script runs microtasks after the stack clears; so does this.
        // The transaction stays open until the promise settles.
        return result.then((v) => this._finish(run, exec, v, null), (e) => this._finish(run, exec, undefined, e));
      }
    } catch (e) { error = e; }
    return this._finish(run, exec, result, error);
  }

  _finish(run, exec, result, error) {
    run.clock && run.clock.disarm();
    // Whatever the script did to Array.prototype and friends ends with the run.
    if (run.restoreBuiltins) { try { run.restoreBuiltins(); } catch {} run.restoreBuiltins = null; }
    try { this.flushPending(run); } catch (e) { error = error || e; }
    const tx = this._commitRun(run);
    if (tx) { tx._lines = run.lines; tx._structural = run.structural; }
    exec.durationMs = Date.now() - run.start;
    exec.result = result;
    exec.menus = run.menus;
    if (error) {
      exec.status = error instanceof ScriptTimeout || (error && error.timedOut) ? 'Timed out' : 'Failed';
      exec.error = String(error && error.message || error);
      const at = errorLine(error);
      const where = at ? locate(this._map, at) : null;
      if (where) { exec.file = where.file; exec.line = where.line; }
      exec.changes = [];
      if (tx) this._undoTx(tx);
      run.logs.push('✕ ' + exec.error + (where ? ' (' + where.file + ':' + where.line + ')' : ''));
      return this._record(exec);
    }
    exec.status = 'Completed';
    if (!tx) return this._record(exec);
    exec.changes = this._diff(tx);
    exec.cellsChanged = exec.changes.length;
    if (run.preview) {
      exec.redo = this._undoTx(tx, true);        // keep the forward step for Apply
      exec.status = 'Previewed';
      return this._record(exec);
    }
    exec.tx = tx;
    this.host.commit && this.host.commit(tx);
    this.host.save && this.host.save();
    return this._record(exec);
  }

  /** Apply a previewed run exactly as reviewed. */
  applyPreview(exec) {
    if (!exec || !exec.redo || exec.applied) return false;
    const rebuild = this._needsRebuild(exec.redo);
    const j = new UndoJournal(); j.begin(this.wb);
    const prev = activeJournal(); setActiveJournal(j);
    try { applyInverse(this.wb, exec.redo, (json) => new MonoSheet(json), j); } finally { setActiveJournal(prev); }
    const tx = j.commit(this.wb);
    this._resync(exec.redo, rebuild);
    exec.applied = true; exec.status = 'Completed'; exec.tx = tx;
    if (tx) { this.host.commit && this.host.commit(tx); this.host.save && this.host.save(); }
    return true;
  }
  discardPreview(exec) { if (exec) { exec.redo = null; exec.status = 'Discarded'; } }

  /** Undo a completed run later, from Executions. Refuses if any cell it
   *  wrote has changed since, and says which. */
  undoExecution(exec) {
    if (!exec || !exec.tx || exec.undone) return { ok: false, reason: 'Nothing to undo' };
    const conflicts = [];
    for (const ch of exec.changes) {
      const sh = this.wb.sheets.find((s) => s.id === ch.sid);
      const now = sh ? sh.getRaw(ch.r, ch.c) : '';
      if (String(now ?? '') !== String(ch.after ?? '')) conflicts.push(ch);
    }
    if (conflicts.length) return { ok: false, reason: conflicts.length + ' cell(s) changed since this run', conflicts };
    const rebuild = this._needsRebuild(exec.tx);
    const j = new UndoJournal(); j.begin(this.wb);
    const prev = activeJournal(); setActiveJournal(j);
    try { applyInverse(this.wb, exec.tx, (json) => new MonoSheet(json), j); } finally { setActiveJournal(prev); }
    const back = j.commit(this.wb);
    this._resync(exec.tx, rebuild);
    exec.undone = true;
    if (back) { this.host.commit && this.host.commit(back); this.host.save && this.host.save(); }
    return { ok: true };
  }

  /** Play a transaction backwards; returns the forward (redo) step when asked. */
  _undoTx(tx, wantRedo = false) {
    const rebuild = this._needsRebuild(tx);
    const j = wantRedo ? new UndoJournal() : null;
    if (j) j.begin(this.wb);
    const prev = activeJournal(); setActiveJournal(j);
    try { applyInverse(this.wb, tx, (json) => new MonoSheet(json), j); } finally { setActiveJournal(prev); }
    this._resync(tx, rebuild);
    const redo = j ? j.commit(this.wb) : null;
    if (redo) redo._structural = tx._structural;
    return redo;
  }
  _rollbackIfDirty(run) {
    try { this.flushPending(run); } catch {}
    const tx = this._commitRun(run);
    if (tx) this._undoTx(tx);
  }
  /** Close the run's journal; a run that changed structure is a composite. */
  _commitRun(run) {
    const last = run.journal.open ? run.journal.commit(this.wb) : null;
    const parts = [...(run.segments || []), last].filter(Boolean);
    run.segments = [];
    if (!parts.length) return null;
    return parts.length === 1 ? parts[0] : { parts };
  }
  /** Start a new journal segment (called around structural changes). */
  splitSegment(run) {
    if (!run || !run.journal) return;
    this.flushPending(run);
    const tx = run.journal.open ? run.journal.commit(this.wb) : null;
    if (tx) (run.segments || (run.segments = [])).push(tx);
    run.journal = new UndoJournal();
    run.journal.begin(this.wb);
  }
  /** Bring the engine back in line after a transaction was replayed. */
  /** Structural changes (rows/columns/sheets/named ranges) move formula
   *  references, so only a full engine rebuild is safe after replaying them.
   *  Call BEFORE the replay: it compares the transaction with the workbook now. */
  _needsRebuild(tx) {
    if (!tx) return false;
    if (tx.parts) return true;
    return !!(tx._structural || tx.struct.length || tx.sheetsMoved || tx.removedSheets.length || JSON.stringify(tx.namedRanges) !== JSON.stringify(this.wb.namedRanges));
  }
  _resync(tx, rebuild) {
    if (!tx) return;
    const engine = this.engine;
    if (rebuild && this.host.rebuildEngine) { this.host.rebuildEngine(); return; }
    const seeds = [];
    for (const key of tx.cells.keys()) {
      const bar = key.indexOf('|'); const sid = key.slice(0, bar); const rc = key.slice(bar + 1); const comma = rc.indexOf(',');
      const r = +rc.slice(0, comma), c = +rc.slice(comma + 1);
      if (!engine.sheetById(sid)) continue;
      engine.parseCellAt(sid, r, c);
      seeds.push(engine.key(sid, r, c));
      const o = engine.spillOwner.get(engine.key(sid, r, c)); if (o) seeds.push(o);
    }
    if (seeds.length) engine.recompute(seeds);
  }
  /** Cell-level diff of a transaction: what each cell was and is now. */
  _diff(tx) {
    if (tx.parts) {
      // Earliest "before" per cell wins. Across a structural change the
      // coordinates of earlier parts are pre-shift, so the list is marked.
      const seen = new Map();
      for (const p of tx.parts) for (const [k, v] of p.cells) if (!seen.has(k)) seen.set(k, v);
      const out = this._diff({ cells: seen, _lines: tx._lines });
      out.structural = true;
      return out;
    }
    const out = [];
    for (const [key, before] of tx.cells) {
      const bar = key.indexOf('|'); const sid = key.slice(0, bar); const rc = key.slice(bar + 1); const comma = rc.indexOf(',');
      const r = +rc.slice(0, comma), c = +rc.slice(comma + 1);
      const sh = this.wb.sheets.find((s) => s.id === sid);
      const now = sh ? sh.getCellObj(r, c) : null;
      const b = before ? (before.raw ?? '') : '', a = now ? (now.raw ?? '') : '';
      const fmt = JSON.stringify([before?.st, before?.nf, before?.note]) !== JSON.stringify([now?.st, now?.nf, now?.note]);
      if (String(b) === String(a) && !fmt) continue;
      out.push({ sid, sheet: sh ? sh.name : sid, r, c, before: b, after: a, formatChanged: fmt, line: tx._lines ? tx._lines.get(key) : undefined });
    }
    out.sort((x, y) => (x.sheet < y.sheet ? -1 : x.sheet > y.sheet ? 1 : 0) || x.r - y.r || x.c - y.c);
    return out;
  }
  /** Recalculate everything the run wrote, before a read or at the end. */
  flushPending(run) {
    if (!run || !run.pending.length) return;
    const seeds = run.pending; run.pending = [];
    this.engine.recompute(seeds);
  }

  _record(exec) {
    if (!exec.quiet) {
      this.executions.unshift(exec);
      if (this.executions.length > this.maxExecutions) this.executions.length = this.maxExecutions;
    }
    if (this.onExecution) { try { this.onExecution(exec); } catch {} }
    return exec;
  }

  /* ---------- custom functions ----------
     Called synchronously from inside a recalculation. One scope per
     recalculation (an event-loop turn), a per-call time limit, and a budget
     for the whole turn so a sheet full of slow functions can't hold the tab:
     once the budget is spent, the remaining calls return a timeout error
     straight away. */
  invokeCustom(name, args, fmts) {
    if (this.paused() || this.error || !this._source || !this._source.trim()) return undefined;
    const upper = String(name).toUpperCase();
    const turn = this._turn();
    if (!turn.fnByUpper) {
      turn.fnByUpper = new Map();
      try {
        const run = this._newRun('(custom functions)', 'Custom function', { quiet: true });
        run.readOnly = true;
        turn.run = run;
        turn.scope = this._scope(run, this.limits().custom);
        for (const n of turn.scope.names) {
          if (n.endsWith('_')) continue;
          const f = turn.scope.get(n); if (typeof f === 'function') turn.fnByUpper.set(n.toUpperCase(), f);
        }
      } catch (e) { turn.compileError = e; }
    }
    const fn = turn.fnByUpper.get(upper);
    if (!fn) return undefined;
    // One value model for every kind of run: a date-formatted cell arrives as
    // a Date here exactly as it does from getValue(), and a Date returned
    // goes back as the serial number a date cell holds.
    if (fmts && fmts.some(Boolean)) {
      const tz = this.timeZone();
      args = args.map((a, i) => { const f = fmts[i]; if (!f) return a; return Array.isArray(a) ? a.map((row, r) => row.map((v, c) => (f[r] && f[r][c] ? cellToScript(v, f[r][c], tz) : v))) : cellToScript(a, f, tz); });
    }
    if (turn.spent >= this.limits().customBudget) throw new ScriptTimeout(this.limits().customBudget);
    const key = upper + '\u0000' + safeKey(args);
    if (key && turn.cache.has(key)) return turn.cache.get(key);
    const clock = turn.run.clock;
    const left = Math.min(this.limits().custom, this.limits().customBudget - turn.spent);
    clock.arm(left);
    const t0 = Date.now();
    turn.calls++;
    lockConstructors();
    try {
      const out = fn.apply(null, args);
      if (out && typeof out.then === 'function') throw new Error('Custom functions must return a value, not a Promise');
      if (typeof out === 'string' && out.length > 500000) throw new Error('Result too large');
      if (Array.isArray(out) && out.length * (Array.isArray(out[0]) ? out[0].length : 1) > 1000000) throw new Error('Result too large');
      // A function that returns nothing leaves the cell blank, as in Sheets.
      // (undefined means "no such function" to the engine, which is #NAME?.)
      const tzOut = this.timeZone();
      const plain = (v) => v === undefined ? null : v instanceof Date ? (isNaN(v.getTime()) ? null : dateToSerial(v, tzOut)) : v;
      const res = Array.isArray(out) ? out.map((row) => (Array.isArray(row) ? row.map(plain) : plain(row))) : plain(out);
      if (key) turn.cache.set(key, res);
      return res;
    } finally {
      unlockConstructors();
      clock.disarm();
      turn.spent += Date.now() - t0;
    }
  }
  _turn() {
    if (this._customTurn) return this._customTurn;
    const t = { spent: 0, calls: 0, cache: new Map(), fnByUpper: null, scope: null, run: null };
    this._customTurn = t;
    const end = () => {
      if (this._customTurn !== t) return;
      this._customTurn = null;
      // A custom function is read-only (as in Apps Script): anything it
      // managed to write is rolled back.
      if (t.run) this._rollbackIfDirty(t.run);
      if (t.run && t.run.restoreBuiltins) { try { t.run.restoreBuiltins(); } catch {} t.run.restoreBuiltins = null; }
      if (t.calls && this.onCustomBatch) { try { this.onCustomBatch({ calls: t.calls, ms: t.spent }); } catch {} }
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(end); else Promise.resolve().then(end);
    return t;
  }
  clearCustomCache() { this._customTurn = null; }
  customFunctionNames() {
    return (this._names || []).filter((n) => !n.endsWith('_'));
  }
}

function safeKey(args) {
  try { return JSON.stringify(args, (k, v) => (v instanceof Date ? { $d: v.getTime() } : v)); } catch { return ''; }
}

export default ScriptRuntime;
