/**
 * Process-wide singletons: the workbook, the logic runtime, and the one path
 * through which the logic is called and its changes are committed.
 */
import crypto from 'node:crypto';
import { pool } from './db.js';
import { Workbook } from './store/workbook.js';
import { installComputed, refreshAll } from './store/computed.js';
import { Runtime } from './gas/runtime.js';
import { Bridge } from './mono/bridge.js';
import { AppRuntime } from './gas/appRuntime.js';
import { config } from './config.js';
import { listTriggers } from './gas/services.js';
import { Masters } from './masters.js';
import { installDefectSplit } from './store/defects.js';

export const wb = new Workbook(pool);
export const rt = new Runtime(wb);
/** The dropdown lists, as changed from the admin panel: laid over the logic's own on every reset. */
export const masters = new Masters(wb, rt);
rt.afterFresh = () => masters.apply();
/* Q.C. Final's "Defect 1" … "Defect 6" are filled from "Defects" on every commit, however the row arrived. */
installDefectSplit(wb, () => String((((rt.global('FORM_DEFS') || {}) as any).qc || {}).tab || 'Q.C. Final Form'));
export const bridge = new Bridge(wb, () => String((rt.global('FORMS_CFG') || {}).LOG_TAB || ''));

/** Further apps, each with its own workbook and settings. */
export const marketing = new AppRuntime(wb, { id: 'marketing', title: 'Domestic Marketing', dir: config.marketingDir });
/** Container Tracker: export bookings from booking to gate-in. */
export const tracker = new AppRuntime(wb, { id: 'tracker', title: 'Container Tracker', dir: config.trackerDir });
export const apps: AppRuntime[] = [marketing, tracker];

export async function boot(): Promise<void> {
  await wb.load();
  installComputed(wb);
  refreshAll(wb);
  rt.load();
  ensureBundleColumns();
  for (const a of apps) { a.load(); bridge.titles[a.id] = a.opts.title; }
  await settleApps();
  await firstRun();
  await ensureJobs();
  bridge.settle();
}

/**
 * After an app's data arrived from outside (the server starting on it, an
 * import, a restore): let the app put right what only shows once the data
 * and its own counters are side by side. Today that is the Container Tracker
 * giving containers that share an id an id each.
 */
export async function settleApps(): Promise<void> {
  for (const a of apps) {
    if (!a.installed || !a.has('fixDuplicateIds_') || !wb.tabsOf(a.id).length) continue;
    try {
      const done: any = await runApp(a, 'fixDuplicateIds_', []);
      const n = (done && done.containers && done.containers.length) || 0, m = (done && done.bookings && done.bookings.length) || 0;
      if (n || m) console.log(a.opts.title + ': ' + n + ' container(s) and ' + m + ' booking(s) that shared an id were given their own: ' +
        (done.containers || []).map((x: any) => x.from + ' -> ' + x.to + ' (booking ' + x.bookingNo + ')').join(', '));
    } catch (e: any) {
      console.warn(a.opts.title + ': could not check for shared ids: ' + ((e && e.message) || e));
    }
  }
}

/**
 * Every bundle on the Bundles tab needs a column of its own on the Trolley
 * Form tab, or a Trolley entry for it has nowhere to record its slabs and
 * the bundle can never be emptied. A missing one is added at the end.
 */
export function ensureBundleColumns(): void {
  const bundles = wb.rawTab('Bundles'), trolley = wb.rawTab('Trolley Form');
  if (!bundles || !trolley || !(trolley.rows[0] || []).length) return;
  const name = (v: unknown) => { const m = /^(BN\s*\d+)\s*$/i.exec(String(v === null || v === undefined ? '' : v).trim()); return m ? m[1].replace(/\s+/g, '').toUpperCase() : ''; };
  const have = new Set((trolley.rows[0] || []).map(name).filter(Boolean));
  for (const h of (bundles.rows[0] || []).slice(3)) {
    const n = name(h);
    if (!n || have.has(n)) continue;
    trolley.set(1, (trolley.rows[0] || []).length + 1, n);
    have.add(n);
  }
}

/**
 * The background jobs the two Apps Script projects ran on triggers. Triggers
 * lived in Apps Script, not in the sheet, so they do not arrive with the
 * data: register whichever are missing.
 */
async function ensureJobs(): Promise<void> {
  const have = new Set(listTriggers(wb).map((t) => t.handler));
  try {
    if (rt.has('setup') && rt.has('heartbeat') && !have.has('heartbeat')) rt.call('setup', []);
    if (rt.has('installAlertTrigger') && !have.has('alertScan')) rt.call('installAlertTrigger', []);
    if (rt.has('fTelegramToken_') && rt.call('fTelegramToken_', []) && rt.has('fTgEnsurePolling_') && !have.has('telegramPoll')) {
      rt.call('fTgEnsurePolling_', []);
    }
  } catch (e: any) {
    console.warn('could not register background jobs: ' + (e && e.message));
  }
  await wb.flush();
}

/**
 * A database with nobody in it: create the users tab and one administrator,
 * so there is a way in to import the data. The password comes from
 * ADMIN_PASSWORD, or is generated and printed once.
 */
async function firstRun(): Promise<void> {
  const name = String(rt.global('FORMS_CFG').USERS_TAB);
  if (wb.rawTab(name)) return;
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  const t = wb.createTab(name);
  rt.global<string[]>('FORMS_USER_HEADERS').forEach((h, i) => t.set(1, i + 1, h));
  t.frozenRows = 1;
  const row = ['admin', 'Administrator', 'ALL', '', rt.call('fHash_', [password]), 'YES', '', 'admin'];
  row.forEach((v, i) => { if (v !== '') t.set(2, i + 1, v as string); });
  await wb.flush();
  console.log('\n  First run: created the administrator account.');
  console.log('    username: admin');
  console.log('    password: ' + (process.env.ADMIN_PASSWORD ? '(from ADMIN_PASSWORD)' : password));
  console.log('  Sign in at /admin/ and import the workbook, or change the password under Users.\n');
}

/** Call the logic, then commit whatever it changed before returning. */
export async function run<T = any>(fn: string, args: unknown[] = []): Promise<T> {
  let out: T;
  try {
    out = rt.call(fn, args) as T;
  } finally {
    /* Committed even when the call threw: it may have written before failing,
       and the logic's own error paths expect those writes to stand. */
    await wb.flush();
    bridge.publish();                 // open sheets hear about it
  }
  return out;
}

/** Call one of the further apps, then commit. */
export async function runApp<T = any>(app: AppRuntime, fn: string, args: unknown[] = []): Promise<T> {
  let out: T;
  try { out = app.call(fn, args) as T; } finally { await wb.flush(); bridge.publish(); }
  return out;
}

/** Run server-side work against the store, then commit. */
export async function commit<T>(work: () => T): Promise<T> {
  let out: T;
  try { out = work(); } finally { await wb.flush(); bridge.publish(); }
  return out;
}
