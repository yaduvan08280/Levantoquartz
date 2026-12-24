// ============================================================
//  Mono Scripts — controller and Script Studio
//  ------------------------------------------------------------
//  Wires the runtime to the grid and the page:
//    * runs (editor, menu, macro, triggers) through ONE runner, as
//      transactions: one undo step, one save, one redraw per run;
//    * simple triggers onOpen / onEdit / onSelectionChange, installable
//      triggers (open, edit, change, clock) while the workbook is open;
//    * safe mode: if the tab died while scripts were starting, the next open
//      starts with scripts off and says so;
//    * Script Studio: a side panel docked beside the live sheet (never a
//      dimming modal) with files, Run / Preview, console, Changes, Trace,
//      Executions, Triggers, History, Properties and Settings;
//    * HtmlService dialogs and sidebars in sandboxed iframes, with
//      google.script.run / google.script.host bridged over postMessage.
//
//  WHERE SCRIPTS RUN. In a browser, never on this page: this.rt is a
//  WorkerRuntime, which hands every run, custom function and compile to the
//  script worker and gets answers back later, so everything here that asks
//  the runtime for a result takes a value OR a promise of one. In Node (the
//  tests) this.rt is the ScriptRuntime itself and answers at once.
// ============================================================
import { ScriptRuntime, DEFAULT_LIMITS, SIMPLE_TRIGGERS, isScriptFile } from './runtime.js';
import { WorkerRuntime } from './workerRuntime.js';
import { buildApi } from './api.js';
import { tokenize } from './guard.js';
import { defaultTimeZone, isValidTimeZone } from './values.js';
import { icon } from '../../ui/icons.js';
import { addrToA1 } from '../model/workbook.js';
import { compatibilityReport, importProject, exportProjectZip, parseJsDoc } from './projectTools.js';
import { dueTriggers, nextRun } from './schedule.js';
import { lineDiff } from './diff.js';
import { highlight } from './highlight.js';
import { bridgeSource } from './htmlBridge.js';
import { renderChartPng } from './chartsService.js';
import { isTs, tsHash, runnableSource } from './typescript.js';

const escH = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A small form in the app's own modal. Resolves to the field values plus
 *  `button` (the clicked action's id), or null on Cancel / Esc / backdrop.
 *  fields: [{ name, label, type?: 'text'|'select'|'number'|'info', value?, options?: [[value, label]] }]
 *  buttons: [[id, label, 'primary'|'danger'?]] (default: OK). */
export function form({ title, fields = [], buttons = [['ok', 'OK', 'primary']], note = '' }) {
  return new Promise((resolve) => {
    const back = document.createElement('div'); back.className = 'modal-backdrop';
    const field = (f, i) => {
      const id = 'msf' + i;
      if (f.type === 'info') return `<div class="form-row"><label>${escH(f.label || '')}</label><pre class="ms-form-info">${escH(f.value || '')}</pre></div>`;
      const ctl = f.type === 'select'
        ? `<select id="${id}" name="${escH(f.name)}">${(f.options || []).map(([v, l]) => `<option value="${escH(v)}"${String(v) === String(f.value) ? ' selected' : ''}>${escH(l)}</option>`).join('')}</select>`
        : `<input id="${id}" name="${escH(f.name)}" type="${f.type === 'number' ? 'number' : 'text'}" value="${escH(f.value ?? '')}" autocomplete="off" spellcheck="false">`;
      return `<div class="form-row"${f.showIf ? ` data-show-if="${escH(f.showIf)}"` : ''}><label for="${id}">${escH(f.label || f.name)}</label>${ctl}</div>`;
    };
    back.innerHTML = `<form class="modal ms-form" novalidate><h3>${escH(title)}</h3>${note ? `<p class="ss-muted">${escH(note)}</p>` : ''}${fields.map(field).join('')}<div class="modal-actions"><button type="button" class="btn btn-ghost" data-b="">Cancel</button>${buttons.map(([id, label, kind], i) => `<button type="${i === buttons.length - 1 ? 'submit' : 'button'}" class="btn ${kind === 'danger' ? 'btn-danger' : kind === 'primary' ? 'btn-primary' : 'btn-ghost'}" data-b="${escH(id)}">${escH(label)}</button>`).join('')}</div></form>`;
    const el = back.firstElementChild;
    // Fields with showIf="name=v1|v2" only show when that select has one of those values.
    const sync = () => el.querySelectorAll('[data-show-if]').forEach((row) => { const [n, vs] = row.dataset.showIf.split('='); const cur = el.elements[n] && el.elements[n].value; row.style.display = vs.split('|').includes(cur) ? '' : 'none'; });
    const done = (button) => {
      back.remove(); document.removeEventListener('keydown', onKey, true);
      if (!button) return resolve(null);
      const out = { button }; for (const f of fields) if (f.name && el.elements[f.name]) out[f.name] = el.elements[f.name].value;
      resolve(out);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } };
    document.addEventListener('keydown', onKey, true);
    el.addEventListener('change', sync); sync();
    el.addEventListener('submit', (e) => { e.preventDefault(); done(buttons[buttons.length - 1][0]); });
    el.querySelectorAll('button[type=button]').forEach((b) => { b.onclick = () => done(b.dataset.b || null); });
    back.addEventListener('mousedown', (e) => { if (e.target === back) done(null); });
    document.body.appendChild(back);
    const first = el.querySelector('input,select'); if (first) { first.focus(); if (first.select) first.select(); }
  });
}
const SAFE_KEY = (id) => 'mono.scripts.opening.' + id;
const nowIso = () => new Date().toISOString();
/** f(x) now, or when x arrives. */
const after = (x, f) => (x && typeof x.then === 'function' ? x.then(f) : f(x));

function ensureScripts(wb) {
  if (!wb.scripts) wb.scripts = {};
  const s = wb.scripts;
  if (!Array.isArray(s.files)) s.files = [];
  if (!s.props) s.props = { script: {}, document: {} };
  if (!Array.isArray(s.triggers)) s.triggers = [];
  if (!s.history) s.history = { versions: [], blobs: {} };
  if (!Array.isArray(s.macros)) s.macros = [];
  if (!Array.isArray(s.urlAllowlist)) s.urlAllowlist = [];
  if (typeof s.rev !== 'number') s.rev = 0;
  return s;
}
function hashText(t) { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + t.length.toString(36); }

export class MonoScripts {
  constructor({ engine, grid, save, user, fetchSync, storage, persist, spawnWorker }) {
    this.grid = grid; this._save = save || (() => {});
    this.persist = persist || null;          // async: save to the server now (before a server run)
    this.serverRuns = [];                   // runs on the Mono server, from /api/scripts/runs
    this.secretList = null;
    this._engine0 = engine;
    this.user = user || (() => (globalThis.MonoAuth && globalThis.MonoAuth.user && (globalThis.MonoAuth.user.email || globalThis.MonoAuth.user.username)) || '');
    this.storage = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    this.menuList = [];
    this.safeMode = false;
    this.studio = null; this.state = { panel: 'files', file: 0, consoleTab: 'log', selected: null };
    const wb = this.wb; ensureScripts(wb);
    const self = this;
    this.lockToken = Math.random().toString(36).slice(2) + Date.now().toString(36);
    this.host = {
      get engine() { return self.engine; },
      get wb() { return self.wb; },
      activeSheetId: () => grid.sid(),
      activeRange: () => { const r = grid.rect(); return { sid: grid.sid(), r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, cr: grid.active.r, cc: grid.active.c }; },
      canEdit: () => !(grid.access && grid.access.canEdit === false),
      isOwner: () => !(grid.access && grid.access.role && grid.access.role !== 'owner'),
      userEmail: () => this.user(),
      get props() { return ensureScripts(self.wb).props; },
      ui: {
        toast: (m, t, s) => this.toast((t ? t + ': ' : '') + m, (s == null ? 5 : s) * 1000),
        ask: (o) => this.ask(o),
        showHtml: (spec) => this.showHtml(spec),
      },
      commit: (tx) => this.grid.pushExternalTx ? this.grid.pushExternalTx(tx) : null,
      save: () => this._save(),
      saveProps: () => this.touch(),
      render: () => this.grid.render(),
      rebuildEngine: () => { this.engine.recalcAll(); },
      select: (sel) => this.select(sel),
      activateSheet: (sid) => { if (this.grid.sid() !== sid) this.grid.onTab ? this.grid.onTab(sid) : this.wb.setActive(sid); },
      markStructure: () => { this._structural = true; },
      fetchSync: fetchSync || ((req) => this.fetchSync(req)),
      // On a Mono server: CacheService/LockService are shared with every user
      // and server run of this workbook, and MailApp sends from the server.
      get serverRunner() { return self.onServer(); },
      cacheOp: this.onServer() ? (op, scope, args) => this.serverCall('/api/scripts/cache', { op, scope, args }).value : undefined,
      lockOp: this.onServer() ? (op, scope, ms) => this.serverCall('/api/scripts/lock', { op, scope, ms, token: this.lockToken }).value : undefined,
      mail: this.onServer() ? (message) => { this.serverCall('/api/scripts/mail', { message }); } : undefined,
      renderChart: typeof document !== 'undefined' ? (config, w, h) => renderChartPng(config, w, h) : undefined,   // Charts.newXChart().getAs('image/png')
      // Google services with the signed-in user's own Google account (the server holds the token).
      google: this.onServer() ? (service, req) => this.serverCall('/api/google/call', { service, req }).result : undefined,
      mailQuota: this.onServer() ? () => { const r = this.apiSync('GET', '/api/scripts/server'); return r.ok ? Math.max(0, (r.body.quotas && r.body.quotas.mailPerDay) || 100) : 100; } : undefined,
      // Sharing goes through the same owner-only routes as the Share dialog;
      // the server decides who may do it.
      collaborators: (kind) => { const r = this.apiSync('GET', '/api/workbook/' + encodeURIComponent(this.wb.id) + '/acl'); if (!r.ok) return []; this._owner = r.body.owner && r.body.owner.username; return (r.body.grants || []).filter((g) => (kind === 'edit' ? g.role === 'editor' : g.role !== 'editor')).map((g) => g.username); },
      owner: () => { if (this._owner == null) this.host.collaborators('edit'); return this._owner || (this.user && this.user.username) || ''; },
      share: (username, role) => { const r = role ? this.apiSync('POST', '/api/workbook/' + encodeURIComponent(this.wb.id) + '/share', { username, role }) : this.apiSync('DELETE', '/api/workbook/' + encodeURIComponent(this.wb.id) + '/share/' + encodeURIComponent(username)); if (!r.ok) throw new Error((r.body && (r.body.detail || r.body.error)) || ('Sharing failed (' + r.status + ')')); },
      onTriggersChanged: () => { this.touch(); this.refreshStudio(); },
    };
    // Safe mode: a marker is set while scripts start; if it is still there,
    // the last start never finished (the tab hung or crashed).
    const key = SAFE_KEY(wb.id);
    try { if (this.storage && this.storage.getItem(key)) this.safeMode = true; } catch {}
    try { this.storage && this.storage.setItem(key, nowIso()); } catch {}
    // On a page: the script worker (its own file, served with a policy that
    // blocks the network). User code is never compiled in this thread.
    // ?bridge=1: where the browser gives no shared memory (Safari), the worker is
    // served with a policy that lets it reach one address, the bridge that
    // relays this page's answers (src/scriptBridge.js).
    const spawn = spawnWorker || (typeof Worker !== 'undefined' && typeof document !== 'undefined' ? (o) => new Worker(new URL('./scriptWorker.js' + (o && o.bridge ? '?bridge=1' : ''), import.meta.url), { type: 'module', name: 'mono-scripts' }) : null);
    // mono.scripts.noSharedMemory=1 (this device) makes any browser take the bridge path: the way to test it without Safari.
    let noShared = false; try { noShared = !!(this.storage && this.storage.getItem('mono.scripts.noSharedMemory')); } catch {}
    this.rt = spawn ? new WorkerRuntime(this.host, { spawn, shared: noShared ? false : undefined, bridge: () => (this.onServer() ? { url: '/script-bridge/', csrf: this.csrfHeader()['X-Mono-CSRF'] || '' } : null) }) : new ScriptRuntime(this.host);
    this.rt.onBusy = () => this.syncRunButton();
    this.rt.onExecution = (ex) => this.onExecution(ex);
    this.rt.onCustomBatch = (b) => { this.lastCustomBatch = b; };
    // The worker reported what the project contains: custom functions may have appeared or changed.
    this.rt.onProject = ({ hadCustom }) => { if (this.disposed) return; if (hadCustom || this.rt.customFunctionNames().length) { this.engine.recalcAll(); this.grid.render(); } this.refreshStudio(); };
    if (this.safeMode) this.rt.sessionPaused = true;
    this.attachEngine();
    this._clock = typeof setInterval === 'function' ? setInterval(() => this.tick(), 30000) : null;
    if (typeof location !== 'undefined' && typeof history !== 'undefined') setTimeout(() => this.googleReturnNotice(), 500);
  }
  get wb() { return this.grid.wb; }
  get engine() { return this.grid.engine || this._engine0; }
  /** (Re)attach the custom-function resolver, e.g. after the grid rebuilt its engine. */
  attachEngine() {
    const e = this.engine;
    const paused = () => this.safeMode || this.rt.paused();
    e.setCustomResolver((n, a, f) => (paused() ? undefined : this.rt.invokeCustom(n, a, f)));
    if (this.rt.customFunctionNames().length) e.recalcAll();
  }
  /** The start finished: clear the safe-mode marker. */
  started() {
    const key = SAFE_KEY(this.wb.id);
    const clear = () => { try { this.storage && this.storage.removeItem(key); } catch {} };
    if (typeof setTimeout === 'function') setTimeout(clear, 0); else clear();
  }
  /** Run becomes Stop while a script is running (and back), without redrawing the editor someone is typing in. */
  syncRunButton() {
    const b = this.studio && this.studio.querySelector('[data-act="run"]'); if (!b) return;
    const fn = this.rt.running;
    b.classList.toggle('stop', !!fn);
    b.innerHTML = fn ? '■ Stop' : icon('play', { size: 12 }) + ' Run';
    b.title = fn ? 'Stop ' + fn + ' now: nothing it wrote is applied' : 'Run (Ctrl+Enter)';
    if (fn) b.disabled = false; else b.disabled = !this.rt.list().length || !this.host.canEdit();
  }
  dispose() { this.disposed = true; if (this._clock) clearInterval(this._clock); this.closeStudio(); if (this.rt.dispose) this.rt.dispose(); }
  touch() { const s = ensureScripts(this.wb); s.rev += 1; this._save(); }
  /** Scripts that arrived from elsewhere. Returns true when an unsaved edit
   *  here was kept (the caller then saves it on top). */
  applyRemoteScripts(remote) {
    const cur = ensureScripts(this.wb); const keep = this._dirty ? cur.files : null;
    this.wb.scripts = { ...remote, history: remote.history && remote.history.versions && remote.history.versions.length >= (cur.history.versions || []).length ? remote.history : cur.history };
    ensureScripts(this.wb);
    if (keep) this.wb.scripts.files = keep;
    this.rt.compile(); this.refreshStudio();
    return !!keep;
  }

  /* ---------- menus ---------- */
  menus() { return this.safeMode ? [] : this.menuList; }
  mergeMenus(list) {
    for (const m of list || []) { const i = this.menuList.findIndex((x) => x.name === m.name); if (i >= 0) this.menuList[i] = m; else this.menuList.push(m); }
  }

  /* ---------- runs ---------- */
  run(fn, opts = {}) {
    if (this.safeMode && !opts.force) { this.toast('Scripts are paused in this workbook (safe mode).'); return null; }
    const out = this.rt.run(fn, opts);
    const finish = (ex) => {
      this.mergeMenus(ex.menus);
      // Any committed change redraws: formats, banding, groups and rules change no cell value.
      if (ex.status === 'Completed' && (ex.tx || ex.cellsChanged || this._structural || (ex.menus && ex.menus.length))) { this._structural = false; this.grid.render(); }
      if (ex.status === 'Failed' || ex.status === 'Timed out') this.toast((opts.type || 'Script') + ' ' + fn + ': ' + ex.error, 6000, 'bad');
      if (ex.status === 'Stopped') this.toast(fn + ' stopped. Nothing it wrote was applied.');
      this.refreshStudio();
      return ex;
    };
    return out && typeof out.then === 'function' ? out.then(finish) : finish(out);
  }
  runMenu(fn) { return this.run(fn, { type: 'Menu' }); }
  fireOpen() {
    const go = () => {
      const names = this.rt.list(), runs = [];
      if (names.includes('onOpen')) runs.push(this.run('onOpen', { type: 'Trigger', simple: true, eventDesc: { kind: 'open' } }));
      for (const t of this.installable('ON_OPEN')) runs.push(this.runTrigger(t, { kind: 'open', triggerUid: t.id }));
      this.grid.render();
      return runs;
    };
    if (!this.rt.ready) { try { go(); } finally { this.started(); } return; }
    // The worker first reports which functions exist; the start is over when the open runs are.
    this.rt.ready.then(() => (this.disposed ? [] : Promise.all(go()))).catch(() => {}).then(() => this.started());
  }
  installable(event) { const me = this.user(); return ensureScripts(this.wb).triggers.filter((t) => t.event === event && t.enabled !== false && (!t.owner || t.owner === me)); }
  runTrigger(t, eventDesc) {
    const ex = this.run(t.fn, { type: t.event === 'CLOCK' ? 'Time-driven' : 'Trigger', eventDesc, limitMs: this.rt.limits().trigger });
    if (ex && !ex.then) { t.lastRun = Date.now(); t.lastStatus = ex.status; }
    else if (ex) ex.then((x) => { if (x) { t.lastRun = Date.now(); t.lastStatus = x.status; } });
    return ex;
  }
  /** A user edited cells. Runs after the edit's own transaction closes. */
  fireEdit(ev) {
    if (this.safeMode || this.rt.paused()) return;
    const names = this.rt.list();
    const hasSimple = names.includes('onEdit');
    const inst = this.installable('ON_EDIT');
    const change = this.installable('ON_CHANGE');
    if (!hasSimple && !inst.length && !change.length) return;
    const run = () => {
      const edit = { sid: ev.sid, r1: ev.r1, c1: ev.c1, r2: ev.r2, c2: ev.c2, oldValue: ev.oldValue };
      if (hasSimple) this.run('onEdit', { type: 'Trigger', simple: true, eventDesc: { kind: 'edit', ev: edit } });
      for (const t of inst) this.runTrigger(t, { kind: 'edit', ev: edit, triggerUid: t.id });
      for (const t of change) this.runTrigger(t, { kind: 'change', changeType: ev.changeType || 'EDIT', triggerUid: t.id });
    };
    // Apps Script queues at most 2 onEdit events.
    this._editQueue = (this._editQueue || 0);
    if (this._editQueue >= 2) return;
    this._editQueue++;
    setTimeout(() => { this._editQueue--; run(); }, 0);
  }
  /** Selection moved: only the first and last of a burst fire, as in Apps Script. */
  fireSelection(sel) {
    if (this.safeMode || this.rt.paused() || !this.rt.list().includes('onSelectionChange')) return;
    const fire = (s) => this.run('onSelectionChange', { type: 'Trigger', simple: true, eventDesc: { kind: 'selection', sel: { sid: s.sid, r1: s.r1, c1: s.c1, r2: s.r2, c2: s.c2 } } });
    const now = Date.now();
    if (!this._selBurst || now - this._selBurst > 2000) { this._selBurst = now; fire(sel); return; }
    this._selBurst = now; clearTimeout(this._selTimer); this._selPending = sel;
    this._selTimer = setTimeout(() => { this._selBurst = 0; fire(this._selPending); }, 2000);
  }
  /** Clock triggers that are due (checked every 30 s while the workbook is open). */
  tick(now = Date.now()) {
    if (this.safeMode || this.rt.paused()) return [];
    const due = dueTriggers(this.installable('CLOCK').filter((t) => (t.runsOn || 'browser') === 'browser'), now, this.rt.timeZone());
    for (const t of due) {
      this.runTrigger(t, clockDesc(now, t));
      t.lastRun = now; t.next = nextRun(t, now, this.rt.timeZone());
      if (t.clock && (t.clock.kind === 'after' || t.clock.kind === 'at' || t.clock.kind === 'atDate')) t.enabled = false;
    }
    if (due.length) this.touch();
    return due;
  }

  onExecution(ex) {
    if (this.studio && ex.status === 'Previewed') this.showPreview(ex);
  }

  /* ---------- Ui bridges ---------- */
  ask({ kind, title, text, buttons }) {
    const msg = (title ? title + '\n\n' : '') + text;
    if (typeof window === 'undefined') return { button: 'OK', text: '' };
    if (kind === 'prompt') {
      const v = window.prompt(msg + (buttons === 'YES_NO' || buttons === 'YES_NO_CANCEL' ? '\n\n(OK = Yes, Cancel = No)' : ''), '');
      if (v === null) return { button: buttons === 'YES_NO' ? 'NO' : 'CANCEL', text: '' };
      return { button: buttons === 'YES_NO' || buttons === 'YES_NO_CANCEL' ? 'YES' : 'OK', text: v };
    }
    if (buttons === 'OK' || !buttons) { window.alert(msg); return { button: 'OK' }; }
    if (buttons === 'OK_CANCEL') return { button: window.confirm(msg) ? 'OK' : 'CANCEL' };
    if (buttons === 'YES_NO') return { button: window.confirm(msg + '\n\n(OK = Yes, Cancel = No)') ? 'YES' : 'NO' };
    // YES_NO_CANCEL with only native dialogs: ask Yes, then No.
    if (window.confirm(msg + '\n\nOK = Yes')) return { button: 'YES' };
    return { button: window.confirm('Choose No?\n\nOK = No, Cancel = Cancel') ? 'NO' : 'CANCEL' };
  }
  toast(msg, ms = 2800, kind = '') {
    if (typeof document === 'undefined') return;
    let t = document.getElementById('msScriptToast');
    if (!t) { t = document.createElement('div'); t.id = 'msScriptToast'; t.className = 'ms-stoast'; document.body.appendChild(t); }
    t.textContent = String(msg); t.dataset.kind = kind; t.classList.add('show');
    clearTimeout(this._tt); this._tt = setTimeout(() => t.classList.remove('show'), ms);
  }
  select(sel) {
    const g = this.grid; if (sel.sid !== g.sid() && g.onTab) g.onTab(sel.sid);
    g.anchor = { r: sel.r1, c: sel.c1 }; g.active = { r: sel.r1, c: sel.c1 };
    if (!sel.current) g.active = { r: sel.r2, c: sel.c2 };
    g.selKind = 'cell'; if (g.applySelection) g.applySelection();
  }
  /** Coming back from Google's consent screen: say what was connected. */
  googleReturnNotice() {
    try {
      const q = new URLSearchParams(location.search); if (!q.has('google') && !q.has('google_error')) return;
      if (q.get('google_error')) this.toast('Google: ' + q.get('google_error'), 8000, 'bad');
      else this.toast('Google connected: ' + q.get('google') + (q.get('google_missing') ? ' (not granted: ' + q.get('google_missing') + ')' : ''), 7000);
      history.replaceState(null, '', location.pathname + location.hash);
    } catch {}
  }
  /** Signed in to a Mono server (not a local-only workbook). */
  onServer() { return typeof XMLHttpRequest !== 'undefined' && !!(globalThis.MonoAuth && globalThis.MonoAuth.user); }
  /** POST to a Mono Scripts route for this workbook; throws the server's message on refusal. */
  serverCall(path, body) {
    const r = this.apiSync('POST', path, { workbookId: this.wb.id, ...body });
    if (!r.ok) throw new Error((r.body && (r.body.error || r.body.detail)) || 'The Mono server refused (' + r.status + ')');
    return r.body;
  }
  /** Synchronous same-origin JSON call (Apps Script services are synchronous). */
  apiSync(method, path, body) {
    if (typeof XMLHttpRequest === 'undefined') return { ok: false, status: 0, body: { error: 'This needs the Mono server' } };
    const x = new XMLHttpRequest();
    x.open(method, path, false);
    if (body !== undefined) x.setRequestHeader('Content-Type', 'application/json');
    try { const csrf = globalThis.MonoAuth && globalThis.MonoAuth.csrf; if (csrf) x.setRequestHeader('X-Mono-CSRF', typeof csrf === 'function' ? csrf() : csrf); } catch {}
    x.send(body === undefined ? null : JSON.stringify(body));
    let out = {}; try { out = JSON.parse(x.responseText || '{}'); } catch {}
    return { ok: x.status >= 200 && x.status < 300 && out.ok !== false, status: x.status, body: out };
  }
  fetchSync(req) {
    if (typeof XMLHttpRequest === 'undefined') return { error: 'UrlFetchApp needs the Mono server' };
    const x = new XMLHttpRequest();
    x.open('POST', '/api/scripts/fetch', false);           // synchronous, like UrlFetchApp
    x.setRequestHeader('Content-Type', 'application/json');
    try { const csrf = globalThis.MonoAuth && globalThis.MonoAuth.csrf; if (csrf) x.setRequestHeader('X-Mono-CSRF', typeof csrf === 'function' ? csrf() : csrf); } catch {}
    x.send(JSON.stringify({ workbookId: this.wb.id, request: req }));
    let body = {}; try { body = JSON.parse(x.responseText || '{}'); } catch {}
    if (x.status !== 200) return { error: body.error || ('UrlFetchApp: the Mono server refused the request (' + x.status + ')') };
    return body;
  }

  /* ---------- HtmlService dialogs and sidebars ---------- */
  showHtml(spec) {
    if (typeof document === 'undefined') return;
    const id = 'msHtml' + Math.random().toString(36).slice(2, 8);
    const wrap = document.createElement('div');
    wrap.className = 'ms-shtml ms-shtml-' + spec.mode; wrap.id = id;
    const w = spec.mode === 'sidebar' ? 320 : Math.min(spec.width || 600, innerWidth - 32), h = spec.mode === 'sidebar' ? null : Math.min(spec.height || 425, innerHeight - 64);
    wrap.innerHTML = `${spec.mode === 'modal' ? '<div class="ms-shtml-back"></div>' : ''}<div class="ms-shtml-box" style="width:${w}px;${h ? 'height:' + (h + 40) + 'px' : ''}"><div class="ms-shtml-head"><b>${escH(spec.title || '')}</b><span class="ms-shtml-by">by ${escH(this.wb.name)}</span><button class="ms-shtml-x" title="Close" aria-label="Close">${icon('x', { size: 14 })}</button></div><iframe sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-popups-to-escape-sandbox" title="${escH(spec.title || 'Script')}"></iframe>${spec.mode === 'sidebar' ? '<div class="ms-shtml-grip" title="Drag to resize"></div>' : ''}</div>`;
    document.body.appendChild(wrap);
    const frame = wrap.querySelector('iframe');
    const token = Math.random().toString(36).slice(2);
    frame.srcdoc = bridgeSource(token) + spec.html;
    const close = () => { window.removeEventListener('message', onMsg); wrap.remove(); };
    wrap.querySelector('.ms-shtml-x').onclick = close;
    const box = wrap.querySelector('.ms-shtml-box');
    const grip = wrap.querySelector('.ms-shtml-grip');
    if (grip) grip.onpointerdown = (e) => { e.preventDefault(); const x0 = e.clientX, w0 = box.offsetWidth; const mv = (m) => { box.style.width = Math.max(240, Math.min(innerWidth - 80, w0 + (x0 - m.clientX))) + 'px'; }; const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); }; addEventListener('pointermove', mv); addEventListener('pointerup', up); };
    let inFlight = 0; const queue = [];
    const onMsg = (e) => {
      if (e.source !== frame.contentWindow) return;
      const m = e.data || {}; if (m.token !== token) return;
      if (m.type === 'close') return close();
      if (m.type === 'size') { if (m.width) box.style.width = m.width + 'px'; if (m.height) box.style.height = (m.height + 40) + 'px'; return; }
      if (m.type === 'focus') { this.grid.focusGrid && this.grid.focusGrid(); return; }
      if (m.type === 'run') {
        const go = () => {
          inFlight++;
          let ex;
          try {
            if (String(m.fn).endsWith('_')) throw new Error('Script function not found: ' + m.fn);
            ex = this.run(m.fn, { type: 'Html', eventDesc: { kind: 'html', args: m.args || [] } });
          } catch (err) { ex = { status: 'Failed', error: String(err.message || err) }; }
          Promise.resolve(ex).then((x) => {
            inFlight--;
            const ok = x && x.status === 'Completed';
            let result = ok ? x.result : undefined;
            try { result = result === undefined ? null : JSON.parse(JSON.stringify(result)); } catch { result = null; }
            frame.contentWindow && frame.contentWindow.postMessage({ token, type: 'result', id: m.id, ok, result, error: ok ? null : (x ? x.error : 'Script failed') }, '*');
            const next = queue.shift(); if (next) next();
          });
        };
        if (inFlight >= 10) queue.push(go); else go();
      }
    };
    window.addEventListener('message', onMsg);
    return { close, frame };
  }

  /* ============================================================
     Script Studio
     ==========================================================*/
  openEditor() { this.openStudio(); }
  openStudio(panel) {
    if (this.disposed) return;
    if (panel) this.state.panel = panel;
    if (this.studio) { this.renderStudio(); return; }
    const el = document.createElement('aside');
    el.className = 'ms-studio'; el.id = 'msStudio'; el.setAttribute('aria-label', 'Script Studio');
    document.body.appendChild(el); document.body.classList.add('studio-open');
    this.studio = el;
    if (this.full == null) { try { this.full = !!(this.storage && this.storage.getItem('mono.scripts.full')); } catch { this.full = false; } }
    el.classList.toggle('full', this.full); document.body.classList.toggle('studio-full', this.full);
    this.renderStudio();
    window.dispatchEvent(new Event('resize'));
  }
  /** Full view: the Studio covers the whole window so long lines and big
   *  files fit; the choice is remembered on this device. */
  setFull(on) {
    this.full = !!on;
    try { this.storage && this.storage.setItem('mono.scripts.full', this.full ? '1' : ''); } catch {}
    if (!this.studio) return;
    this.saveCurrent(true);
    this.studio.classList.toggle('full', this.full); document.body.classList.toggle('studio-full', this.full);
    this.renderStudio();
    window.dispatchEvent(new Event('resize'));
    const ta = this.studio.querySelector('textarea'); if (ta) ta.focus();
  }
  closeStudio() {
    if (!this.studio) return;
    this.saveCurrent(true);
    this.studio.remove(); this.studio = null; document.body.classList.remove('studio-open', 'studio-full');
    window.dispatchEvent(new Event('resize'));
  }
  refreshStudio() { if (this.studio && !this._editingNow) this.renderStudio(); }
  files() { return ensureScripts(this.wb).files; }
  ensureFile() { const f = this.files(); if (!f.length) f.push({ name: 'Code.gs', source: STARTER }); return f; }

  renderStudio() {
    const el = this.studio; if (!el) return;
    const s = this.state; const files = this.ensureFile();
    if (s.file >= files.length) s.file = 0;
    const fns = this.rt.list();
    if (!s.fn || !fns.includes(s.fn)) s.fn = fns[0] || '';
    const canEdit = this.host.canEdit();
    const rail = [['files', 'edit', 'Files'], ['triggers', 'refresh-cw', 'Triggers'], ['executions', 'layers', 'Executions'], ['history', 'history', 'History'], ['github', 'workflow', 'GitHub'], ['properties', 'key', 'Properties'], ['secrets', 'lock', 'Secrets'], ['settings', 'settings', 'Settings']];
    el.innerHTML = `
      <div class="ss-head"><span class="ss-title">${escH(this.wb.name)}</span><span class="ss-sub">Mono Scripts</span><span class="ss-sp"></span>
        ${this.safeMode ? '<span class="ss-chip bad">safe mode</span>' : ''}
        <button class="ss-btn ghost" data-act="full" title="${this.full ? 'Back to side panel (Ctrl+Shift+F)' : 'Full view: use the whole window (Ctrl+Shift+F)'}" aria-pressed="${this.full ? 'true' : 'false'}">${icon(this.full ? 'minimize' : 'maximize', { size: 13 })}</button>
        <button class="ss-btn ghost" data-act="close" title="Close (Esc)">${icon('x', { size: 13 })}</button></div>
      ${this.safeMode ? `<div class="ss-banner bad">Scripts are paused: last time this workbook opened, a script didn't finish starting. Your data is safe. <button class="ss-btn" data-act="safe-run">Run scripts this time</button></div>` : ''}
      <div class="ss-tools">
        <select class="ss-fn" data-act="fn" aria-label="Function to run">${fns.length ? fns.map((n) => `<option${n === s.fn ? ' selected' : ''}>${escH(n)}</option>`).join('') : '<option value="">(no functions)</option>'}</select>
        <button class="ss-btn pri${this.rt.running ? ' stop' : ''}" data-act="run" ${(!fns.length || !canEdit) && !this.rt.running ? 'disabled' : ''} title="${this.rt.running ? 'Stop ' + escH(this.rt.running) + ' now: nothing it wrote is applied' : 'Run (Ctrl+Enter)'}">${this.rt.running ? '■ Stop' : icon('play', { size: 12 }) + ' Run'}</button>
        <button class="ss-btn gold" data-act="preview" ${!fns.length || !canEdit ? 'disabled' : ''} title="Run without writing; review the changes first (Ctrl+Shift+Enter)">${icon('eye', { size: 12 })} Preview</button>
        ${this.onServer() ? `<button class="ss-btn" data-act="debug" ${!fns.length || !canEdit || (this.debug && this.debug.status !== 'done') ? 'disabled' : ''} title="Debug on the server: click line numbers to set breakpoints, then step through (F8 resume, F10 over, F11 into, Shift+F11 out)">${icon('play', { size: 12 })} Debug</button>` : ''}${this.onServer() ? `<button class="ss-btn" data-act="run-server" ${!fns.length || !canEdit || this._serverBusy ? 'disabled' : ''} title="Run on the Mono server: secrets work, and it is how triggers run with every browser closed">${icon('cloud', { size: 12 })} ${this._serverBusy ? 'Running…' : 'On server'}</button>` : ''}
        <span class="ss-sp"></span>
        <button class="ss-btn" data-act="deploy-new" ${this.onServer() && canEdit && (fns.includes('doGet') || fns.includes('doPost')) ? '' : 'disabled'} title="${!this.onServer() ? 'Web apps need a Mono server' : fns.includes('doGet') || fns.includes('doPost') ? 'Deploy this project as a web app' : 'Write a doGet or doPost function first'}">${icon('link', { size: 12 })} New deployment</button>
        <button class="ss-btn${s.panel === 'deploy' ? ' on' : ''}" data-act="deploy-manage" ${this.onServer() ? '' : 'disabled title="Web apps need a Mono server"'}>Manage deployments</button>
        <span class="ss-saved" data-act="save" title="Save (Ctrl+S)">${this._dirty ? 'Unsaved' : 'Saved'}</span>
      </div>
      <div class="ss-main">
        <nav class="ss-rail">${rail.map(([k, ic, label]) => `<button class="${s.panel === k ? 'on' : ''}" data-panel="${k}" title="${label}" aria-label="${label}">${icon(ic, { size: 15 })}</button>`).join('')}</nav>
        <section class="ss-pane">${this.panelHTML()}</section>
      </div>`;
    this.wireStudio();
  }

  panelHTML() {
    const p = this.state.panel;
    if (p === 'files') return this.filesHTML();
    if (p === 'triggers') return this.triggersHTML();
    if (p === 'executions') return this.executionsHTML();
    if (p === 'history') return this.historyHTML();
    if (p === 'properties') return this.propsHTML();
    if (p === 'settings') return this.settingsHTML();
    if (p === 'secrets') return this.secretsHTML();
    if (p === 'github') return this.githubHTML();
    if (p === 'deploy') return this.deployHTML();
    return '';
  }

  filesHTML() {
    const files = this.files(); const f = files[this.state.file];
    const probs = this.rt.problems;
    const ex = this.rt.executions[0];
    const ct = this.state.consoleTab;
    const logs = ex ? ex.logs : [];
    const changes = ex ? ex.changes : [];
    const tabs = files.map((x, i) => `<span class="ss-tab${i === this.state.file ? ' on' : ''}" data-file="${i}">${escH(x.name)}${probs.some((p) => p.file === x.name && p.severity === 'error') ? ' <i class="ss-dot"></i>' : ''}</span>`).join('');
    return `<div class="ss-tabs">${tabs}<button class="ss-tab add" data-act="new-file" title="New file">${icon('plus', { size: 12 })}</button>${f ? `<button class="ss-tab menu" data-act="file-menu" title="File actions">${icon('more-horizontal', { size: 12 })}</button>` : ''}</div>
      <div class="ss-editor"><div class="ss-gutter" aria-hidden="true"></div><pre class="ss-hl" aria-hidden="true"></pre><textarea class="ss-src" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="${escH(f ? f.name : '')}" ${this.host.canEdit() ? '' : 'readonly'}>${escH(f ? f.source : '')}</textarea><div class="ss-ac" hidden></div>${this.state.aiOpen ? '' : `<button class="ss-ai-fab" data-act="ai-toggle" title="Script AI: describe a change and it is written into the code (one click to undo)" aria-label="Script AI">${icon('sparkles', { size: 16 })}</button>`}</div>
      ${this.state.aiOpen ? this.aiBoxHTML() : ''}
      <div class="ss-console">
        <div class="ss-ctabs">${[['log', 'Log'], ['problems', 'Problems ' + probs.length], ['changes', 'Changes ' + changes.length], ['trace', 'Trace'], ...(this.debug ? [['debug', this.debug.status === 'paused' ? '● Debug (paused)' : 'Debug']] : [])].map(([k, l]) => `<span class="${ct === k ? 'on' : ''}" data-ctab="${k}">${l}</span>`).join('')}<span class="ss-sp"></span>${ex && ex.tx && !ex.undone ? '<button class="ss-btn" data-act="undo-last" title="Undo this run">↶ Undo run</button>' : ''}</div>
        <div class="ss-clog">${ct === 'debug' && this.debug ? this.debugHTML() : this.consoleBody(ex, ct)}</div>
      </div>`;
  }
  consoleBody(ex, tab) {
    if (tab === 'problems') {
      const ps = this.rt.problems;
      return ps.length ? ps.map((p) => `<div class="ss-line ${p.severity}"><a data-goto="${escH(p.file)}:${p.line || 1}">${escH(p.file)}${p.line ? ':' + p.line : ''}</a> ${escH(p.message)}</div>`).join('') : '<div class="ss-muted">No problems.</div>';
    }
    if (!ex) return '<div class="ss-muted">Run a function to see its log here.</div>';
    if (tab === 'changes') {
      if (!ex.changes.length) return '<div class="ss-muted">This run changed no cells.</div>';
      return `${ex.status === 'Previewed' ? `<div class="ss-banner gold">Preview · nothing written yet <span class="ss-sp"></span><button class="ss-btn" data-act="discard">Discard</button><button class="ss-btn ok" data-act="apply">Apply ${ex.changes.length} change${ex.changes.length === 1 ? '' : 's'}</button></div>` : ''}${ex.changes.structural ? '<div class="ss-muted">Rows or columns were inserted or removed; cell addresses before that point are shown as they were.</div>' : ''}<table class="ss-t"><tr><th>Cell</th><th>Before</th><th>After</th><th>Line</th></tr>${ex.changes.slice(0, 500).map((c) => `<tr data-cell="${escH(c.sid)}:${c.r}:${c.c}"><td><a>${escH(c.sheet)}!${addrToA1(c.r, c.c)}</a></td><td class="ss-muted">${c.before === '' ? '(empty)' : escH(c.before)}</td><td>${c.after === '' ? '(empty)' : escH(c.after)}${c.formatChanged ? ' <i class="ss-muted">· format</i>' : ''}</td><td>${c.line ? `<a data-goto="${escH(this.lineFile(c.line))}">${escH(this.lineFile(c.line))}</a>` : ''}</td></tr>`).join('')}</table>`;
    }
    if (tab === 'trace') return ex.trace.length ? ex.trace.slice(0, 500).map((t) => `<div class="ss-line"><span class="ss-muted">${escH(t.op)}</span> ${escH(t.sheet || '')}!${escH(t.a1)} ${t.line ? `<a data-goto="${escH(this.lineFile(t.line))}">${escH(this.lineFile(t.line))}</a>` : ''}</div>`).join('') : '<div class="ss-muted">No spreadsheet calls.</div>';
    const head = `<div class="ss-line"><b>${escH(new Date(ex.start).toLocaleTimeString())}</b> ${escH(ex.type)} · ${escH(ex.fn)}</div>`;
    const body = ex.logs.map((l) => `<div class="ss-line ${l.level}"><span class="ss-muted">${escH(l.t || '')}</span> ${escH(l.text != null ? l.text : l)}</div>`).join('');
    const tail = `<div class="ss-line ${ex.status === 'Completed' || ex.status === 'Previewed' ? 'ok' : 'error'}">${ex.status === 'Completed' ? '✓ Completed' : ex.status === 'Previewed' ? '◉ Previewed' : '✕ ' + escH(ex.status)} in ${ex.durationMs} ms · ${ex.cellsChanged} cell${ex.cellsChanged === 1 ? '' : 's'} changed${ex.error ? ' · ' + escH(ex.error) + (ex.line ? ` <a data-goto="${escH(ex.file)}:${ex.line}">${escH(ex.file)}:${ex.line}</a>` : '') : ''}</div>`;
    return head + body + tail;
  }
  lineFile(line) { const { map } = { map: this.rt._map || [] }; for (const m of map) if (line >= m.from && line <= m.to) return m.name + ':' + (line - m.from + 1); return 'line ' + line; }

  lastRunText(t) {
    if (t.runsOn === 'server') {
      if (this.onServer() && !this._serverRunsLoaded) { this._serverRunsLoaded = true; this.loadServerRuns(); }
      const st = (this.serverTriggerState || {})[t.id];
      if (!st || !st.lastRun) return '—';
      return escH(new Date(st.lastRun).toLocaleString()) + ' · ' + (st.lastError ? '<span class="ss-chip bad" title="' + escH(st.lastError) + '">' + escH(st.lastStatus || 'Failed') + '</span>' : escH(st.lastStatus || 'Running'));
    }
    return t.lastRun ? escH(new Date(t.lastRun).toLocaleString()) + ' · ' + escH(t.lastStatus || '') : '—';
  }
  triggersHTML() {
    const s = ensureScripts(this.wb); const names = this.rt.list();
    const simple = SIMPLE_TRIGGERS.filter((n) => names.includes(n));
    const rows = s.triggers.map((t, i) => `<tr><td><input type="checkbox" data-trig-on="${i}" ${t.enabled !== false ? 'checked' : ''} aria-label="On"></td><td class="mono">${escH(t.fn)}</td><td>${escH(describeTrigger(t))}</td><td>${escH(t.owner || '')}</td><td>${t.event === 'CLOCK' && this.onServer() ? `<button class="ss-btn ghost" data-trig-where="${i}" title="Switch where this trigger runs">${t.runsOn === 'server' ? 'Server' : 'This browser'}</button>` : 'Browser'}</td><td>${this.lastRunText(t)}</td><td><button class="ss-btn" data-trig-run="${i}">Run now</button> <button class="ss-btn" data-trig-del="${i}" title="Delete">${icon('trash', { size: 12 })}</button></td></tr>`).join('');
    return `<div class="ss-phead"><b>Triggers</b><span class="ss-muted">${s.triggers.length} installable · simple: ${simple.length ? simple.map(escH).join(', ') : 'none'}</span><span class="ss-sp"></span><button class="ss-btn pri" data-act="add-trigger">${icon('plus', { size: 12 })} Add trigger</button></div>
      <div class="ss-scroll"><table class="ss-t"><tr><th>On</th><th>Function</th><th>Event</th><th>Owner</th><th>Runs on</th><th>Last run</th><th></th></tr>${rows || '<tr><td colspan="7" class="ss-muted">No installable triggers yet.</td></tr>'}</table>
      <p class="ss-muted ss-note">${this.onServer() ? 'Time-driven triggers marked <b>Server</b> run on the Mono server with every browser closed, as their owner. Edit, change and open triggers run in the browser of whoever edits or opens the workbook.' : 'Triggers run in this browser while the workbook is open. On a Mono server, time-driven triggers run with every browser closed.'}</p></div>`;
  }
  executionsHTML() {
    if (this.onServer() && !this._serverRunsLoaded) { this._serverRunsLoaded = true; this.loadServerRuns(); }
    const seen = new Set(this.rt.executions.map((x) => x.id));
    const fromServer = (this.serverRuns || []).filter((x) => !seen.has(x.id) && x.type !== 'Server').map((x) => ({ ...x, trace: [], changes: [], server: true, type: x.type + ' (server)' }));
    const list = [...this.rt.executions, ...fromServer].sort((a, b) => b.start - a.start); const sel = this.state.selected && list.find((x) => x.id === this.state.selected);
    const rows = list.map((x) => `<tr class="${sel && sel.id === x.id ? 'on' : ''}" data-exec="${x.id}"><td>${escH(new Date(x.start).toLocaleTimeString())}</td><td class="mono">${escH(x.fn)}</td><td>${escH(x.type)}</td><td>${x.durationMs} ms</td><td><span class="ss-chip ${x.status === 'Completed' ? 'ok' : x.status === 'Previewed' ? 'gold' : x.status === 'Running' ? 'gold' : 'bad'}">${escH(x.status)}</span></td><td>${x.cellsChanged || 0}</td></tr>`).join('');
    return `<div class="ss-phead"><b>Executions</b><span class="ss-muted">${this.onServer() ? 'this session and the server, newest first' : 'this session, newest first'}</span>${this.onServer() ? '<span class="ss-sp"></span><button class="ss-btn ghost" data-act="refresh-runs">Refresh</button>' : ''}</div>
      <div class="ss-split"><div class="ss-scroll"><table class="ss-t"><tr><th>Started</th><th>Function</th><th>Type</th><th>Duration</th><th>Status</th><th>Cells</th></tr>${rows || '<tr><td colspan="6" class="ss-muted">Nothing has run yet.</td></tr>'}</table></div>
      ${sel ? `<div class="ss-detail"><b>${escH(sel.fn)} · ${escH(sel.status)}</b>${sel.error ? `<div class="ss-line error">${escH(sel.error)}${sel.line ? ` <a data-goto="${escH(sel.file)}:${sel.line}">${escH(sel.file)}:${sel.line}</a>` : ''}</div>` : ''}
        <div class="ss-row"><button class="ss-btn" data-act="rerun">↻ Re-run</button>${sel.status === 'Failed' || sel.status === 'Timed out' ? '<button class="ss-btn gold" data-act="fix-ai">✦ Fix with AI</button>' : ''}${sel.tx && !sel.undone ? '<button class="ss-btn" data-act="undo-exec">↶ Undo this run</button>' : ''}<button class="ss-btn" data-act="dl-log">${icon('download', { size: 12 })} Log</button></div>
        <div class="ss-clog">${this.consoleBody(sel, 'log')}${sel.changes.length ? this.consoleBody(sel, 'changes') : ''}</div></div>` : ''}</div>`;
  }
  historyHTML() {
    const h = ensureScripts(this.wb).history;
    const sel = this.state.version && h.versions.find((v) => v.id === this.state.version);
    const rows = h.versions.slice().reverse().map((v) => `<tr class="${sel && sel.id === v.id ? 'on' : ''}" data-ver="${v.id}"><td>${escH(new Date(v.t).toLocaleString())}</td><td>${v.label ? '<b>' + escH(v.label) + '</b>' : 'Save'}</td><td>${escH(v.by || '')}</td></tr>`).join('');
    let diff = '';
    if (sel) {
      const cur = Object.fromEntries(this.files().map((f) => [f.name, f.source || '']));
      const old = Object.fromEntries(Object.entries(sel.files).map(([n, hh]) => [n, h.blobs[hh] || '']));
      const names = [...new Set([...Object.keys(old), ...Object.keys(cur)])];
      diff = names.map((n) => { const d = lineDiff(old[n] || '', cur[n] || ''); const changed = d.some((x) => x.t !== '='); return changed ? `<div class="ss-dfile">${escH(n)}${!(n in old) ? ' (added since)' : !(n in cur) ? ' (deleted since)' : ''}</div><pre class="ss-diff">${d.filter((x, i, a) => x.t !== '=' || (a[i - 1] && a[i - 1].t !== '=') || (a[i + 1] && a[i + 1].t !== '=')).map((x) => `<span class="${x.t === '+' ? 'add' : x.t === '-' ? 'del' : ''}">${x.t === '=' ? ' ' : x.t} ${escH(x.s)}</span>`).join('\n')}</pre>` : ''; }).join('') || '<div class="ss-muted">Same as the current code.</div>';
    }
    return `<div class="ss-phead"><b>History</b><span class="ss-muted">${h.versions.length} versions · every save is kept</span><span class="ss-sp"></span><button class="ss-btn" data-act="name-version">Name this version</button></div>
      <div class="ss-split"><div class="ss-scroll"><table class="ss-t"><tr><th>When</th><th>Version</th><th>By</th></tr>${rows || '<tr><td colspan="3" class="ss-muted">Save to start the history.</td></tr>'}</table></div>
      ${sel ? `<div class="ss-detail"><div class="ss-row"><b>Compared with current code</b><span class="ss-sp"></span><button class="ss-btn pri" data-act="restore-version">↶ Restore this version</button></div>${diff}</div>` : ''}</div>`;
  }
  propsHTML() {
    const kind = this.state.props || 'script'; const P = ensureScripts(this.wb).props;
    const store = kind === 'user' ? ((P.user || {})[this.user() || '_'] || {}) : (P[kind] || {});
    const rows = Object.entries(store).map(([k, v]) => `<tr><td class="mono">${escH(k)}</td><td class="mono">${escH(String(v).slice(0, 200))}</td><td><button class="ss-btn" data-prop-del="${escH(k)}">${icon('trash', { size: 12 })}</button></td></tr>`).join('');
    return `<div class="ss-phead"><b>Properties</b><span class="ss-sp"></span><button class="ss-btn pri" data-act="add-prop">${icon('plus', { size: 12 })} Property</button></div>
      <div class="ss-ctabs">${[['script', 'Script'], ['document', 'Document'], ['user', 'User · you']].map(([k, l]) => `<span class="${kind === k ? 'on' : ''}" data-props="${k}">${l}</span>`).join('')}</div>
      <div class="ss-scroll"><table class="ss-t"><tr><th>Key</th><th>Value</th><th></th></tr>${rows || '<tr><td colspan="3" class="ss-muted">No properties.</td></tr>'}</table>
      <p class="ss-muted ss-note">Read with PropertiesService. Limits as Google: 9 KB a value, 500 KB a store. Encrypted secrets that never leave the server need the Mono server (Phase 4).</p></div>`;
  }
  settingsHTML() {
    const s = ensureScripts(this.wb); const L = { ...DEFAULT_LIMITS, ...(s.limits || {}) };
    const sec = (ms) => Math.round(ms / 1000);
    return `<div class="ss-phead"><b>Project settings</b></div><div class="ss-scroll ss-form">
      <label>Time zone <input data-set="timeZone" value="${escH(s.timeZone || defaultTimeZone())}" spellcheck="false"></label>
      <label>Run limit, seconds <input type="number" min="1" max="3600" data-set="run" value="${sec(L.run)}"></label>
      <label>Trigger limit, seconds <input type="number" min="1" max="3600" data-set="trigger" value="${sec(L.trigger)}"> <span class="ss-muted">simple triggers: ${sec(L.simpleTrigger)} s</span></label>
      <label>Custom function limit, seconds per call <input type="number" min="1" max="300" data-set="custom" value="${sec(L.custom)}"></label>
      <label>Web requests allowed to (one https:// prefix per line) <textarea data-set="urlAllowlist" rows="3" spellcheck="false">${escH((s.urlAllowlist || []).join('\n'))}</textarea></label>
      <label class="ss-check"><input type="checkbox" data-set="paused" ${s.paused ? 'checked' : ''}> Pause all scripts in this workbook</label>
      ${this.googleHTML()}
      <div class="ss-row"><button class="ss-btn" data-act="export">${icon('download', { size: 12 })} Export project (.zip)</button><button class="ss-btn" data-act="import">${icon('upload', { size: 12 })} Import Apps Script project</button><button class="ss-btn" data-act="macros">${icon('keyboard', { size: 12 })} Macros</button></div>
    </div>`;
  }

  wireStudio() {
    const el = this.studio; const $ = (sel) => el.querySelector(sel); const $$ = (sel) => [...el.querySelectorAll(sel)];
    const act = (name, fn) => $$(`[data-act="${name}"]`).forEach((b) => { b.onclick = fn; });
    act('close', () => this.closeStudio());
    act('full', () => this.setFull(!this.full));
    act('safe-run', () => { this.safeMode = false; this.rt.sessionPaused = false; this.attachEngine(); this.fireOpen(); this.renderStudio(); });
    const fnSel = $('.ss-fn'); if (fnSel) fnSel.onchange = () => { this.state.fn = fnSel.value; };
    act('run', () => (this.rt.running ? this.rt.stop() : this.runFromEditor(false)));
    act('run-server', () => this.runOnServer(this.state.fn));
    act('refresh-runs', () => this.loadServerRuns());
    act('google-connect', () => { const pick = [...this.studio.querySelectorAll('[data-gsvc]')].filter((b) => b.checked && !b.disabled).map((b) => b.dataset.gsvc); if (!pick.length) { this.toast('Tick the Google services your scripts need'); return; } this.saveCurrent(true); if (this.persist) this.persist(); location.href = '/auth/google/start?services=' + encodeURIComponent(pick.join(',')); });
    act('google-disconnect', async () => { const f = await form({ title: 'Disconnect Google?', note: 'Scripts, triggers and web apps you own will stop reaching Gmail, Drive and the rest until you connect again.', buttons: [['ok', 'Disconnect', 'danger']] }); if (f) { await fetch('/api/google/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: '{}' }); this.googleState = null; this.renderStudio(); } });
    const val = (id) => ((this.studio.querySelector('#' + id) || {}).value || '').trim();
    // Read the fields first: ghDo re-renders the panel (busy state), which empties them.
    act('gh-connect', () => { const v = { repo: val('ghRepo'), branch: val('ghBranch'), dir: val('ghDir'), token: val('ghToken') }; this.ghDo('connect', async () => { const r = await this.gh('POST', 'connect', v); this.ghCi = r.ciToken; this.toast('Connected to ' + r.repo); }); });
    act('gh-push', () => { const message = val('ghMsg') || 'Update scripts'; this.ghDo('push', async () => { const r = await this.gh('POST', 'push', { message }); this.toast(r.unchanged ? 'Already in sync' : 'Synced: ' + r.sha.slice(0, 7)); }); });
    act('gh-pull', () => this.ghDo('pull', async () => { this.snapshot('Before pull from GitHub'); const r = await this.gh('POST', 'pull'); this.toast('Pulled ' + r.files + ' file(s) from ' + r.sha.slice(0, 7)); }));
    const sel = this.studio.querySelector('#ghBranchSel'); if (sel) sel.onchange = () => this.ghDo('branch', async () => { await this.gh('POST', 'use-branch', { name: sel.value }); this.toast('On ' + sel.value + ': Pull to load its code, Sync to save yours there'); });
    act('gh-newbranch', async () => { const f = await form({ title: 'New branch', note: 'Starts from the current branch. Work there as a draft; the workbook keeps its current code until you choose.', fields: [{ name: 'name', label: 'Branch name', value: '' }], buttons: [['ok', 'Create', 'primary']] }); if (f && f.name.trim()) this.ghDo('branch', async () => { await this.gh('POST', 'branch', { name: f.name.trim() }); await this.gh('POST', 'use-branch', { name: f.name.trim() }); this.toast('Now on ' + f.name.trim()); }); });
    act('gh-pr', async () => { const f = await form({ title: 'Open pull request', fields: [{ name: 'title', label: 'Title', value: val('ghMsg') || 'Script changes' }, { name: 'body', label: 'Description', value: '' }], buttons: [['ok', 'Open', 'primary']] }); if (f) this.ghDo('pr', async () => { await this.gh('POST', 'push', { message: f.title }); const r = await this.gh('POST', 'pr', { title: f.title, body: f.body }); this.toast('Pull request #' + r.number + ' opened'); try { window.open(r.url, '_blank', 'noopener'); } catch {} }); });
    act('gh-preview', async () => { const b = val('ghPrevBranch'), fn = val('ghPrevFn'); if (!fn) return; try { const r = await this.gh('GET', 'preview', { branch: b }); await this.dryRunFiles(r.files, fn, (dry) => { this.ghDry = dry && { ...dry, branch: b }; }); } catch (e) { this.toast(e.message, 6000, 'bad'); } });
    act('gh-lib', () => { const v = { symbol: val('ghLibSym'), repo: val('ghLibRepo'), tag: val('ghLibTag'), dir: val('ghLibDir') }; this.ghDo('lib', async () => { const r = await this.gh('POST', 'library', v); this.toast(r.symbol + ' ' + r.tag + ' added: use ' + r.symbol + '.someFunction()'); }); });
    $$('[data-gh-unlib]').forEach((b) => { b.onclick = () => this.ghDo('lib', () => this.gh('POST', 'library-remove', { symbol: b.dataset.ghUnlib })); });
    act('gh-workflow', () => this.ghDo('workflow', async () => { await this.gh('POST', 'workflow'); this.toast('Added .github/workflows/mono-impact.yml. Add the MONO_TOKEN secret on GitHub.'); }));
    act('gh-disconnect', async () => { const f = await form({ title: 'Disconnect from GitHub?', note: 'The repository is not changed. The token is deleted from Mono.', buttons: [['ok', 'Disconnect', 'danger']] }); if (f) this.ghDo('disconnect', async () => { await this.gh('POST', 'disconnect'); this.ghCi = null; }); });
    act('debug', () => this.startDebug(this.state.fn));
    $$('[data-dbg]').forEach((b) => { b.onclick = () => {
      const c = b.dataset.dbg;
      if (c === 'close') { this.debug = null; this.state.consoleTab = 'log'; this.renderStudio(); return; }
      if (c === 'addwatch') { const v = (this.studio.querySelector('#dbgWatch') || {}).value || ''; if (v.trim()) { this.watches().push(v.trim()); this.debugCmd('watch'); this.renderStudio(); } return; }
      this.debugCmd(c);
    }; });
    $$('[data-watch-del]').forEach((b) => { b.onclick = () => { this.watches().splice(+b.dataset.watchDel, 1); this.debugCmd('watch'); this.renderStudio(); }; });
    act('ai-toggle', () => { this.saveCurrent(true); this.state.aiOpen = !this.state.aiOpen; this.renderStudio(); const t = this.studio.querySelector('#aiReq'); if (t) t.focus(); });
    act('ai-ask', () => { const t = (this.studio.querySelector('#aiReq') || {}).value || ''; if (t.trim()) this.askAi(t.trim(), null); });
    act('ai-undo', () => this.aiUndo());
    const aiReq = $('#aiReq'); if (aiReq) { aiReq.oninput = () => { this.aiState().request = aiReq.value; }; aiReq.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (aiReq.value.trim() && !this.aiState().loading) this.askAi(aiReq.value.trim(), null); } else if (e.key === 'Escape') { this.state.aiOpen = false; this.renderStudio(); } }; }
    act('deploy-new', () => this.newDeployment());
    act('deploy-manage', () => { this.saveCurrent(true); this.state.panel = this.state.panel === 'deploy' ? 'files' : 'deploy'; this.renderStudio(); });
    act('fix-ai', () => { const ex = this.rt.executions.find((x) => x.id === this.state.selected) || (this.serverRuns || []).find((x) => x.id === this.state.selected); if (ex) this.askAi('Fix this error so ' + ex.fn + '() runs.', { message: ex.error, line: ex.line, file: ex.file, fn: ex.fn }); });
    act('new-deploy', () => this.newDeployment());
    $$('[data-dep-access]').forEach((sel) => { sel.onchange = () => this.deployCall('PATCH', { id: sel.dataset.depAccess, access: sel.value }); });
    $$('[data-dep-update]').forEach((b) => { b.onclick = () => this.deployCall('PATCH', { id: b.dataset.depUpdate, refreshCode: true }).then((x) => x && this.toast('The web app now runs the current code')); });
    $$('[data-dep-del]').forEach((b) => { b.onclick = async () => { const f = await form({ title: 'Delete this deployment?', note: 'Its URL stops working. This cannot be undone.', buttons: [['ok', 'Delete', 'danger']] }); if (f) this.deployCall('DELETE', { id: b.dataset.depDel }); }; });
    $$('[data-dep-copy]').forEach((b) => { b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.depCopy); this.toast('Copied'); } catch { this.toast(b.dataset.depCopy); } }; });
    $$('[data-trig-where]').forEach((b) => { b.onclick = () => { const t = ensureScripts(this.wb).triggers[+b.dataset.trigWhere]; if (!t) return; t.runsOn = t.runsOn === 'server' ? 'browser' : 'server'; t.owner = t.owner || this.user(); this.touch(); this.renderStudio(); this.toast(t.runsOn === 'server' ? 'Runs on the Mono server now, as ' + t.owner : 'Runs in this browser now'); }; });
    const askSecret = async (name) => { const f = await form({ title: name ? 'Replace ' + name : 'Add secret', fields: [...(name ? [] : [{ name: 'name', label: 'Name (letters, digits, _)', value: '' }]), { name: 'value', label: 'Value', value: '' }], buttons: [['ok', 'Save', 'primary']] }); if (f && (name || f.name.trim())) this.secretCall('PUT', { name: name || f.name.trim(), value: f.value }); };
    act('add-secret', () => askSecret(null));
    $$('[data-secret-set]').forEach((b) => { b.onclick = () => askSecret(b.dataset.secretSet); });
    $$('[data-secret-del]').forEach((b) => { b.onclick = async () => { const f = await form({ title: 'Delete ' + b.dataset.secretDel + '?', note: 'Scripts that read it will fail until you add it again.', buttons: [['ok', 'Delete', 'danger']] }); if (f) this.secretCall('DELETE', { name: b.dataset.secretDel }); }; });
    act('preview', () => this.runFromEditor(true));
    act('save', () => this.saveCurrent());
    $$('[data-panel]').forEach((b) => { b.onclick = () => { this.saveCurrent(true); this.state.panel = b.dataset.panel; this.renderStudio(); }; });
    $$('[data-file]').forEach((b) => { b.onclick = () => { this.saveCurrent(true); this.state.file = +b.dataset.file; this.renderStudio(); }; });
    $$('[data-ctab]').forEach((b) => { b.onclick = () => { this.state.consoleTab = b.dataset.ctab; this.renderStudio(); }; });
    $$('[data-goto]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); this.gotoLine(a.dataset.goto); }; });
    $$('tr[data-cell]').forEach((tr) => { tr.onclick = () => { const [sid, r, c] = tr.dataset.cell.split(':'); this.select({ sid, r1: +r, c1: +c, r2: +r, c2: +c, current: true }); }; });
    act('apply', () => { const ex = this.rt.executions.find((x) => x.status === 'Previewed'); if (ex && this.rt.applyPreview(ex)) { this.grid.render(); this.toast('Applied ' + ex.changes.length + ' change' + (ex.changes.length === 1 ? '' : 's')); } this.renderStudio(); });
    act('discard', () => { const ex = this.rt.executions.find((x) => x.status === 'Previewed'); this.rt.discardPreview(ex); this.renderStudio(); });
    act('undo-last', () => this.undoExec(this.rt.executions[0]));
    act('new-file', () => this.newFile());
    act('file-menu', (e) => this.fileMenu(e));
    act('add-trigger', () => this.addTriggerForm());
    $$('[data-trig-on]').forEach((b) => { b.onchange = () => { const t = ensureScripts(this.wb).triggers[+b.dataset.trigOn]; t.enabled = b.checked; this.touch(); }; });
    $$('[data-trig-del]').forEach((b) => { b.onclick = () => { ensureScripts(this.wb).triggers.splice(+b.dataset.trigDel, 1); this.touch(); this.renderStudio(); }; });
    $$('[data-trig-run]').forEach((b) => { b.onclick = () => { const t = ensureScripts(this.wb).triggers[+b.dataset.trigRun]; this.runTrigger(t, t.event === 'CLOCK' ? clockDesc(Date.now(), t) : { kind: 'open', triggerUid: t.id }); this.touch(); }; });
    $$('tr[data-exec]').forEach((tr) => { tr.onclick = () => { this.state.selected = tr.dataset.exec; this.renderStudio(); }; });
    act('rerun', () => { const ex = this.rt.executions.find((x) => x.id === this.state.selected); if (ex) this.run(ex.fn, { type: ex.type }); });
    act('undo-exec', () => this.undoExec(this.rt.executions.find((x) => x.id === this.state.selected)));
    act('dl-log', () => { const ex = this.rt.executions.find((x) => x.id === this.state.selected); if (ex) download(ex.fn + '-' + ex.id + '.log', [ex.fn + ' ' + ex.status + ' ' + new Date(ex.start).toISOString(), ...ex.logs.map((l) => (l.t || '') + ' ' + (l.text ?? l)), ...(ex.error ? [ex.error] : []), '', ...ex.trace.map((t) => t.op + ' ' + (t.sheet || '') + '!' + t.a1 + (t.line ? ' line ' + t.line : ''))].join('\n'), 'text/plain'); });
    $$('tr[data-ver]').forEach((tr) => { tr.onclick = () => { this.state.version = tr.dataset.ver; this.renderStudio(); }; });
    act('name-version', async () => { const f = await form({ title: 'Name this version', fields: [{ name: 'label', label: 'Name' }], buttons: [['ok', 'Save', 'primary']] }); if (f && f.label.trim()) { this.snapshot(f.label.trim()); this.renderStudio(); } });
    act('restore-version', () => this.restoreVersion(this.state.version));
    $$('[data-props]').forEach((b) => { b.onclick = () => { this.state.props = b.dataset.props; this.renderStudio(); }; });
    act('add-prop', async () => { const f = await form({ title: 'Add property', fields: [{ name: 'key', label: 'Key' }, { name: 'value', label: 'Value' }], buttons: [['ok', 'Add', 'primary']] }); if (!f || !f.key.trim()) return; try { this.propStore(this.state.props || 'script')[f.key.trim()] = String(f.value); this.touch(); } catch (e) { this.toast(e.message); } this.renderStudio(); });
    $$('[data-prop-del]').forEach((b) => { b.onclick = () => { delete this.propStore(this.state.props || 'script')[b.dataset.propDel]; this.touch(); this.renderStudio(); }; });
    $$('[data-set]').forEach((inp) => { inp.onchange = () => this.setSetting(inp.dataset.set, inp.type === 'checkbox' ? inp.checked : inp.value); });
    act('export', () => download(this.wb.name.replace(/[^\w.-]+/g, '_') + '-scripts.zip', exportProjectZip(this.wb), 'application/zip'));
    act('import', () => this.importDialog());
    act('macros', () => this.macrosDialog());
    this.wireEditor();
    el.onkeydown = (e) => {
      if (e.key === 'Escape' && !e.target.closest('.ss-ac:not([hidden])')) { if (this.full) this.setFull(false); else this.closeStudio(); }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); this.setFull(!this.full); }
      if (this.debug && this.debug.status === 'paused') { const k = e.key === 'F8' ? 'resume' : e.key === 'F10' ? 'over' : e.key === 'F11' ? (e.shiftKey ? 'out' : 'into') : null; if (k) { e.preventDefault(); this.debugCmd(k); } }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); this.runFromEditor(e.shiftKey); }
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); this.saveCurrent(); }
    };
  }
  propStore(kind) { const P = ensureScripts(this.wb).props; if (kind === 'user') { const all = P.user || (P.user = {}); const k = this.user() || '_'; return all[k] || (all[k] = {}); } return P[kind] || (P[kind] = {}); }

  wireEditor() {
    const el = this.studio; const ta = el.querySelector('.ss-src'); if (!ta) return;
    const hl = el.querySelector('.ss-hl'), gut = el.querySelector('.ss-gutter'), ac = el.querySelector('.ss-ac');
    const f = this.files()[this.state.file];
    const paint = () => {
      const src = ta.value;
      hl.innerHTML = highlight(src) + '\n';
      const n = src.split('\n').length; const errLines = new Set(this.rt.problems.filter((p) => p.file === f.name && p.line).map((p) => p.line));
      const bps = (this.state.bps && this.state.bps[f.name]) || new Set();
      const cur = this.debug && this.debug.status === 'paused' && this.debug.file === f.name ? this.debug.line : -1;
      let g = ''; for (let i = 1; i <= n; i++) g += `<div data-ln="${i}" class="${errLines.has(i) ? 'err' : ''}${bps.has(i) ? ' bp' : ''}${i === cur ? ' cur' : ''}">${i}</div>`; gut.innerHTML = g;
    };
    const sync = () => { hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft; gut.scrollTop = ta.scrollTop; };
    if (this.onServer()) { gut.classList.add('can-bp'); gut.onclick = (e) => { const ln = e.target.closest('[data-ln]'); if (!ln) return; this.toggleBreakpoint(f.name, +ln.dataset.ln); paint(); sync(); }; }
    paint();
    ta.oninput = () => { this._dirty = true; f.source = ta.value; paint(); sync(); const sv = el.querySelector('.ss-saved'); if (sv) sv.textContent = 'Unsaved'; clearTimeout(this._autosave); this._autosave = setTimeout(() => this.saveCurrent(true), 1500); this.autocomplete(ta, ac); };
    ta.onscroll = sync;
    ta.onfocus = () => { this._editingNow = true; }; ta.onblur = () => { this._editingNow = false; setTimeout(() => { ac.hidden = true; }, 150); };
    ta.onkeydown = (e) => {
      if (!ac.hidden && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape')) { this.acKey(e, ta, ac); return; }
      if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('  ', s, ta.selectionEnd, 'end'); ta.oninput(); }
      else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault(); const s = ta.selectionStart; const before = ta.value.slice(0, s); const indent = /[^\n]*$/.exec(before)[0].match(/^\s*/)[0] + (/[{[(]\s*$/.test(before) ? '  ' : '');
        ta.setRangeText('\n' + indent, s, ta.selectionEnd, 'end'); ta.oninput();
      }
    };
    if (this._gotoLine) { const ln = this._gotoLine; this._gotoLine = null; const pos = ta.value.split('\n').slice(0, ln - 1).join('\n').length + (ln > 1 ? 1 : 0); ta.focus(); ta.setSelectionRange(pos, pos); ta.scrollTop = Math.max(0, (ln - 5) * 18); sync(); }
  }
  /** Autocomplete: members of a known global after "Name.", and sheet names inside getSheetByName('. */
  autocomplete(ta, ac) {
    const pos = ta.selectionStart; const before = ta.value.slice(0, pos);
    let items = [], word = '';
    let m = /getSheetByName\(\s*['"]([^'"]*)$/.exec(before);
    if (m) { word = m[1]; items = this.wb.sheets.map((s) => ({ label: s.name, insert: s.name })); }
    else if ((m = /\b(SpreadsheetApp|Utilities|Logger|console|PropertiesService|CacheService|LockService|ScriptApp|HtmlService|Session|UrlFetchApp|ContentService|Browser)\.([A-Za-z_]*)$/.exec(before))) {
      word = m[2]; items = this.completionsFor(m[1]).map((n) => ({ label: n, insert: n }));
    } else if ((m = /\b([A-Za-z_][\w]*)$/.exec(before)) && m[1].length >= 2) {
      word = m[1]; items = ['SpreadsheetApp', 'Utilities', 'Logger', 'PropertiesService', 'CacheService', 'LockService', 'ScriptApp', 'HtmlService', 'Session', 'UrlFetchApp', 'ContentService', 'console', ...this.rt.list()].map((n) => ({ label: n, insert: n }));
    }
    items = items.filter((x) => x.label.toLowerCase().startsWith(word.toLowerCase()) && x.label !== word).slice(0, 12);
    if (!items.length) { ac.hidden = true; return; }
    this._ac = { items, word, i: 0 };
    ac.innerHTML = items.map((x, i) => `<div class="${i === 0 ? 'on' : ''}" data-ac="${i}">${escH(x.label)}</div>`).join('');
    ac.hidden = false;
    const lines = before.split('\n'); ac.style.top = (lines.length * 18 + 6 - ta.scrollTop) + 'px'; ac.style.left = Math.min(320, 46 + lines[lines.length - 1].length * 7.2) + 'px';
    ac.querySelectorAll('[data-ac]').forEach((d) => { d.onmousedown = (e) => { e.preventDefault(); this._ac.i = +d.dataset.ac; this.acKey({ key: 'Enter', preventDefault() {} }, ta, ac); }; });
  }
  completionsFor(global) { return Object.keys(API_HINTS[global] || {}); }
  acKey(e, ta, ac) {
    const st = this._ac; if (!st) return;
    if (e.key === 'Escape') { ac.hidden = true; return; }
    e.preventDefault();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { st.i = (st.i + (e.key === 'ArrowDown' ? 1 : -1) + st.items.length) % st.items.length; ac.querySelectorAll('[data-ac]').forEach((d, i) => d.classList.toggle('on', i === st.i)); return; }
    const it = st.items[st.i]; const s = ta.selectionStart;
    ta.setRangeText(it.insert, s - st.word.length, s, 'end'); ac.hidden = true; ta.oninput(); ac.hidden = true;
  }

  gotoLine(spec) {
    const m = /^(.*):(\d+)$/.exec(spec); if (!m) return;
    const i = this.files().findIndex((f) => f.name === m[1]);
    if (i >= 0) { this.state.file = i; this.state.panel = 'files'; this._gotoLine = +m[2]; this.renderStudio(); }
  }

  runFromEditor(preview) {
    this.saveCurrent(true);
    const fn = this.state.fn; if (!fn) return;
    const ex = this.run(fn, { type: 'Editor', preview, force: true });
    const done = (x) => { this.state.consoleTab = x && x.status === 'Previewed' ? 'changes' : 'log'; this.renderStudio(); if (x && x.status === 'Previewed') this.paintPreview(x); };
    if (ex && ex.then) ex.then(done); else done(ex);
  }
  /** Run a function on the Mono server (saves first, so the server has these edits). */
  async runOnServer(fn) {
    if (!fn || this._serverBusy) return;
    this.saveCurrent(true); this._serverBusy = true; this.renderStudio();
    let ex;
    try {
      if (this.persist) await this.persist();
      const r = await fetch('/api/scripts/run', { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: JSON.stringify({ workbookId: this.wb.id, fn }) });
      const b = await r.json().catch(() => ({}));
      ex = { id: 'srv' + Date.now().toString(36), fn, type: 'Server', start: Date.now(), status: r.ok ? b.status : 'Failed', error: r.ok ? b.error : (b.error || 'The server refused (' + r.status + ')'), line: b.line || null, logs: b.logs || [], trace: [], changes: [], cellsChanged: (b.run && b.run.cellsChanged) || 0, durationMs: (b.run && b.run.durationMs) || 0, result: b.result, server: true };
    } catch (e) { ex = { id: 'srv' + Date.now().toString(36), fn, type: 'Server', start: Date.now(), status: 'Failed', error: 'Could not reach the Mono server: ' + e.message, logs: [], trace: [], changes: [], cellsChanged: 0, durationMs: 0, server: true }; }
    this._serverBusy = false;
    this.rt.executions.unshift(ex);
    if (ex.status !== 'Completed') this.toast('Server run of ' + fn + ': ' + ex.error, 6000, 'bad');
    this.state.consoleTab = 'log'; this.renderStudio();
    return ex;
  }
  csrfHeader() { try { const c = globalThis.MonoAuth && globalThis.MonoAuth.csrf; const v = typeof c === 'function' ? c() : c; return v ? { 'X-Mono-CSRF': v } : {}; } catch { return {}; } }
  /** Server runs and server-trigger status, for the Executions and Triggers panels. */
  async loadServerRuns() {
    if (!this.onServer()) return;
    try { const r = await fetch('/api/scripts/runs?workbookId=' + encodeURIComponent(this.wb.id)); const b = await r.json(); if (r.ok) { this.serverRuns = b.runs || []; this.serverTriggerState = b.triggers || {}; this.refreshStudio(); } } catch {}
  }
  async loadSecrets() {
    if (!this.onServer()) return;
    try { const r = await fetch('/api/scripts/secrets?workbookId=' + encodeURIComponent(this.wb.id)); const b = await r.json(); this.secretList = r.ok ? b.secrets : { error: b.error }; this.refreshStudio(); } catch (e) { this.secretList = { error: e.message }; }
  }
  async secretCall(method, body) {
    const r = await fetch('/api/scripts/secrets', { method, headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: JSON.stringify({ workbookId: this.wb.id, ...body }) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { this.toast(b.error || 'Could not save the secret', 5000, 'bad'); return; }
    this.secretList = b.secrets; this.renderStudio();
  }
  secretsHTML() {
    if (!this.onServer()) return `<div class="ss-phead"><b>Secrets</b></div><p class="ss-muted ss-note">Secrets need a Mono server. Sign in to a server workbook to use them.</p>`;
    if (this.secretList == null) { this.loadSecrets(); return `<div class="ss-phead"><b>Secrets</b></div><p class="ss-muted ss-note">Loading…</p>`; }
    if (this.secretList.error) return `<div class="ss-phead"><b>Secrets</b></div><p class="ss-line error">${escH(this.secretList.error)}</p>`;
    const rows = this.secretList.map((x) => `<tr><td class="mono">${escH(x.name)}</td><td>${escH(new Date(x.updatedAt).toLocaleString())}</td><td>${escH(x.by || '')}</td><td><button class="ss-btn ghost" data-secret-set="${escH(x.name)}">Replace</button><button class="ss-btn ghost" data-secret-del="${escH(x.name)}">Delete</button></td></tr>`).join('');
    return `<div class="ss-phead"><b>Secrets</b><span class="ss-muted">${this.secretList.length} saved</span><span class="ss-sp"></span><button class="ss-btn pri" data-act="add-secret">+ Add secret</button></div>
      <div class="ss-scroll"><table class="ss-t"><tr><th>Name</th><th>Changed</th><th>By</th><th></th></tr>${rows || '<tr><td colspan="4" class="ss-muted">No secrets yet.</td></tr>'}</table>
      <p class="ss-muted ss-note">For API keys and passwords. Values are encrypted on the server and never sent back to any browser or kept in the workbook, so collaborators can't read them. Scripts read them with <code>Secrets.get('NAME')</code> when they run on the server: server triggers, web apps, and On server.</p></div>`;
  }
  /* ---------- Deploy as web app (doGet / doPost) ---------- */
  async loadDeployments() {
    try { const r = await fetch('/api/scripts/deployments?workbookId=' + encodeURIComponent(this.wb.id)); const b = await r.json(); this.deployList = r.ok ? b.deployments : { error: b.error }; } catch (e) { this.deployList = { error: e.message }; }
    this.refreshStudio();
  }
  async deployCall(method, body) {
    if (this.persist) await this.persist();
    const r = await fetch('/api/scripts/deployments', { method, headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: JSON.stringify({ workbookId: this.wb.id, ...body }) });
    const b = await r.json().catch(() => ({}));
    if (!r.ok) { this.toast(b.error || 'Could not change the deployment', 5000, 'bad'); return null; }
    this.loadDeployments(); return b;
  }
  async newDeployment() { const f = await form({ title: 'New deployment', fields: [{ name: 'description', label: 'Description', value: '' }, { name: 'access', label: 'Who has access', type: 'select', value: 'MYSELF', options: [['MYSELF', 'Only me'], ['SIGNED_IN', 'Anyone signed in to Mono'], ['ANYONE', 'Anyone with the link (no account needed)']] }], note: 'It runs as you. With "Anyone", people without an account can run it, and it can read and change this workbook as you.', buttons: [['ok', 'Deploy', 'primary']] }); if (!f) return; const b = await this.deployCall('POST', { description: f.description, access: f.access }); if (b) { this.toast('Deployed: ' + this.appUrl(b.deployment.id)); try { await navigator.clipboard.writeText(this.appUrl(b.deployment.id)); } catch {} } this.state.panel = 'deploy'; this.renderStudio(); }
  appUrl(id, dev) { return location.origin + '/macros/s/' + id + (dev ? '/dev' : '/exec'); }
  deployHTML() {
    const head = '<div class="ss-phead"><b>Deploy as web app</b>';
    if (!this.onServer()) return head + '</div><p class="ss-muted ss-note">Web apps need a Mono server. Sign in to a server workbook to deploy.</p>';
    if (this.deployList == null) { this.loadDeployments(); return head + '</div><p class="ss-muted ss-note">Loading…</p>'; }
    if (this.deployList.error) return head + '</div><p class="ss-line error">' + escH(this.deployList.error) + '</p>';
    const fns = this.rt.list(); const has = fns.includes('doGet') || fns.includes('doPost');
    const who = { ANYONE: 'Anyone with the link', SIGNED_IN: 'Anyone signed in to Mono', MYSELF: 'Only me' };
    const rows = this.deployList.map((d) => `<tr><td><b>${escH(d.description || 'Version ' + d.version)}</b><div class="ss-muted">v${d.version} · by ${escH(d.by)} · ${escH(new Date(d.updated || d.created).toLocaleString())}</div></td>
      <td><select data-dep-access="${escH(d.id)}">${Object.entries(who).map(([k, l]) => `<option value="${k}"${d.access === k ? ' selected' : ''}>${escH(l)}</option>`).join('')}</select></td>
      <td class="ss-dep-url"><input readonly value="${escH(this.appUrl(d.id))}"><button class="ss-btn ghost" data-dep-copy="${escH(this.appUrl(d.id))}" title="Copy">${icon('copy', { size: 12 })}</button></td>
      <td><a class="ss-btn ghost" href="${escH(this.appUrl(d.id, true))}" target="_blank" rel="noopener" title="Run the current code, not the deployed copy (editors only)">Test</a><button class="ss-btn ghost" data-dep-update="${escH(d.id)}" title="Deploy the current code to this URL">Update code</button><button class="ss-btn ghost" data-dep-del="${escH(d.id)}">Delete</button></td></tr>`).join('');
    return head + `<span class="ss-muted">${this.deployList.length} deployment${this.deployList.length === 1 ? '' : 's'}</span><span class="ss-sp"></span><button class="ss-btn pri" data-act="new-deploy" ${has ? '' : 'disabled title="Write a doGet or doPost function first"'}>+ New deployment</button></div>
      <div class="ss-scroll"><table class="ss-t"><tr><th>Deployment</th><th>Who has access</th><th>Web app URL</th><th></th></tr>${rows || '<tr><td colspan="4" class="ss-muted">Nothing deployed yet.</td></tr>'}</table>
      <p class="ss-muted ss-note">A web app runs <code>doGet(e)</code> when its URL is opened and <code>doPost(e)</code> when data is posted to it, always as the person who deployed it, on the Mono server. Each deployment keeps the code it was deployed with until you choose Update code. HtmlService pages run in a sandbox that can't reach anyone's Mono session; ContentService output (JSON, CSV, text) is returned as is, for APIs and webhooks.</p></div>`;
  }
  /* ---------- Script AI: it writes into the editor; one click undoes it ----------
     The button sits in the lower right of the code; it opens a box under the
     editor. An answer goes straight into the files (History keeps the code
     from before), the box says what changed, and Undo puts every file back. */
  aiState() { return this.state.ai || (this.state.ai = { request: '', loading: false, error: null, fixing: null, note: null, undo: null }); }
  sheetShapes() {
    return this.wb.sheets.map((sh) => { const headers = []; for (let c = 0; c < Math.min(sh.cols, 40); c++) headers.push(this.engine.getDisplay(sh.id, 0, c)); while (headers.length && headers[headers.length - 1] === '') headers.pop(); return { name: sh.name, rows: sh.rows, headers }; });
  }
  async askAi(request, fixing = null) {
    const a = this.aiState(); a.request = request; a.fixing = fixing; a.loading = true; a.error = null; a.note = null;
    this.state.panel = 'files'; this.state.aiOpen = true; this.saveCurrent(true); this.renderStudio();
    try {
      const r = await fetch('/api/scripts/ai', { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: JSON.stringify({ workbookId: this.wb.id, request, files: this.files(), sheets: this.sheetShapes(), error: fixing, current: (this.files()[this.state.file] || {}).name }) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(b.error || 'The AI request failed (' + r.status + ')');
      if (!b.files || !b.files.length) a.error = b.explanation || 'The AI did not propose any code.';
      else this.aiWrite(b, request);
    } catch (e) { a.error = e.message; }
    a.loading = false; this.renderStudio();
  }
  /** Put the AI's files into the project, keeping what Undo needs. */
  aiWrite(answer, request) {
    const a = this.aiState(), s = ensureScripts(this.wb);
    const before = s.files.map((f) => ({ ...f }));
    this.snapshot('Before Script AI');
    const changed = [];
    for (const f of answer.files) {
      const i = s.files.findIndex((x) => x.name === f.name), old = i >= 0 ? s.files[i].source || '' : '';
      if (i >= 0 && old === f.source) continue;
      const d = lineDiff(old, f.source);
      changed.push({ name: f.name, added: d.filter((x) => x.t === '+').length, removed: d.filter((x) => x.t === '-').length, isNew: i < 0 });
      if (i >= 0) s.files[i] = { name: f.name, source: f.source }; else s.files.push({ name: f.name, source: f.source });
    }
    if (!changed.length) { a.error = answer.explanation || 'The AI returned the code unchanged.'; return; }
    a.undo = before; a.request = ''; a.fixing = null;
    a.note = { text: answer.explanation || '', changed, run: answer.run || '' };
    this._dirty = true; this.saveCurrent(true); this.snapshot('Script AI: ' + String(request).slice(0, 60));
    const at = s.files.findIndex((x) => x.name === changed[0].name); if (at >= 0) this.state.file = at;
    if (answer.run) this.state.fn = answer.run;
  }
  aiUndo() {
    const a = this.aiState(); if (!a.undo) return;
    ensureScripts(this.wb).files = a.undo; a.undo = null; a.note = null;
    if (this.state.file >= this.files().length) this.state.file = 0;
    this._dirty = true; this.saveCurrent(true); this.snapshot('Undid Script AI');
    this.renderStudio(); this.toast('AI change undone');
  }
  aiBoxHTML() {
    const a = this.aiState(); let status = '';
    if (a.loading) status = '<span class="ss-muted">Writing…</span>';
    else if (a.error) status = `<span class="ss-line error">${escH(a.error)}</span>`;
    else if (a.note) status = `<span class="ss-ai-done">${a.note.changed.map((c) => `<b>${escH(c.name)}</b> ${c.isNew ? 'new' : '+' + c.added + ' −' + c.removed}`).join(' · ')}</span><button class="ss-btn" data-act="ai-undo" title="Put every file back as it was before this change">↶ Undo</button>${a.note.text ? `<span class="ss-ai-note">${escH(a.note.text)}</span>` : ''}`;
    else if (a.fixing) status = `<span class="ss-line error">Fixing: ${escH(a.fixing.message)}</span>`;
    return `<div class="ss-aibox"><div class="ss-aibox-row">${icon('sparkles', { size: 14 })}<textarea id="aiReq" rows="2" spellcheck="true" placeholder="Describe the change, e.g. “every Monday at 9, email me the rows where Status is Late”. Enter to send, Shift+Enter for a new line." ${a.loading ? 'disabled' : ''}>${escH(a.request)}</textarea><button class="ss-btn pri" data-act="ai-ask" ${a.loading ? 'disabled' : ''}>${a.loading ? 'Writing…' : 'Ask'}</button><button class="ss-btn ghost" data-act="ai-toggle" title="Close (Esc)" aria-label="Close Script AI">${icon('x', { size: 13 })}</button></div>${status ? `<div class="ss-aibox-status">${status}</div>` : ''}</div>`;
  }
  /* ---------- Debugger (runs on the server; V8 pauses, the Studio drives it) ---------- */
  breakpoints() { const out = []; for (const [file, set] of Object.entries(this.state.bps || {})) for (const line of set) out.push({ file, line }); return out; }
  toggleBreakpoint(file, line) {
    const bps = this.state.bps || (this.state.bps = {}); const set = bps[file] || (bps[file] = new Set());
    if (set.has(line)) set.delete(line); else set.add(line);
    if (this.debug && this.debug.sid && this.debug.status !== 'done') this.debugCmd('breakpoints');
  }
  watches() { return this.state.watches || (this.state.watches = []); }
  async startDebug(fn) {
    if (!fn) return;
    this.saveCurrent(true);
    if (!this.breakpoints().length) this.toast('No breakpoints: click line numbers to add some. Running to the end.', 4000);
    this.debug = { status: 'starting', fn, seq: 0 }; this.state.consoleTab = 'debug'; this.renderStudio();
    try {
      if (this.persist) await this.persist();
      const r = await fetch('/api/scripts/debug', { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: JSON.stringify({ workbookId: this.wb.id, fn, breakpoints: this.breakpoints(), watches: this.watches() }) });
      const b = await r.json(); if (!r.ok) throw new Error(b.error || 'Could not start the debugger');
      this.debug.sid = b.session; this.pollDebug();
    } catch (e) { this.debug = { status: 'done', fn, result: 'Failed', error: e.message, logs: [] }; this.renderStudio(); }
  }
  async pollDebug() {
    const d = this.debug; if (!d || !d.sid) return;
    while (this.debug === d && d.status !== 'done') {
      let st;
      try { const r = await fetch('/api/scripts/debug/' + encodeURIComponent(d.sid) + '?since=' + (d.seq || 0)); const b = await r.json(); if (!r.ok) throw new Error(b.error); st = b.state; }
      catch (e) { Object.assign(d, { status: 'done', result: 'Failed', error: 'Lost the debug session: ' + e.message }); break; }
      if (st.seq === d.seq) continue;
      Object.assign(d, st);
      if (st.status === 'paused' && st.file) { const i = this.files().findIndex((f) => f.name === st.file); if (i >= 0) { this.state.file = i; this._gotoLine = st.line; } }
      this.state.consoleTab = 'debug'; this.renderStudio();
    }
    this.renderStudio();
  }
  async debugCmd(cmd) {
    const d = this.debug; if (!d || !d.sid) return;
    if (['resume', 'over', 'into', 'out'].includes(cmd)) { d.status = 'running'; this.renderStudio(); }
    await fetch('/api/scripts/debug/' + encodeURIComponent(d.sid), { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: JSON.stringify({ cmd, watches: this.watches(), breakpoints: this.breakpoints() }) }).catch(() => {});
  }
  debugHTML() {
    const d = this.debug; const paused = d.status === 'paused';
    const btn = (cmd, label, key) => `<button class="ss-btn" data-dbg="${cmd}" ${paused ? '' : 'disabled'} title="${key}">${label}</button>`;
    const bar = `<div class="ss-dbg-bar">${btn('resume', '▶ Resume', 'F8')}${btn('over', '↷ Step over', 'F10')}${btn('into', '↓ Step into', 'F11')}${btn('out', '↑ Step out', 'Shift+F11')}<button class="ss-btn" data-dbg="stop" ${d.status === 'done' ? 'disabled' : ''}>■ Stop</button>${d.status === 'done' ? '<button class="ss-btn ghost" data-dbg="close">Close</button>' : ''}<span class="ss-muted">${escH(d.fn)} · ${paused ? 'paused at ' + escH(d.file + ':' + d.line) + ' (' + escH(d.reason || '') + ')' : d.status === 'done' ? escH(d.result || 'finished') : escH(d.status) + '…'}</span></div>`;
    if (d.status === 'done') return bar + (d.error ? `<div class="ss-line error">${escH(d.error)}</div>` : '') + (d.logs || []).map((l) => `<div class="ss-line">${escH(l.text ?? l)}</div>`).join('');
    if (!paused) return bar;
    const locals = (d.locals || []).map((v) => `<tr><td class="mono">${escH(v.name)}</td><td class="mono">${escH(v.value)}</td></tr>`).join('') || '<tr><td class="ss-muted" colspan="2">none</td></tr>';
    const watches = this.watches().map((w, i) => { const v = (d.watches || []).find((x) => x.expr === w); return `<tr><td class="mono">${escH(w)}</td><td class="mono">${escH(v ? v.value : '…')}</td><td><button class="ss-btn ghost" data-watch-del="${i}">×</button></td></tr>`; }).join('');
    const stack = (d.stack || []).map((f) => `<div class="mono">${escH(f.fn)} <a data-goto="${escH(f.file)}:${f.line}">${escH(f.file)}:${f.line}</a></div>`).join('');
    return bar + `<div class="ss-dbg-grid"><div><b>Variables</b><table class="ss-t">${locals}</table></div>
      <div><b>Watch</b><table class="ss-t">${watches}</table><div class="ss-row"><input id="dbgWatch" class="ss-input" placeholder="expression, e.g. total * 2" spellcheck="false"><button class="ss-btn" data-dbg="addwatch">Add</button></div></div>
      <div><b>Call stack</b>${stack}</div></div>${(d.moved || []).map((m) => `<p class="ss-muted ss-note">Breakpoint ${escH(m.from)} has no code to stop on; it stops at line ${m.line} instead.</p>`).join('')}<p class="ss-muted ss-note">Watches are read-only: anything that would change your data is refused.</p>`;
  }
  /* ---------- GitHub: sync scripts (never workbook data) ---------- */
  async gh(method, path, body) {
    const q = method === 'GET' ? '?workbookId=' + encodeURIComponent(this.wb.id) + (body ? '&' + new URLSearchParams(body) : '') : '';
    const r = await fetch('/api/github/' + path + q, { method, headers: { 'Content-Type': 'application/json', ...this.csrfHeader() }, body: method === 'GET' ? undefined : JSON.stringify({ workbookId: this.wb.id, ...(body || {}) }) });
    const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || 'GitHub request failed (' + r.status + ')'); return b;
  }
  async ghLoad() { try { this.ghState = await this.gh('GET', 'status'); if (this.ghState.connected) this.ghState.branches = (await this.gh('GET', 'branches')).branches; } catch (e) { this.ghState = { error: e.message }; } this.refreshStudio(); }
  async ghDo(label, fn) {
    this.ghBusy = label; this.renderStudio();
    try { if (this.persist) await this.persist(); const out = await fn(); this.ghBusy = null; await this.ghLoad(); return out; }
    catch (e) { this.ghBusy = null; this.toast(e.message, 7000, 'bad'); this.renderStudio(); return null; }
  }
  githubHTML() {
    const head = '<div class="ss-phead"><b>GitHub</b><span class="ss-muted">scripts only, never sheet data</span></div>';
    if (!this.onServer()) return head + '<p class="ss-muted ss-note">GitHub sync needs a Mono server.</p>';
    if (this.ghState == null) { this.ghLoad(); return head + '<p class="ss-muted ss-note">Loading…</p>'; }
    const st = this.ghState; const busy = this.ghBusy;
    if (st.error) return head + `<p class="ss-line error">${escH(st.error)}</p>`;
    if (!st.connected) return head + `<div class="ss-scroll"><p class="ss-note">Keep this workbook's scripts in a GitHub repository: branches as drafts, pull requests with a check that shows which cells a change would alter, and libraries pinned to tags. Only the code is synced.</p>
      <div class="ss-ghform"><label>Repository <input id="ghRepo" class="ss-input" placeholder="owner/name" spellcheck="false"></label><label>Branch <input id="ghBranch" class="ss-input" placeholder="main" spellcheck="false"></label><label>Folder <input id="ghDir" class="ss-input" placeholder="(repository root)" spellcheck="false"></label><label>Token <input id="ghToken" class="ss-input" type="password" autocomplete="off" placeholder="github_pat_…"></label>
      <button class="ss-btn pri" data-act="gh-connect" ${busy ? 'disabled' : ''}>${busy ? 'Connecting…' : 'Connect'}</button></div>
      <p class="ss-muted ss-note">Create a <b>fine-grained</b> token on GitHub (Settings → Developer settings → Personal access tokens) for <b>only this repository</b>, with Contents: Read and write and Pull requests: Read and write. Mono keeps it encrypted and never shows it again. Only the workbook's owner can connect.</p>
      ${this.ghCi ? `<div class="ss-line">Sheet-impact check token (shown once): <code>${escH(this.ghCi)}</code><br>Add it to the repository as the Actions secret <b>MONO_TOKEN</b>.</div>` : ''}</div>`;
    const flag = st.remoteChanged ? '<span class="ss-chip bad">GitHub changed: pull first</span>' : st.localChanged ? '<span class="ss-chip">changes to sync</span>' : '<span class="ss-chip">in sync</span>';
    const br = (st.branches || []).map((b) => `<option value="${escH(b.name)}"${b.name === st.branch ? ' selected' : ''}>${escH(b.name)}</option>`).join('');
    const libs = ((ensureScripts(this.wb).libraries) || []).map((l) => `<tr><td class="mono">${escH(l.symbol)}</td><td>${escH(l.repo)}@${escH(l.tag)}${l.path ? '/' + escH(l.path) : ''}</td><td><button class="ss-btn ghost" data-gh-unlib="${escH(l.symbol)}">Remove</button></td></tr>`).join('');
    return head + `<div class="ss-scroll">
      <div class="ss-row"><b>${escH(st.repo)}</b>${st.dir ? ' / ' + escH(st.dir) : ''} <span class="ss-sp"></span>${flag}</div>
      ${this.ghCi ? `<div class="ss-line">Sheet-impact check token (shown once): <code>${escH(this.ghCi)}</code> — add it to the repository as the Actions secret <b>MONO_TOKEN</b>.</div>` : ''}
      <div class="ss-row ss-ghrow"><input id="ghMsg" class="ss-input" placeholder="What changed? (commit message)" style="flex:1"><button class="ss-btn pri" data-act="gh-push" ${busy ? 'disabled' : ''}>${busy === 'push' ? 'Syncing…' : '↑ Sync'}</button><button class="ss-btn" data-act="gh-pull" ${busy ? 'disabled' : ''}>${busy === 'pull' ? 'Pulling…' : '↓ Pull'}</button></div>
      <div class="ss-row ss-ghrow"><span class="ss-muted">Branch</span><select id="ghBranchSel">${br}</select><button class="ss-btn ghost" data-act="gh-newbranch">+ New branch</button><button class="ss-btn ghost" data-act="gh-pr" ${st.branch === st.defaultBranch ? 'disabled title="Switch to a branch first"' : ''}>Open pull request</button></div>
      <div class="ss-row ss-ghrow"><span class="ss-muted">Try another branch's code on this data:</span><select id="ghPrevBranch">${br}</select><input id="ghPrevFn" class="ss-input" placeholder="function" style="width:120px" value="${escH(this.state.fn || '')}"><button class="ss-btn gold" data-act="gh-preview">Dry run</button></div>
      ${this.ghDry ? `<div class="ss-line ${this.ghDry.status === 'Previewed' || this.ghDry.status === 'Completed' ? '' : 'error'}">Dry run of ${escH(this.ghDry.fn)} from ${escH(this.ghDry.branch)}: ${escH(this.ghDry.status)}${this.ghDry.error ? ' · ' + escH(this.ghDry.error) : ''} · ${this.ghDry.changes} cell change${this.ghDry.changes === 1 ? '' : 's'} previewed (nothing written)</div>` : ''}
      <h4>Libraries</h4><table class="ss-t">${libs || '<tr><td class="ss-muted">None. A library is code from another repository, pinned to a tag, used as Name.function().</td></tr>'}</table>
      <div class="ss-row ss-ghrow"><input id="ghLibSym" class="ss-input" placeholder="Name (e.g. DateKit)" style="width:120px"><input id="ghLibRepo" class="ss-input" placeholder="owner/repo" style="width:140px"><input id="ghLibTag" class="ss-input" placeholder="tag (v1.0.0)" style="width:90px"><input id="ghLibDir" class="ss-input" placeholder="folder" style="width:80px"><button class="ss-btn" data-act="gh-lib">Add</button></div>
      <div class="ss-row ss-ghrow"><button class="ss-btn ghost" data-act="gh-workflow" title="Adds .github/workflows/mono-impact.yml to the branch">Add sheet-impact check to the repository</button><span class="ss-sp"></span><button class="ss-btn ghost" data-act="gh-disconnect">Disconnect</button></div>
      <p class="ss-muted ss-note">Sync makes one commit with the .gs and .html files, appsscript.json and mono.json (clasp's layout). Properties, secrets, history and sheet data never leave Mono, and a push that would include a secret's value is refused. Pull keeps the current code in History first.</p></div>`;
  }
  /* ---------- Google account (Phase 7): Gmail, Calendar, Drive, Docs, Slides, Forms ---------- */
  async googleLoad() { try { const r = await fetch('/api/google/status'); this.googleState = await r.json(); } catch (e) { this.googleState = { error: e.message }; } this.refreshStudio(); }
  googleHTML() {
    if (!this.onServer()) return '';
    if (this.googleState == null) { this.googleLoad(); return '<h4>Google account</h4><p class="ss-muted">Loading…</p>'; }
    const g = this.googleState;
    if (g.error) return '<h4>Google account</h4><p class="ss-line error">' + escH(g.error) + '</p>';
    if (!g.configured) return '<h4>Google account</h4><p class="ss-muted ss-note">GmailApp, CalendarApp, DriveApp, DocumentApp, SlidesApp and FormApp work through each person\'s own Google sign-in. An administrator of this Mono server turns that on by setting GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (a Google Cloud OAuth client).</p>';
    const boxes = (g.available || []).map((x) => `<label class="ss-check"><input type="checkbox" data-gsvc="${escH(x.id)}" ${g.services.includes(x.id) ? 'checked disabled' : ''}> ${escH(x.label)}</label>`).join(' ');
    return `<h4>Google account</h4><p class="ss-note">${g.connected ? 'Connected as <b>' + escH(g.email || 'your Google account') + '</b>.' : 'Not connected.'} Scripts you run, and triggers and web apps you own, use <b>your</b> Google account for the services ticked here. Nobody else's scripts can use it.</p>
      <div class="ss-row" style="flex-wrap:wrap;gap:8px">${boxes}</div>
      <div class="ss-row"><button class="ss-btn pri" data-act="google-connect">${g.connected ? 'Add ticked services' : 'Connect Google'}</button>${g.connected ? '<button class="ss-btn ghost" data-act="google-disconnect">Disconnect Google</button>' : ''}</div>`;
  }
  showPreview(ex) { this.state.consoleTab = 'changes'; this.paintPreview(ex); }
  /** Outline the previewed cells on the grid (dashed, before -> after). */
  paintPreview(ex) {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.ms-cell.ss-pv').forEach((td) => td.classList.remove('ss-pv'));
    for (const c of ex.changes) { if (c.sid !== this.grid.sid()) continue; const td = this.grid.cellAt ? this.grid.cellAt(c.r, c.c) : null; if (td) { td.classList.add('ss-pv'); td.title = (c.before || '(empty)') + ' → ' + (c.after || '(empty)'); } }
  }
  undoExec(ex) {
    if (!ex) return;
    const r = this.rt.undoExecution(ex);
    if (!r.ok) this.toast('Can\'t undo: ' + r.reason, 4000, 'bad'); else { this.grid.render(); this.toast('Run undone'); }
    this.renderStudio();
  }

  /** Persist the editor: recompile, snapshot history when the code changed. */
  /** Compile .ts files whose text changed, on the server (positions kept). */
  compileTypeScript() {
    if (!this.onServer()) return;
    for (const f of this.files()) {
      if (!isTs(f) || runnableSource(f) != null) continue;
      try { const r = this.apiSync('POST', '/api/scripts/ts', { workbookId: this.wb.id, source: f.source || '' }); if (r.ok) { f.compiled = r.body.js; f.compiledHash = tsHash(f.source); delete f.compileError; delete f.compileLine; } else { f.compiled = null; f.compiledHash = null; f.compileError = (r.body && r.body.error) || 'Could not compile'; f.compileLine = r.body && r.body.line; } } catch {}
    }
  }
  saveCurrent(quiet) {
    clearTimeout(this._autosave);
    if (!this._dirty) return;
    this._dirty = false;
    this.compileTypeScript();
    const compiled = this.rt.compile();
    if (!this.rt.remote) this.attachEngine();      // (the worker's report recalculates custom functions: rt.onProject)
    this.snapshot(null);
    this.touch();
    const sv = this.studio && this.studio.querySelector('.ss-saved'); if (sv) sv.textContent = 'Saved';
    after(compiled, (err) => {
      if (!quiet) this.toast(err ? 'Saved — the code has an error (see Problems)' : 'Saved');
      if (!quiet && this.studio) this.renderStudio();
    });
  }
  /** A version in History: unchanged files share their stored text. */
  snapshot(label) {
    const h = ensureScripts(this.wb).history;
    const files = {};
    for (const f of this.files()) { const hh = hashText(f.source || ''); h.blobs[hh] = f.source || ''; files[f.name] = hh; }
    const last = h.versions[h.versions.length - 1];
    if (!label && last && JSON.stringify(last.files) === JSON.stringify(files)) return last;
    const v = { id: 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), t: Date.now(), by: this.user(), label: label || null, files };
    h.versions.push(v);
    return v;
  }
  restoreVersion(id) {
    const h = ensureScripts(this.wb).history; const v = h.versions.find((x) => x.id === id); if (!v) return;
    this.snapshot(null);
    const s = ensureScripts(this.wb);
    s.files = Object.entries(v.files).map(([name, hh]) => ({ name, source: h.blobs[hh] || '' }));
    this._dirty = true; this.saveCurrent(true); this.snapshot('Restored ' + new Date(v.t).toLocaleString());
    this.state.file = 0; this.state.panel = 'files'; this.renderStudio(); this.toast('Version restored');
  }
  async newFile() {
    const f = await form({ title: 'New file', fields: [{ name: 'name', label: 'Name', value: 'Untitled' }, { name: 'kind', label: 'Type', type: 'select', value: 'gs', options: [['gs', 'Script (.gs)'], ['ts', 'TypeScript (.ts)'], ['html', 'HTML page (.html)']] }], buttons: [['ok', 'Create', 'primary']] });
    if (!f || !f.name.trim()) return;
    const base = f.name.trim().replace(/\.(gs|js|ts|html)$/i, ''); const name = base + '.' + f.kind;
    if (this.files().some((x) => x.name === name)) { this.toast('A file with that name exists'); return; }
    this.files().push({ name, source: name.endsWith('.html') ? '<!DOCTYPE html>\n<html>\n  <head>\n    <base target="_top">\n  </head>\n  <body>\n  </body>\n</html>\n' : '' });
    this.state.file = this.files().length - 1; this._dirty = true; this.saveCurrent(true); this.renderStudio();
  }
  async fileMenu() {
    const files = this.files(); const i = this.state.file; const f = files[i]; if (!f) return;
    const r = await form({ title: f.name, note: 'Deleted files stay in History.', fields: [{ name: 'name', label: 'Name', value: f.name }],
      buttons: [['delete', 'Delete', 'danger'], ['duplicate', 'Duplicate'], ...(i > 0 ? [['left', '← Move left']] : []), ...(i < files.length - 1 ? [['right', 'Move right →']] : []), ['rename', 'Rename', 'primary']] });
    if (!r) return;
    const c = r.button;
    if (c === 'rename') { const n = r.name.trim(); if (n && n !== f.name) { if (files.some((x) => x.name === n)) { this.toast('A file with that name exists'); return; } f.name = n; } }
    else if (c === 'duplicate') { files.splice(i + 1, 0, { name: f.name.replace(/(\.\w+)?$/, ' copy$1'), source: f.source }); }
    else if (c === 'left' && i > 0) { [files[i - 1], files[i]] = [files[i], files[i - 1]]; this.state.file = i - 1; }
    else if (c === 'right' && i < files.length - 1) { [files[i + 1], files[i]] = [files[i], files[i + 1]]; this.state.file = i + 1; }
    else if (c === 'delete') { this.snapshot('Before deleting ' + f.name); files.splice(i, 1); this.state.file = Math.max(0, i - 1); }
    this._dirty = true; this.saveCurrent(true); this.renderStudio();
  }
  setSetting(key, value) {
    const s = ensureScripts(this.wb);
    if (key === 'timeZone') { if (!isValidTimeZone(value)) { this.toast('Unknown time zone: ' + value, 4000, 'bad'); return; } s.timeZone = value; }
    else if (key === 'urlAllowlist') {
      const list = String(value).split(/\s+/).filter(Boolean);
      const bad = list.find((p) => !/^https:\/\/(\*\.)?[^/*]+\/.*/.test(p));
      if (bad) { this.toast('Not a valid prefix: ' + bad + ' (needs https://, a full domain and a path)', 6000, 'bad'); return; }
      s.urlAllowlist = list;
    } else if (key === 'paused') s.paused = !!value;
    else { const n = Math.max(1, Number(value)) * 1000; s.limits = { ...(s.limits || {}), [key]: n }; }
    this.touch();
  }
  async addTriggerForm() {
    const fns = this.rt.list(); if (!fns.length) { this.toast('Write a function first'); return; }
    const hours = Array.from({ length: 24 }, (_, h) => [String(h), String(h).padStart(2, '0') + ':00 – ' + String((h + 1) % 24).padStart(2, '0') + ':00']);
    const f = await form({ title: 'Add trigger', note: 'Time-driven triggers run while this workbook is open in a browser.', fields: [
      { name: 'fn', label: 'Function to run', type: 'select', value: fns[0], options: fns.map((x) => [x, x]) },
      { name: 'when', label: 'Event', type: 'select', value: 'days', options: [['open', 'On open'], ['edit', 'On edit'], ['change', 'On change'], ['minutes', 'Minutes timer'], ['hours', 'Hour timer'], ['days', 'Day timer'], ['weeks', 'Week timer']] },
      { name: 'minutes', label: 'Every', type: 'select', value: '5', showIf: 'when=minutes', options: [1, 5, 10, 15, 30].map((n) => [String(n), n === 1 ? 'Every minute' : 'Every ' + n + ' minutes']) },
      { name: 'hours', label: 'Every', type: 'select', value: '1', showIf: 'when=hours', options: [1, 2, 4, 6, 8, 12].map((n) => [String(n), n === 1 ? 'Every hour' : 'Every ' + n + ' hours']) },
      { name: 'weekday', label: 'Day', type: 'select', value: 'MONDAY', showIf: 'when=weeks', options: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'].map((d) => [d, 'Every ' + d[0] + d.slice(1).toLowerCase()]) },
      { name: 'hour', label: 'Time of day', type: 'select', value: '9', showIf: 'when=days|weeks', options: hours },
    ], buttons: [['ok', 'Save', 'primary']] });
    if (!f) return;
    const fn = f.fn; const tz = this.rt.timeZone(); let rec;
    if (f.when === 'open') rec = { event: 'ON_OPEN', source: 'SPREADSHEETS' };
    else if (f.when === 'edit') rec = { event: 'ON_EDIT', source: 'SPREADSHEETS' };
    else if (f.when === 'change') rec = { event: 'ON_CHANGE', source: 'SPREADSHEETS' };
    else if (f.when === 'minutes') rec = { event: 'CLOCK', source: 'CLOCK', clock: { kind: 'minutes', every: +f.minutes, tz } };
    else if (f.when === 'hours') rec = { event: 'CLOCK', source: 'CLOCK', clock: { kind: 'hours', every: +f.hours, tz } };
    else if (f.when === 'days') rec = { event: 'CLOCK', source: 'CLOCK', clock: { kind: 'days', every: 1, hour: +f.hour, tz } };
    else rec = { event: 'CLOCK', source: 'CLOCK', clock: { kind: 'weeks', every: 1, weekday: f.weekday, hour: +f.hour, tz } };
    const s = ensureScripts(this.wb);
    const max = this.rt.limits().triggers || 50;
    if (s.triggers.filter((t) => (t.owner || '') === this.user()).length >= max) { this.toast('This script has too many triggers', 4000, 'bad'); return; }
    s.triggers.push({ id: String(Date.now()), fn, owner: this.user(), created: Date.now(), enabled: true, runsOn: rec.event === 'CLOCK' && this.onServer() ? 'server' : 'browser', ...rec });
    this.touch(); this.renderStudio();
  }

  /* ---------- import / macros ---------- */
  importDialog() {
    const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; inp.accept = '.gs,.js,.html,.json,.ts,.zip';
    inp.onchange = async () => {
      const files = [];
      for (const f of inp.files) files.push({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
      let project; try { project = await importProject(files); } catch (e) { this.toast('Import failed: ' + e.message, 5000, 'bad'); return; }
      const report = compatibilityReport(project.files, this.implementedNames());
      const gaps = report.items.filter((x) => x.status !== 'Supported');
      const ok = await form({ title: `Import ${project.files.length} file(s)?`, note: `${report.supported} of ${report.total} API calls are supported today.` + (project.manifest && project.manifest.timeZone ? ` Time zone from appsscript.json: ${project.manifest.timeZone}.` : ''),
        fields: [...(project.warnings.length ? [{ type: 'info', label: 'Warnings', value: project.warnings.join('\n') }] : []), ...(gaps.length ? [{ type: 'info', label: 'Not supported yet', value: gaps.slice(0, 40).map((x) => `${x.call}  ${x.file}:${x.line}  ${x.status}`).join('\n') + (gaps.length > 40 ? `\n… and ${gaps.length - 40} more` : '') }] : [])],
        buttons: [['ok', 'Import', 'primary']] });
      if (!ok) return;
      const s = ensureScripts(this.wb);
      this.snapshot('Before import');
      for (const f of project.files) { const i = s.files.findIndex((x) => x.name === f.name); if (i >= 0) s.files[i] = f; else s.files.push(f); }
      if (project.manifest && project.manifest.timeZone && isValidTimeZone(project.manifest.timeZone)) s.timeZone = project.manifest.timeZone;
      if (project.manifest && project.manifest.sheets && Array.isArray(project.manifest.sheets.macros)) s.macros = project.manifest.sheets.macros.map((m) => ({ name: m.menuName, fn: m.functionName, shortcut: m.defaultShortcut || null }));
      if (project.manifest && Array.isArray(project.manifest.urlFetchWhitelist)) s.urlAllowlist = project.manifest.urlFetchWhitelist;
      this._dirty = true; this.saveCurrent(true); this.snapshot('Imported from Apps Script'); this.renderStudio();
      this.toast('Imported ' + project.files.length + ' file(s)');
    };
    inp.click();
  }
  /** Method names Mono implements (not "not in Mono yet" stubs), by probing
   *  live API objects read-only. Used by the importer's report. */
  implementedNames() {
    if (this._implemented) return this._implemented;
    const run = { logs: [], menus: [], trace: [], pending: [], lastRow: new Map(), journal: null, lines: new Map(), readOnly: true };
    const api = buildApi(this.host, run, this.rt);
    const names = new Set();
    const take = (o) => { if (!o) return; for (const k in o) { try { if (typeof o[k] === 'function' && !o[k].notInMono) names.add(k); } catch {} } };
    try {
      const ss = api.SpreadsheetApp.getActive(); const sh = ss.getActiveSheet(); const r = sh.getRange(1, 1);
      [api.SpreadsheetApp, ss, sh, r, r.getTextStyle(), api.SpreadsheetApp.newDataValidation(), api.SpreadsheetApp.newConditionalFormatRule(), api.SpreadsheetApp.newFilterCriteria(), sh.createTextFinder('x'),
        api.Utilities, api.Logger, api.console, api.Session, api.PropertiesService, api.PropertiesService.getScriptProperties(), api.CacheService, api.CacheService.getScriptCache(), api.LockService, api.LockService.getScriptLock(),
        api.ScriptApp, api.ScriptApp.newTrigger('x'), api.ScriptApp.newTrigger('x').timeBased(), api.HtmlService, api.HtmlService.createHtmlOutput(''), api.HtmlService.createTemplate(''), api.ContentService, api.UrlFetchApp, api.Browser, run.ui || api.SpreadsheetApp.getUi && null].forEach(take);
    } catch {}
    this._implemented = names;
    return names;
  }
  async macrosDialog() {
    const s = ensureScripts(this.wb);
    const fns = this.rt.list();
    const taken = new Set(s.macros.map((m) => m.shortcut).filter(Boolean));
    const digits = [['', 'No shortcut'], ...Array.from({ length: 10 }, (_, d) => 'Ctrl+Alt+Shift+' + d).filter((k) => !taken.has(k)).map((k) => [k, k])];
    const f = await form({ title: 'Macros', fields: [
      ...(s.macros.length ? [{ name: 'remove', label: 'Remove a macro', type: 'select', value: '', options: [['', '—'], ...s.macros.map((m, i) => [String(i), `${m.name} → ${m.fn}${m.shortcut ? '  (' + m.shortcut + ')' : ''}`])] }] : []),
      ...(fns.length ? [{ name: 'fn', label: 'Add: function', type: 'select', value: fns[0], options: fns.map((x) => [x, x]) }, { name: 'name', label: 'Add: menu name', value: '' }, { name: 'shortcut', label: 'Add: shortcut', type: 'select', value: '', options: digits }] : []),
    ], buttons: [['record', 'Record new…'], ['ok', 'Save', 'primary']] });
    if (!f) return;
    if (f.button === 'record') { this.startRecording(); return; }
    let changed = false;
    if (f.remove) { s.macros.splice(+f.remove, 1); changed = true; }
    if (f.name && f.name.trim() && f.fn) {
      if (f.shortcut && s.macros.filter((x) => x.shortcut).length >= 10) { this.toast('At most 10 macros can have shortcuts'); return; }
      s.macros.push({ name: f.name.trim(), fn: f.fn, shortcut: f.shortcut || null }); changed = true;
    }
    if (changed) this.touch();
  }
  /** Extensions -> Run function...: pick any runnable function and run it. */
  async pickAndRun() {
    const fns = this.rt.list(); if (!fns.length) { this.openStudio('files'); return; }
    const f = await form({ title: 'Run function', fields: [{ name: 'fn', label: 'Function', type: 'select', value: this._lastPicked || fns[0], options: fns.map((x) => [x, x]) }], buttons: [['ok', 'Run', 'primary']] });
    if (f && fns.includes(f.fn)) { this._lastPicked = f.fn; this.run(f.fn, { type: 'Editor' }); }
  }
  /** Alt+Shift+S Studio, Alt+Shift+R run, Ctrl+Alt+Shift+0..9 macros. Returns true if handled. */
  handleKey(e) {
    if (this.disposed) return false;
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyS' || e.code === 'KeyR')) { e.preventDefault(); if (e.code === 'KeyS') { if (this.studio) this.closeStudio(); else this.openStudio(); } else this.pickAndRun(); return true; }
    if (!(e.ctrlKey && e.altKey && e.shiftKey) || !/^Digit\d$/.test(e.code || '')) return false;
    const sc = 'Ctrl+Alt+Shift+' + e.code.slice(5);
    const m = ensureScripts(this.wb).macros.find((x) => x.shortcut === sc);
    if (!m) return false;
    e.preventDefault(); this.run(m.fn, { type: 'Macro' }); return true;
  }
  /* The recorder writes code for what the user does while it runs. */
  startRecording() {
    this.recording = { steps: [] };
    this.toast('Recording macro: use the sheet, then choose Extensions → Macros → record again to stop.', 6000);
    this.renderRecorderBar();
  }
  record(step) { if (this.recording) { this.recording.steps.push(step); this.renderRecorderBar(); } }
  renderRecorderBar() {
    if (typeof document === 'undefined') return;
    let bar = document.getElementById('msRecBar');
    if (!this.recording) { if (bar) bar.remove(); return; }
    if (!bar) { bar = document.createElement('div'); bar.id = 'msRecBar'; bar.className = 'ms-recbar'; document.body.appendChild(bar); }
    const n = this.recording.steps.length;
    bar.innerHTML = `<span class="ss-chip bad">● REC</span><b>Recording macro</b><span class="ss-muted">${n} step${n === 1 ? '' : 's'}</span><span class="ss-sp"></span><label class="ss-check"><input type="checkbox" id="recRel" ${this.recording.relative ? 'checked' : ''}> Relative references</label><button class="ss-btn" id="recCancel">Cancel</button><button class="ss-btn ok" id="recSave">Stop &amp; save</button>`;
    bar.querySelector('#recRel').onchange = (e) => { this.recording.relative = e.target.checked; };
    bar.querySelector('#recCancel').onclick = () => { this.recording = null; this.renderRecorderBar(); };
    bar.querySelector('#recSave').onclick = () => this.stopRecording();
  }
  async stopRecording() {
    const rec = this.recording; this.recording = null; this.renderRecorderBar();
    if (!rec || !rec.steps.length) { this.toast('Nothing was recorded'); return; }
    const f = await form({ title: 'Save macro', note: rec.steps.length + ' step(s) recorded.', fields: [{ name: 'name', label: 'Name', value: 'Macro' + (ensureScripts(this.wb).macros.length + 1) }], buttons: [['ok', 'Save', 'primary']] });
    const name = (f && f.name || '').trim(); if (!name) { this.toast('Recording discarded'); return; }
    const fn = name.replace(/[^\w]/g, '') || 'recordedMacro';
    const body = rec.steps.map((st) => '  ' + st.code).join('\n');
    const code = `\nfunction ${fn}() {\n  var spreadsheet = SpreadsheetApp.getActive();\n${body}\n};\n`;
    const s = ensureScripts(this.wb);
    let file = s.files.find((f) => f.name === 'macros.gs');
    if (!file) { file = { name: 'macros.gs', source: '/** @OnlyCurrentDoc */\n' }; s.files.push(file); }
    file.source += code;
    const used = new Set(s.macros.map((m) => m.shortcut));
    let sc = null; for (let d = 1; d <= 10; d++) { const k = 'Ctrl+Alt+Shift+' + (d % 10); if (!used.has(k)) { sc = k; break; } }
    s.macros.push({ name, fn, shortcut: sc });
    this._dirty = true; this.saveCurrent(true);
    this.toast('Macro saved' + (sc ? ' — ' + sc : ''));
  }

  /* ---------- custom function help (JSDoc) for the formula autocomplete ---------- */
  customFunctionDocs() {
    const out = [];
    for (const f of this.files().filter(isScriptFile)) {
      for (const d of parseJsDoc(f.source || '')) if (d.customfunction) out.push({ ...d, file: f.name });
    }
    return out;
  }
}

/* ---------- helpers ---------- */
/** Event objects are described here and built where the script runs (runtime.js eventArgs). */
const clockDesc = (now, t) => ({ kind: 'clock', now, tz: (t.clock && t.clock.tz) || defaultTimeZone(), triggerUid: t.id });
export function describeTrigger(t) {
  if (t.event === 'ON_OPEN') return 'On open';
  if (t.event === 'ON_EDIT') return 'On edit';
  if (t.event === 'ON_CHANGE') return 'On change';
  if (t.event === 'ON_FORM_SUBMIT') return 'On form submit';
  const c = t.clock || {};
  if (c.kind === 'minutes') return 'Every ' + c.every + ' minute' + (c.every === 1 ? '' : 's');
  if (c.kind === 'hours') return 'Every ' + c.every + ' hour' + (c.every === 1 ? '' : 's');
  if (c.kind === 'days') return 'Every ' + (c.every === 1 ? 'day' : c.every + ' days') + (c.hour != null ? ' at ' + String(c.hour).padStart(2, '0') + ':' + String(c.minute || 0).padStart(2, '0') : '') + ' · ' + (c.tz || '');
  if (c.kind === 'weeks') return 'Every ' + (c.every === 1 ? 'week' : c.every + ' weeks') + (c.weekday ? ' on ' + c.weekday.toLowerCase() : '') + (c.hour != null ? ' at ' + String(c.hour).padStart(2, '0') + ':00' : '');
  if (c.kind === 'month') return 'Monthly on day ' + c.monthday + (c.hour != null ? ' at ' + String(c.hour).padStart(2, '0') + ':00' : '');
  if (c.kind === 'after' || c.kind === 'at') return 'Once at ' + new Date(c.at).toLocaleString();
  if (c.kind === 'atDate') return 'Once on ' + c.date.join('-');
  return 'Clock';
}
function download(name, data, type) {
  const blob = new Blob([data], { type }); const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// Hints for the editor's autocomplete: the methods of each global.
import { API_INDEX } from './apiIndex.generated.js';
const API_HINTS = {};
for (const [key, methods] of Object.entries(API_INDEX)) { const cls = key.split('@')[0]; API_HINTS[cls] = methods; }
API_HINTS.console = { log: 1, info: 1, warn: 1, error: 1, time: 1, timeEnd: 1 };

const STARTER = `/**
 * Mono Scripts run on this workbook with the same API as Google Apps Script.
 * Run, or Preview to see every cell a function would change first.
 */
function myFunction() {
  const sheet = SpreadsheetApp.getActiveSheet();
  Logger.log('This sheet has %s rows of data', sheet.getLastRow());
}
`;
void tokenize; void nextRun;
export default MonoScripts;
