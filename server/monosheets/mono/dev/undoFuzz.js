// ============================================================
//  Undo fuzz - run in the browser, against the real grid.
//  ------------------------------------------------------------
//  Open the app with ?verifyUndo=1 (which exposes window.__monoGrid), on a
//  workbook you do not mind scribbling in, run   await import("/mono/dev/undoFuzz.js")   in the console
//  then   await undoFuzz()
//
//  For every command the grid knows, and every button of every dialog those
//  commands open, it takes a canonical snapshot, performs the action, presses
//  undo until the history is back where it started, and demands the workbook
//  is identical to the snapshot; then redoes and demands the "after" state.
//  Anything listed under `bad` is an action a user cannot take back.
// ============================================================
window.undoFuzz = async function undoFuzz(opts = {}) {
  const g = window.__monoGrid; if (!g) throw new Error('open the app with ?verifyUndo=1');
  const { canonicalJson } = await import('/mono/model/workbook.js');
  // Timing that does not depend on the tab being visible. A hidden tab
  // throttles setTimeout to a second and never runs requestAnimationFrame, so
  // short timers and animation frames are run as plain tasks while the fuzz is
  // on (the app's own code is what schedules them; only *when* changes).
  const realTimeout = window.setTimeout, realRaf = window.requestAnimationFrame, realCancelRaf = window.cancelAnimationFrame;
  const task = (fn) => { const ch = new MessageChannel(); ch.port1.onmessage = () => { ch.port1.close(); fn(); }; ch.port2.postMessage(0); };
  let seq = 1e9; const dead = new Set();
  window.setTimeout = (fn, ms, ...a) => { if (typeof fn !== 'function' || (ms || 0) > 400) return realTimeout(fn, ms, ...a); const id = ++seq; task(() => { if (!dead.delete(id)) fn(...a); }); return id; };
  const realClear = window.clearTimeout; window.clearTimeout = (id) => { if (id > 1e9) dead.add(id); else realClear(id); };
  window.requestAnimationFrame = (fn) => { const id = ++seq; task(() => { if (!dead.delete(id)) fn(performance.now()); }); return id; };
  window.cancelAnimationFrame = (id) => { if (id > 1e9) dead.add(id); else realCancelRaf(id); };
  const restoreTimers = () => { window.setTimeout = realTimeout; window.clearTimeout = realClear; window.requestAnimationFrame = realRaf; window.cancelAnimationFrame = realCancelRaf; };
  // a "sleep" is a few turns of the task queue: enough for chained timers, frames and promises
  const sleep = async (ms) => { for (let i = 0; i < Math.max(3, Math.ceil(ms / 15)); i++) await new Promise((r) => task(r)); };
  const canon = () => canonicalJson(g.wb);
  // view-only settings, comment threads: deliberately not part of undo
  const IGNORE = new Set(['zoom']);
  const stripMeta = (m) => { if (m && typeof m === 'object') for (const k of IGNORE) delete m[k]; };
  const strip = (json) => { const o = JSON.parse(json); for (const s of o.sheets || []) { stripMeta(s); stripMeta(s.meta); for (const [k, c] of Object.entries(s.cells || {})) { delete c.cm; if (!Object.keys(c).length) delete s.cells[k]; } } return JSON.stringify(o); };
  const diffKeys = (a, b) => { try { const A = JSON.parse(a), B = JSON.parse(b); const out = []; for (const k of Object.keys(A)) if (k !== 'sheets' && JSON.stringify(A[k]) !== JSON.stringify(B[k])) out.push('wb.' + k); (A.sheets || []).forEach((s, i) => { const t = (B.sheets || [])[i]; if (!t) { out.push('sheet#' + i + ' missing'); return; } for (const k of new Set([...Object.keys(s), ...Object.keys(t)])) if (JSON.stringify(s[k]) !== JSON.stringify(t[k])) out.push(k); }); if ((B.sheets || []).length !== (A.sheets || []).length) out.push('sheetCount'); return [...new Set(out)].join(','); } catch { return '?'; } };
  const cellDiff = (a, b) => { try { const A = JSON.parse(a).sheets, B = JSON.parse(b).sheets; const out = []; A.forEach((sh, i) => { const x = sh.cells || {}, y = (B[i] || {}).cells || {}; for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (JSON.stringify(x[k]) !== JSON.stringify(y[k]) && out.length < 4) out.push(k + ': ' + JSON.stringify(x[k]) + ' -> ' + JSON.stringify(y[k])); }); return out.join(' ; ').slice(0, 400); } catch { return ''; } };
  const real = { prompt: window.prompt, confirm: window.confirm, alert: window.alert };
  // a different answer from the default, so a prompt-driven action really changes something
  window.prompt = (q, d) => (opts.answer || (d == null || d === '' ? 'A, B' : /^-?\d+(\.\d+)?$/.test(String(d)) ? String(Number(d) + 7) : d + ' x')); window.confirm = () => true; window.alert = () => {};
  const res = { tried: 0, changed: 0, bad: [], threw: [], multi: [], nochange: [] };
  const keepHook = g.onUseInDashboard; g.onUseInDashboard = () => {};   // leaving for the Dashboard would replace the grid mid-run
  const select = (r1, c1, r2, c2) => { g.anchor = { r: r1, c: c1 }; g.active = { r: r2 == null ? r1 : r2, c: c2 == null ? c1 : c2 }; g.selKind = 'cell'; g.editing = false; };
  const popups = (kids) => [...document.body.children].filter((el) => !kids.has(el));
  const unwind = async (depth) => { let n = 0; g._closeTx(); while (g.undoStack.length > depth && n < 12) { g.undo(); n++; await sleep(5); } return n; };

  /** The oracle. `act` may be async; popups it leaves behind are removed. */
  async function check(label, act) {
    if (g.destroyed) throw new Error('the grid was replaced during the run (after: ' + (res.lastLabel || 'start') + ')');
    res.lastLabel = label; (res.trail || (res.trail = [])).push(label);
    const kids = new Set(document.body.children);
    g._closeTx();
    // history is capped: near the cap a new step pushes an old one out and the
    // length stops growing, so the oldest steps are dropped to keep counting honest
    if (g.undoStack.length > 60) g.undoStack.splice(0, g.undoStack.length - 20);
    const depth = g.undoStack.length;
    const before = strip(canon());
    try { await act(kids); } catch (e) { res.threw.push(label + ': ' + String(e && e.message).slice(0, 90)); }
    await sleep(opts.wait || 70);
    for (const el of popups(kids)) el.remove();
    if (g.editing) { try { g.cancelEdit ? g.cancelEdit() : (g.editing = false); } catch { g.editing = false; } }
    res.tried++;
    const after = strip(canon());
    if (after === before) { res.nochange.push(label); return false; }
    res.changed++;
    const steps = await unwind(depth);
    const back = strip(canon());
    if (back !== before) { res.bad.push(label + ': UNDO FAILED [' + diffKeys(before, back) + '] undo steps=' + steps + ' ' + cellDiff(before, back) + ' || prior: ' + res.trail.slice(-4).join(' > ')); return true; }
    if (steps > 1) res.multi.push(label + ' (' + steps + ' steps)');
    for (let i = 0; i < steps; i++) { g.redo(); await sleep(5); }
    if (strip(canon()) !== after) res.bad.push(label + ': REDO FAILED [' + diffKeys(after, strip(canon())) + '] ' + cellDiff(after, strip(canon())) + ' || prior: ' + res.trail.slice(-4).join(' > '));
    await unwind(depth);
    if (strip(canon()) !== before) res.bad.push(label + ': SECOND UNDO FAILED [' + diffKeys(before, strip(canon())) + ']');
    return true;
  }

  const dialogs = [];
  const src = await (await fetch('/mono/grid.js')).text();
  const body = src.slice(src.indexOf('  command(cmd) {'), src.indexOf('/* ---------- Phase 3B: merge'));
  const cmds = [...new Set([...body.matchAll(/case '([^']+)'/g)].map((m) => m[1]))].concat(['cut', 'paste', 'clear', 'insRowAbove', 'insRowBelow', 'insColLeft', 'insColRight', 'delRow', 'delCol']);
  const SKIP = /download|csv|print|pdf|importFile|importApps|openScripts|runScript|recordMacro|manageMacros|copilot|openSettings|^undo$|^redo$|saveNow|shortcutsHelp|viewsPanel|^copy$|toggleChrome|fullscreen|useInDashboard/i;
  const clickables = (els) => els.flatMap((el) => [...el.querySelectorAll('button, [role=button], [data-color], [data-c], [data-v], [data-cmd], [data-act], [data-preset], [data-pos], [data-sty], .swatch, .ms-menu-item')]).filter((b) => !/^(cancel|close|x|×|done|help)$/i.test((b.textContent || b.title || '').trim()) && b.offsetParent !== null);
  const fill = (els) => { for (const el of els) for (const inp of el.querySelectorAll('input, textarea, select')) { try { if (inp.tagName === 'SELECT') { if (inp.options.length > 1 && !inp.value) inp.selectedIndex = 1; } else if (['checkbox', 'radio', 'color', 'file', 'range'].includes(inp.type)) { /* leave */ } else if (!inp.value) { inp.value = inp.type === 'number' ? '2' : 'Zed'; inp.dispatchEvent(new Event('input', { bubbles: true })); } } catch { /* next */ } } };
  if (!opts.only || opts.only.includes('A')) {
  /* ---- A. every command ---- */
  select(1, 1); g.command('copy'); await sleep(50);
  if (opts.shuffle) for (let i = cmds.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [cmds[i], cmds[j]] = [cmds[j], cmds[i]]; }
  for (const cmd of cmds) {
    if (SKIP.test(cmd)) continue;
    select(1, 1, 3, 2);
    await check(cmd, async (kids) => { g.command(cmd); await sleep(30); if (popups(kids).length) dialogs.push(cmd); });
  }

  }
  if (!opts.only || opts.only.includes('B')) {
  /* ---- B. every button of every dialog ---- */
  // (comments are posted to the server and are deliberately not part of undo)
  for (const cmd of [...new Set(dialogs)].filter((c) => c !== 'insertComment')) {
    let n = 1;
    for (let i = 0; i < n && i < (opts.maxButtons || 30); i++) {
      select(1, 1, 3, 2);
      let label = cmd + ' > #' + i;
      await check(label, async (kids) => {
        g.command(cmd); await sleep(40);
        const added = popups(kids); const cs = clickables(added); n = cs.length; if (!n) return;
        fill(added);
        const b = cs[i]; res.tried; label = cmd + ' > "' + ((b.textContent || b.title || b.getAttribute('data-preset') || b.getAttribute('data-color') || b.className || '').trim().slice(0, 24)) + '"';
        b.click(); await sleep(120);          // long enough for an animation frame
      });
      if (res.bad.length && res.bad[res.bad.length - 1].startsWith(cmd + ' > #' + i)) res.bad[res.bad.length - 1] = res.bad[res.bad.length - 1].replace(cmd + ' > #' + i, label);
    }
  }

  }
  if (!opts.only || opts.only.includes('C')) {
  /* ---- C. commands that need something to act on ---- */
  const setups = {
    unmerge: () => g.command('mergeAll') , unfreeze: () => g.command('freezeRow1'), freezeNoRows: () => g.command('freezeRow1'), freezeNoCols: () => g.command('freezeCol1'),
    removeFilter: () => g.command('createFilter'), ungroupRows: () => g.command('groupRows'), ungroupCols: () => g.command('groupCols'), toggleGroup: () => g.command('groupRows'),
    collapseAllGroups: () => g.command('groupRows'), expandAllGroups: () => { g.command('groupRows'); g.command('collapseAllGroups'); },
    showAllRows: () => g.command('hideRow'), showAllCols: () => g.command('hideCol'), unprotectRange: () => g.command('protectRange'),
    clearFormat: () => g.command('bold'), clearNotes: () => g.sheet().setNote && g.sheet().setNote(1, 1, 'a note'), removeAlternatingColors: () => g.command('alternatingColors'),
    trimWhitespace: () => g.engine.setRaw(g.sid(), 1, 1, '  padded  '), trimWhitespaceSel: () => g.engine.setRaw(g.sid(), 1, 1, '  padded  '),
    removeDuplicates: () => { g.engine.setRaw(g.sid(), 2, 1, g.engine.getRaw(g.sid(), 1, 1)); g.engine.setRaw(g.sid(), 2, 2, g.engine.getRaw(g.sid(), 1, 2)); },
    splitTextToCols: () => g.engine.setRaw(g.sid(), 1, 1, 'a,b,c'), pasteFormatOnly: () => { select(0, 0); g.command('bold'); g.command('copy'); },
    borderNone: () => g.command('borderAll'), nfAuto: () => g.command('nfPercent'),
  };
  for (const [cmd, setup] of Object.entries(setups)) {
    if (!cmds.includes(cmd)) continue;
    select(1, 1, 3, 2); g.pushUndo(); try { setup(); } catch { /* the check below says nochange */ } g.save(); g._closeTx(); await sleep(60); select(1, 1, 3, 2);
    await check('[after setup] ' + cmd, async () => { g.command(cmd); });
  }

  }
  if (!opts.only || opts.only.includes('D')) {
  /* ---- D. what is done with the mouse and keyboard, not through a menu ---- */
  const sid = () => g.sid(), sh = () => g.sheet();
  const typed = (r, c, text) => { select(r, c); g.beginEdit(''); g.fx.value = text; if (g.editor) g.editor.value = text; g.commitEdit(); };
  const direct = {
    'type a value': () => typed(6, 1, 'typed'),
    'type a formula': () => typed(6, 2, '=SUM(B2:B4)'),
    'overwrite a cell': () => typed(1, 1, 'over ' + Date.now()),
    'clear with Delete': () => { select(1, 0, 3, 2); g.clearSelection(); },
    'paste (internal clipboard)': () => { select(1, 0, 2, 1); g.command('copy'); select(8, 4); g.paste(); },
    'cut then paste': () => { select(1, 0, 1, 1); g.command('cut'); select(9, 4); g.paste(); },
    'drag-fill down': () => { g._fillSrc = { r1: 1, c1: 1, r2: 2, c2: 1 }; g._fillTarget = { r1: 1, c1: 1, r2: 7, c2: 1 }; g.commitFill(); },
    'drag-fill right': () => { g._fillSrc = { r1: 1, c1: 1, r2: 1, c2: 1 }; g._fillTarget = { r1: 1, c1: 1, r2: 1, c2: 5 }; g.commitFill(); },
    'column resize by drag': () => { g._colResize = { c: 1, startW: sh().getColWidth(1), liveW: sh().getColWidth(1) + 37 }; g.endColResize(); },
    'row resize by drag': () => { g._rowResize = { r: 2, startH: 24, liveH: 61 }; g.endRowResize(); },
    'double-click autofit column': () => { sh().setColWidth; g.pushUndo(); sh().setColWidth(2, 300); g._closeTx(); g.autoFitCol(2); },
    'autofit row': () => { g.pushUndo(); sh().setRowHeight(2, 80); g._closeTx(); g.autoFitRow(2); },
    'drag a column to a new place': () => { g._headerMove = { kind: 'col', from: 1, count: 1 }; g._headerMoveTo = () => 3; g.commitHeaderMove(); delete g._headerMoveTo; },
    'drag a row to a new place': () => { g._headerMove = { kind: 'row', from: 1, count: 1 }; g._headerMoveTo = () => 4; g.commitHeaderMove(); delete g._headerMoveTo; },
    'apply style (toolbar)': () => { select(1, 0, 2, 2); g.applyStyle({ bg: '#ffeeaa', i: true }); },
    'font family': () => { select(1, 0, 2, 2); g.setFontFamily('Georgia'); },
    'font size': () => { select(1, 0, 2, 2); g.setFontSize(17); },
    'border studio config': () => { select(1, 0, 3, 2); g.applyBorderConfig({ edges: { top: 1, right: 1, bottom: 1, left: 1, innerV: 1, innerH: 0 }, thickness: 2, style: 'dashed', color: '#C24A4A', radius: 4, glow: true }); },
    'sort a range': () => g.sortRangeBy({ r1: 1, c1: 0, r2: 3, c2: 3 }, 1, 'desc'),
    'sort from the column header': () => g.sortColumnHeader(1, 'asc'),
    'fill selection with the active cell (Ctrl+Enter)': () => { select(1, 1, 4, 2); g.fillSelectionWithActive(); },
    'copy from above (Ctrl+D style)': () => { select(2, 1, 3, 2); g.copyFromAbove(false); },
    'freeze here': () => { select(2, 1); g.freezeHere(); },
    'add a sheet': () => g.addSheet(),
    'duplicate a sheet': () => g.duplicateSheet(sid()),
    'rename a sheet': () => g.renameSheetPrompt(sid()),
    'delete a sheet with data': () => g.deleteSheetPrompt(g.wb.sheets[0].id),
    'tick a checkbox': async () => { select(7, 5); g.command('insertCheckbox'); g._closeTx(); await sleep(30); const chk = g.tableEl.querySelector('input.ms-chk'); if (chk) { chk.checked = !chk.checked; chk.dispatchEvent(new Event('change', { bubbles: true })); } },
    'pick from a dropdown': async (kids) => { select(8, 5); g.pushUndo(); sh().validations = [...(sh().validations || []), { range: { r1: 8, c1: 5, r2: 8, c2: 5 }, kind: 'list', values: ['Yes', 'No'], reject: true }]; g.save(); g.render(); g._closeTx(); await sleep(30); const td = g.tableEl.querySelector('td.ms-cell[data-r="8"][data-c="5"]'); if (td) { g.openListDropdown(8, 5, td); await sleep(20); const o = document.querySelector('#msDv .ms-dvopt'); if (o) o.click(); } },
    'paint format': () => { select(0, 0); g.command('bold'); g._closeTx(); g.command('paintFormat'); select(2, 1, 3, 2); g.applyPaintFormat(); },
    'find and replace all (the find bar)': async () => { select(0, 0); g.command('find'); await sleep(40); const $ = (id) => document.getElementById(id); if (!$('fbQ')) throw new Error('find bar did not open'); $('fbMore') && !$('fbRepAll')?.offsetParent && $('fbMore').click(); await sleep(20); $('fbQ').value = 'a'; $('fbQ').dispatchEvent(new Event('input', { bubbles: true })); $('fbRepl').value = '@'; $('fbRepl').dispatchEvent(new Event('input', { bubbles: true })); await sleep(40); $('fbRepAll').click(); await sleep(40); $('fbClose') && $('fbClose').click(); },
    'find and replace one': async () => { select(0, 0); g.command('find'); await sleep(40); const $ = (id) => document.getElementById(id); $('fbMore') && !$('fbRep')?.offsetParent && $('fbMore').click(); await sleep(20); $('fbQ').value = 'e'; $('fbQ').dispatchEvent(new Event('input', { bubbles: true })); $('fbRepl').value = '3'; $('fbRepl').dispatchEvent(new Event('input', { bubbles: true })); await sleep(40); $('fbRep').click(); await sleep(40); $('fbClose') && $('fbClose').click(); },
    'insert rows from the header menu': () => { g.selKind = 'rows'; g.anchor = { r: 2, c: 0 }; g.active = { r: 3, c: sh().cols - 1 }; g.insertRowAbove(); },
    'delete whole columns': () => { g.selKind = 'cols'; g.anchor = { r: 0, c: 1 }; g.active = { r: sh().rows - 1, c: 2 }; g.deleteSelCols(); },
    'delete whole rows': () => { g.selKind = 'rows'; g.anchor = { r: 1, c: 0 }; g.active = { r: 2, c: sh().cols - 1 }; g.deleteSelRows(); },
  };
  if (g.wb.sheets.length < 2) { g.addSheet(); g._closeTx(); g.onTab(g.wb.sheets[0].id); await sleep(30); }
  for (const [label, act] of Object.entries(direct)) { if (g.sid() !== g.wb.sheets[0].id) g.onTab(g.wb.sheets[0].id); select(1, 1, 3, 2); await check(label, act); }

  /* ---- E. popups opened from a cell or header: every button in them ---- */
  const popupsOf = {
    'filter menu': () => { if (!sh().filter) { select(0, 0, 4, 3); g.command('createFilter'); g._closeTx(); } const th = g.tableEl.querySelector('.ms-filt-btn, [data-filter]') || g.tableEl; g.openFilterMenu(1, th); },
  };
  for (const [name, open] of Object.entries(popupsOf)) {
    let n = 1;
    for (let i = 0; i < n && i < 20; i++) {
      let label = name + ' > #' + i;
      await check(label, async (kids) => { open(); await sleep(40); const added = popups(kids); const cs = clickables(added); n = cs.length; if (!n) return; const boxes = added.flatMap((el) => [...el.querySelectorAll('input[type=checkbox]')]); if (boxes[1]) boxes[1].checked = !boxes[1].checked; const b = cs[i]; label = name + ' > "' + (b.textContent || b.title || '').trim().slice(0, 24) + '"'; b.click(); await sleep(60); });
    }
  }

  /* ---- F. the cases undo itself must survive ---- */
  await check('a write that happens after its transaction closed (timer)', async () => { g.pushUndo(); await sleep(40); g.engine.setRaw(sid(), 10, 1, 'late write'); g.save(); });
  await check('a write with no pushUndo at all', async () => { g.engine.setRaw(sid(), 11, 1, 'no transaction'); g.save(); });
  await check('a row delete with no pushUndo at all', async () => { g.engine.deleteRows(sid(), 1, 1); g.save(); g.render(); });
  await check('a view added the way the view tabs do it (settings changed, then saved, no pushUndo)', async () => { const x = sh(); x.views = [...(x.views || []), { id: 'fuzz' + Date.now(), kind: 'kanban', name: 'Board', config: { groupBy: 1 } }]; g.save(); g.render(); });
  { g.pushUndo(); sh().views = [{ id: 'v' + Date.now(), kind: 'gallery', name: 'G', config: {} }]; g.save(); g.render(); g._closeTx(); await sleep(30); }
  await check('a view setting changed the way Kanban/Gallery do it (mutate in place, saveSpec)', async () => { sh().views[0].config.cardSize = 'large' + Date.now(); g.save(); g.render(); });
  await check('frozen panes set with no pushUndo', async () => { sh().frozen = { rows: 3, cols: 2 }; g.save(); g.render(); });
  { g._closeTx(); const d = g.undoStack.length; g.setZoom(125); await sleep(30); g._closeTx(); g.setZoom(100); await sleep(30); g._closeTx(); if (g.undoStack.length !== d) res.bad.push('zoom left ' + (g.undoStack.length - d) + ' undo step(s): it is a view setting and must leave none'); }
  { // undo, then redo, must not be mistaken for a new change (which would empty the redo history)
    select(2, 1); g.freezeHere(); await sleep(30); g._closeTx(); g.undo(); await sleep(30); const canRedo = g.redoStack.length; g.save(); await sleep(30); if (!canRedo || g.redoStack.length !== canRedo) res.bad.push('a save after undo emptied the redo history (' + canRedo + ' -> ' + g.redoStack.length + ')'); g.redo(); await sleep(30); g.undo(); await sleep(30); }
  }
  Object.assign(window, real); restoreTimers(); g.onUseInDashboard = keepHook;
  return { tried: res.tried, changed: res.changed, bad: res.bad, threw: res.threw, multiStep: res.multi, nochange: res.nochange.join(' ') };
};
