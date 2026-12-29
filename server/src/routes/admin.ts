/**
 * The admin panel's API: users, the raw data behind every form, the audit
 * trail, import and backup. Admins only — the same accounts as the forms app,
 * with the role "admin".
 */
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import ExcelJS from 'exceljs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pool } from '../db.js';
import { rt, wb, run, commit, bridge, apps, runApp, masters, ensureBundleColumns } from '../app.js';
import { MasterError } from '../masters.js';
import { refreshAll, installComputed } from '../store/computed.js';

const gzip = promisify(zlib.gzip) as (b: Buffer) => Promise<Buffer>;
const gunzip = promisify(zlib.gunzip) as (b: Buffer, o?: zlib.ZlibOptions) => Promise<Buffer>;
import { editValue, formatDate, isEmpty, isTimeOnly } from '../store/values.js';
import { Tab } from '../store/workbook.js';
import { readXlsx } from '../importer/xlsx.js';
import { planAddRows } from '../importer/addrows.js';
import { planTextDates, applyTextDates } from '../importer/textdates.js';
import { KINDS, SEND_AT, PROD_THRESHOLD, getConfig, setConfig, getState, people, botReady, deliver, productionDays, type Config } from '../reports/index.js';
import { buildReport, type ReportKind } from '../reports/build.js';
import { currentShiftDay, addDays } from '../reports/data.js';
import { aiPublic, aiSave, aiLog } from '../assistant/index.js';
import { schedules, publicSchedule, adminSchedule, sendSchedule } from '../assistant/customreports.js';
import { telegramPeople, disconnectPerson } from '../reports/connect.js';
import { pauseStatus, setPaused, forgetPause } from '../reports/pause.js';
import { reportsBotPublic, setReportsBot, clearReportsBot, formsToken, gradeBotStatus, setGradeBot, clearGradeBot, startAlertChecking, resetGradeBot, BOT_IDS, type BotId, appBotStatus, setAppBot, clearAppBot, type AppBot } from '../reports/bot.js';
import { listTriggers } from '../gas/services.js';
import { SCREENS, grantedScreens, setScreens, forgetScreens } from '../dispatch/access.js';
import { isSuper, isNamedSuper, superColumn, SUPER_HEADER } from '../super.js';
import { SIDES, type Side, type SideUser } from '../people.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { revokeAll } from '../revoke.js';
import { hasHistory, endSessionsOf, tx as storeTx, allRoles, setRoles, checkRoles, ROLES, ROLE_LABEL, CLASH, StockError, whoByUsername, all as storeAll, type Db as StoreDb, type Who as StoreWho } from '../stock/core.js';
import { refreshSheetsSoon } from '../stock/sheets.js';
import { archive as storeArchive, getSettings as storeGetSettings, saveSettings as storeSaveSettings, health as storeHealth } from '../stock/control.js';
import { saveSection as storeSaveSection } from '../stock/stock.js';
import * as StoreTg from '../stock/telegram.js';
import { strongHash, forgetPassword, prepare, settle } from '../passwords.js';

interface Admin { username: string; display: string; super: boolean }

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function requireAdmin(req: FastifyRequest): Promise<Admin> {
  const h = String(req.headers.authorization || '');
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token) throw new HttpError(401, 'Sign in first.');
  let s: any;
  try { s = await run('fRequireSession_', [token]); }
  catch (e: any) { throw new HttpError(401, String(e.message || e)); }
  /* The role is read from the user's row now, not from the session: taking
     admin away from someone takes effect on their very next click. */
  const u: any = rt.call('fFindUser_', [s.username]);
  if (!u || !u.active || u.role !== 'admin') throw new HttpError(403, 'This area is for administrators.');
  return { username: u.username, display: u.display, super: isSuper(u.username) };
}

/** Raw data, masters, import and backup: super admins only. */
async function requireSuper(req: FastifyRequest): Promise<Admin> {
  const me = await requireAdmin(req);
  if (!me.super) throw new HttpError(403, 'You do not have access to this.');
  return me;
}

/* ------------------------------------------------------------ users -- */

const USER_HEADERS = ['Username', 'Display Name', 'Assigned Forms', 'Set Password Here', 'Password Hash',
  'Active', 'Last Login', 'Role', 'Telegram Chat ID', 'Telegram Code'];

function usersTab(): Tab {
  const name = String(rt.global('FORMS_CFG').USERS_TAB);
  let t = wb.tab(name);
  if (!t) {
    t = wb.createTab(name);
    USER_HEADERS.forEach((h, i) => t!.set(1, i + 1, h));
    t.frozenRows = 1;
  }
  return t;
}

function userCols(t: Tab): Record<string, number> {
  const map: Record<string, number> = {};
  const n = Math.max(t.lastCol(), 1);
  for (let c = 1; c <= n; c++) {
    const h = String(t.get(1, c)).trim();
    if (h && map[h] === undefined) map[h] = c;
  }
  /* A tab that predates roles: add the columns rather than fail. */
  for (const h of ['Role', 'Telegram Chat ID', 'Telegram Code']) {
    if (map[h] === undefined) {
      const c = Math.max(t.lastCol(), 7) + 1;
      t.set(1, c, h);
      map[h] = c;
    }
  }
  return map;
}

function formCatalog() {
  const keys: string[] = rt.global('FORM_KEYS') || [];
  const defs: any = rt.global('FORM_DEFS') || {};
  return keys.filter((k) => defs[k]).map((k) => ({ key: k, no: defs[k].no, title: defs[k].title, abbr: defs[k].abbr }));
}

function listUsers() {
  const t = usersTab();
  const cols = userCols(t);
  const roles: string[] = rt.global('FORMS_ROLES');
  const superCol = superColumn();
  const out: any[] = [];
  for (let r = 2; r <= t.lastRow(); r++) {
    const username = String(t.get(r, 1)).trim();
    if (!username) continue;
    const assigned = String(t.get(r, 3) || '').trim();
    let role = String(t.get(r, cols['Role']) || '').trim().toLowerCase();
    if (roles.indexOf(role) === -1) role = 'operator';
    out.push({
      row: r,
      username,
      display: String(t.get(r, 2) || username).trim(),
      assigned,
      all: !assigned || assigned.toUpperCase() === 'ALL',
      forms: rt.call('fAssigned_', [assigned]) as string[],
      active: String(t.get(r, 6) || '').trim().toUpperCase() !== 'NO',
      hasPassword: !!String(t.get(r, 5) || '').trim() || !!String(t.get(r, 4) || '').trim(),
      lastLogin: t.get(r, 7) instanceof Date ? formatDate(t.get(r, 7) as Date, 'dd MMM yyyy, HH:mm') : t.display(r, 7),
      role,
      telegramLinked: !!String(t.get(r, cols['Telegram Chat ID']) || '').trim(),
      super: isSuper(username),
      superFixed: isNamedSuper(username),
      /* Named in the settings or marked on the row, whatever the role or
         state right now: only a super admin may touch this account. */
      guarded: isNamedSuper(username) || (superCol > 0 && String(t.get(r, superCol)).trim().toUpperCase() === 'YES')
    });
  }
  return out;
}

/**
 * Everyone, across every app: production users with their access to the
 * other apps (if any) beside them, then the people who only have an account
 * in one of those apps.
 */
function listPeople() {
  const lists = SIDES.map((side) => ({ side, byName: new Map<string, SideUser>(side.users().map((m) => [m.username.toLowerCase(), m])) }));
  const seen = new Set<string>();
  const out: any[] = listUsers().map((u) => {
    const k = u.username.toLowerCase();
    seen.add(k);
    const row: any = { ...u, prod: true, dispatch: grantedScreens(wb, u.username) };
    for (const l of lists) row[l.side.key] = l.byName.get(k) || null;
    return row;
  });
  for (const l of lists) {
    for (const [k, m] of l.byName) {
      if (seen.has(k)) continue;
      seen.add(k);
      const others = lists.map((x) => x.byName.get(k)).filter(Boolean) as SideUser[];
      const row: any = {
        row: 0, username: m.username, display: m.name || m.username, assigned: '', all: false, forms: [],
        active: others.some((x) => x.active), hasPassword: true, lastLogin: '', role: '', telegramLinked: false,
        super: false, superFixed: false, guarded: isNamedSuper(m.username), prod: false, dispatch: []
      };
      for (const x of lists) row[x.side.key] = x.byName.get(k) || null;
      out.push(row);
    }
  }
  return out;
}

/**
 * Super admins are not shown to the other admins: not in the list of users,
 * not in the counts, not in the change log, and a call that names one answers
 * as if nobody had that name. A super admin sees everyone. Lower-case names.
 */
function hiddenFrom(me: Admin): Set<string> {
  if (me.super) return new Set();
  return new Set(listPeople().filter((u) => u.super || u.guarded).map((u) => String(u.username).toLowerCase()));
}

/** The accounts a username has in the apps that keep their own. */
function sideAccounts(username: string): { side: Side; user: SideUser }[] {
  const out: { side: Side; user: SideUser }[] = [];
  for (const side of SIDES) { const u = side.user(username); if (u) out.push({ side, user: u }); }
  return out;
}

/** Everything that could refuse one app's part of a user form — checked before anything is saved. */
function checkSide(side: Side, username: string, hasProd: boolean, m: any): void {
  if (!m || typeof m !== 'object') return;
  if (!side.ready()) throw new HttpError(400, side.label + ' has no data yet. Import its workbook first (Import & backup).');
  if (m.access === false) return;
  const cur = side.user(username);
  if (cur && hasProd && !cur.linked && m.link !== true) {
    throw new HttpError(409, 'A separate ' + side.label + ' account called "' + cur.username + '" already exists (' + (cur.name || 'no name') +
      '). Tick "This is the same person" to join the two, or leave ' + side.label + ' access off.');
  }
  const role = String(m.role || (cur && cur.role) || '');
  if (!side.roles()[role]) throw new HttpError(400, 'Pick a role for ' + side.label + '.');
}

/** Apply one app's part of a user form. `hasProd`: the person also has a production account. */
async function applySide(side: Side, username: string, display: string, hasProd: boolean, m: any, password?: string): Promise<string | null> {
  if (!m || typeof m !== 'object') return null;
  checkSide(side, username, hasProd, m);
  const cur = side.user(username);
  if (m.access === false) {
    /* A separate account that only shares the name is someone else's: leave it alone. */
    if (cur && cur.active && (cur.linked || !hasProd)) { await side.save({ username, active: false }); return 'access removed'; }
    return null;
  }
  if (!cur && !hasProd && !password) throw new HttpError(400, 'Type a password: the new ' + side.label + ' account needs one.');
  const steps = Array.isArray(m.steps) ? m.steps.map(String) : undefined;
  await side.save({
    username, name: display || undefined, role: String(m.role || (cur && cur.role) || ''), mobile: m.mobile, areas: m.areas, steps,
    active: true, link: hasProd ? true : undefined, password: hasProd ? undefined : (cur ? undefined : password)
  });
  return (cur ? '' : 'access given, ') + 'role ' + String(m.role || (cur && cur.role)) + (steps ? ', steps ' + (steps.join(',') || 'none') : '');
}

/** Check, then apply, every app's part of a form. Returns what changed, keyed for the change log. */
function checkSides(username: string, hasProd: boolean, b: any, force: Partial<Record<string, any>> = {}): void {
  for (const side of SIDES) if (b[side.key]) checkSide(side, username, hasProd, { ...b[side.key], ...force });
}
async function applySides(username: string, display: string, hasProd: boolean, b: any, changed: Record<string, unknown>, password?: string, force: Record<string, any> = {}): Promise<void> {
  for (const side of SIDES) {
    if (!b[side.key]) continue;
    const what = await applySide(side, username, display, hasProd, { ...b[side.key], ...force }, password);
    if (what) changed[side.rt.id] = what;
  }
}

function findUserRow(t: Tab, username: string): number {
  const u = String(username || '').trim().toLowerCase();
  for (let r = 2; r <= t.lastRow(); r++) {
    if (String(t.get(r, 1)).trim().toLowerCase() === u) return r;
  }
  return 0;
}

function setSuper(t: Tab, row: number, on: boolean): void {
  let col = superColumn();
  if (!col) {
    if (!on) return;
    col = Math.max(t.lastCol(), 10) + 1;
    t.set(1, col, SUPER_HEADER);
  }
  t.set(row, col, on ? 'YES' : '');
}

function assignedText(forms: unknown, all: unknown): string {
  /* No production forms at all: a person who only uses the Store app (a guard,
     a store person). The forms logic reads a name it does not know as no form. */
  if (forms === 'NONE') return 'NONE';
  if (all === true || forms === 'ALL') return 'ALL';
  const keys: string[] = rt.global('FORM_KEYS');
  const list = (Array.isArray(forms) ? forms : []).map(String).filter((k) => keys.indexOf(k) !== -1);
  if (!list.length) throw new HttpError(400, 'Choose at least one form, or "All forms".');
  return list.filter((k, i) => list.indexOf(k) === i).join(',');
}

function checkPassword(p: unknown): string {
  const s = String(p === undefined || p === null ? '' : p);
  if (s.length < 6) throw new HttpError(400, 'A password needs at least 6 characters.');
  if (s.length > 200) throw new HttpError(400, 'That password is too long.');
  return s;
}

/** Sign a user out everywhere: their open sessions carry the old forms and role. */
function dropSessions(username: string): number {
  const props: any = (globalThis as any).PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const u = username.toLowerCase();
  let n = 0;
  Object.keys(all).forEach((k) => {
    if (k.indexOf('sess_') !== 0) return;
    try {
      if (String(JSON.parse(all[k]).username || '').toLowerCase() !== u) return;
    } catch { return; }
    props.deleteProperty(k);
    rt.cache.remove(k);
    n++;
  });
  return n;
}

function activeAdmins(except?: string): number {
  return listUsers().filter((u) => u.active && u.role === 'admin' && u.username.toLowerCase() !== (except || '').toLowerCase()).length;
}

async function audit(actor: string, action: string, f: {
  tab?: string; row?: number; col?: number; old?: string; neu?: string; detail?: unknown
} = {}): Promise<void> {
  await pool.query(
    `INSERT INTO audit_log(actor, action, tab, row_no, col_no, old_val, new_val, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [actor, action, f.tab ?? null, f.row ?? null, f.col ?? null, f.old ?? null, f.neu ?? null,
     f.detail === undefined ? null : JSON.stringify(f.detail)]);
}

/** The list of people as this admin may see it. */
function visiblePeople(me: Admin): any[] {
  const hidden = hiddenFrom(me);
  return hidden.size ? listPeople().filter((u) => !hidden.has(String(u.username).toLowerCase())) : listPeople();
}

/* Store roles (what a person does in the Store app) are set here, on the
   person, beside their other access. Only the top administrators may set
   them: they decide who issues, who buys, who guards and who approves. */
async function peopleFor(me: Admin): Promise<any[]> {
  const people = visiblePeople(me);
  if (!me.super) return people;
  let by: Record<string, string[]> = {};
  try { by = await allRoles(); } catch { /* the store module is not there yet */ }
  return people.map((u) => ({ ...u, store: by[String(u.username).toLowerCase()] || [] }));
}
/** Refuses store roles that cannot be given, before anything else on the form is saved. */
function wantedStoreRoles(me: Admin, b: any, prodRole: string): string[] | null {
  if (!b || !b.store || !Array.isArray(b.store.roles)) return null;
  if (!me.super) throw new HttpError(403, 'You do not have access to this.');
  try { return checkRoles(b.store.roles, prodRole); }
  catch (e: any) { throw new HttpError(400, e instanceof StockError ? e.message : 'Those store roles cannot be saved.'); }
}
async function saveStoreRoles(me: Admin, username: string, roles: string[] | null, changed: Record<string, unknown>): Promise<void> {
  if (!roles) return;
  try {
    const ch = await setRoles(me.username, username, roles);
    if (ch.added.length || ch.removed.length) changed.store = { ...(ch.added.length ? { added: ch.added } : {}), ...(ch.removed.length ? { removed: ch.removed } : {}) };
  } catch (e: any) { throw new HttpError(400, e instanceof StockError ? e.message : 'The store roles could not be saved.'); }
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((err: any, _req, reply) => {
    const status = err instanceof HttpError || err instanceof MasterError ? err.status : (err.statusCode || 500);
    if (status >= 500) app.log.error(err);
    reply.status(status).send({ ok: false, error: status >= 500 && !(err instanceof HttpError || err instanceof MasterError) ? 'Something went wrong on the server.' : err.message });
  });

  app.post('/api/admin/login', async (req) => {
    const b = (req.body || {}) as any;
    const attempt = new Attempt(req.ip, b.username);
    if (attempt.blocked) throw new HttpError(429, TOO_MANY);
    await new Promise((r) => setTimeout(r, 250));
    const pass = await prepare(b.username, b.password);
    const res: any = await run('api_login', [String(b.username || ''), pass]);
    if (!res || !res.ok) throw new HttpError(401, (res && res.error) || 'Could not sign in.');
    attempt.succeeded();
    await settle(b.username, b.password, pass);
    if (res.user.role !== 'admin') {
      await run('api_logout', [res.token]);
      throw new HttpError(403, 'This area is for administrators.');
    }
    return { ok: true, token: res.token, user: res.user };
  });

  app.get('/api/admin/me', async (req) => ({ ok: true, user: await requireAdmin(req) }));

  app.post('/api/admin/logout', async (req) => {
    const h = String(req.headers.authorization || '');
    if (h.startsWith('Bearer ')) await run('api_logout', [h.slice(7).trim()]);
    return { ok: true };
  });

  /* ---------------------------------------------------------- overview */
  app.get('/api/admin/overview', async (req) => {
    const me = await requireAdmin(req);
    const hidden = hiddenFrom(me);
    const users = listUsers().filter((u) => !hidden.has(u.username.toLowerCase()));
    const log = wb.tab(String(rt.global('FORMS_CFG').LOG_TAB || ''));
    const today = new Date(); today.setHours(0, 0, 0, 0);
    let entriesToday = 0, lastEntry = '';
    if (log) {
      for (let r = log.lastRow(); r >= 2; r--) {
        const ts = log.get(r, 1);
        if (!(ts instanceof Date)) continue;
        if (!lastEntry && !hidden.has(log.display(r, 2).trim().toLowerCase())) lastEntry = log.display(r, 1) + ' — ' + log.display(r, 3) + ' by ' + log.display(r, 2);
        if (ts.getTime() < today.getTime()) break;
        entriesToday++;
      }
    }
    const tg: any = rt.call('fTelegramToken_', []) ? 'connected' : 'not set up';
    return {
      ok: true,
      users: { total: users.length, active: users.filter((u) => u.active).length, admins: users.filter((u) => u.active && u.role === 'admin').length },
      tabs: wb.tabs.length,
      rows: wb.tabs.reduce((n, t) => n + t.lastRow(), 0),
      entriesToday, lastEntry,
      telegram: tg,
      jobs: listTriggers(wb).map((t) => ({ handler: t.handler, everyMinutes: t.everyMinutes })),
      loadedAt: wb.loadedAt
    };
  });

  /* ------------------------------------------------------------- users */
  app.get('/api/admin/users', async (req) => {
    const me = await requireAdmin(req);
    return {
      ok: true, users: await peopleFor(me), forms: formCatalog(), roles: rt.global('FORMS_ROLES'),
      store: me.super ? { roles: ROLES.map((id) => ({ id, label: ROLE_LABEL[id] })), clash: CLASH } : null,
      marketing: { ready: SIDES[0].ready(), roles: SIDES[0].roles() },
      tracker: { ready: SIDES[1].ready(), roles: SIDES[1].roles(), steps: SIDES[1].steps() },
      dispatch: { screens: SCREENS }
    };
  });

  app.post('/api/admin/users', async (req) => {
    const me = await requireAdmin(req);
    const b = (req.body || {}) as any;
    const username = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(username)) {
      throw new HttpError(400, 'A username is 2–40 letters or digits (dots, dashes and underscores allowed), no spaces.');
    }
    const password = checkPassword(b.password);
    if (findUserRow(usersTab(), username) || sideAccounts(username).length) throw new HttpError(409, 'There is already a user called "' + username + '".');
    /* That name is a super admin by the server's settings: whoever holds it is one. */
    if (isNamedSuper(username) && !me.super) throw new HttpError(403, 'That username cannot be used. Choose another.');
    if (b.prod === false) {
      /* No production account: an account in each chosen app, with this password of its own. */
      if (!SIDES.some((side) => b[side.key] && b[side.key].access !== false)) throw new HttpError(400, 'Give the person access to at least one app.');
      checkSides(username, false, b);
      const made: Record<string, unknown> = {};
      await applySides(username, String(b.display || '').trim() || username.toUpperCase(), false, b, made, password);
      await audit(me.username, 'user.create', { detail: { username, ...made } });
      return { ok: true, users: await peopleFor(me) };
    }
    const roles: string[] = rt.global('FORMS_ROLES');
    const role = roles.indexOf(String(b.role)) === -1 ? 'operator' : String(b.role);
    const assigned = assignedText(b.forms, b.all);
    checkSides(username, true, b);
    const storeRoles = wantedStoreRoles(me, b, role);
    await commit(() => {
      const t = usersTab();
      const cols = userCols(t);
      if (findUserRow(t, username)) throw new HttpError(409, 'There is already a user called "' + username + '".');
      const r = t.lastRow() + 1;
      t.set(r, 1, username);
      t.set(r, 2, String(b.display || '').trim() || username.toUpperCase());
      t.set(r, 3, assigned);
      t.set(r, 5, strongHash(username, password));
      t.set(r, 6, b.active === false ? 'NO' : 'YES');
      t.set(r, cols['Role'], role);
      if (b.super === true && me.super && role === 'admin') setSuper(t, r, true);
      setScreens(wb, username, b.dispatch);
      revokeAll(username);                            // nothing issued to an earlier holder of this name survives
    });
    rt.cache.clearData();
    const made: Record<string, unknown> = {};
    try {
      await applySides(username, String(b.display || '').trim() || username.toUpperCase(), true, b, made);
      await saveStoreRoles(me, username, storeRoles, made);
    } finally { await audit(me.username, 'user.create', { detail: { username, role, forms: assigned, ...made } }); }
    return { ok: true, users: await peopleFor(me) };
  });

  app.patch('/api/admin/users/:username', async (req) => {
    const me = await requireAdmin(req);
    const target = String((req.params as any).username || '');
    if (hiddenFrom(me).has(target.trim().toLowerCase())) throw new HttpError(404, 'No user called "' + target + '".');
    const b = (req.body || {}) as any;
    const changed: Record<string, unknown> = {};
    if (!findUserRow(usersTab(), target)) {
      /* Someone with no production account: only accounts in the other apps. */
      const accts = sideAccounts(target);
      if (!accts.length) throw new HttpError(404, 'No user called "' + target + '".');
      const uname = accts[0].user.username, oldName = accts[0].user.name;
      if (isNamedSuper(uname) && !me.super) throw new HttpError(403, 'No user called "' + uname + '".');
      if (b.display !== undefined && !String(b.display).trim()) throw new HttpError(400, 'The display name cannot be empty.');
      const password = b.password ? checkPassword(b.password) : undefined;
      const force = b.grantProd ? { link: true } : {};
      checkSides(uname, !!b.grantProd, b, force);
      if (b.grantProd) {
        /* Give them the production side too: from now on one password, set here. */
        if (!password) throw new HttpError(400, 'A password needs at least 6 characters.');
        const roles: string[] = rt.global('FORMS_ROLES');
        const role = roles.indexOf(String(b.grantProd.role)) === -1 ? 'operator' : String(b.grantProd.role);
        const assigned = assignedText(b.grantProd.forms, b.grantProd.all);
        await commit(() => {
          const t = usersTab();
          const cols = userCols(t);
          const r = t.lastRow() + 1;
          t.set(r, 1, uname);
          t.set(r, 2, String(b.display || oldName || '').trim() || uname.toUpperCase());
          t.set(r, 3, assigned);
          t.set(r, 5, strongHash(uname, password));
          t.set(r, 6, 'YES');
          t.set(r, cols['Role'], role);
          setScreens(wb, uname, b.grantProd.dispatch);
          revokeAll(uname);
        });
        rt.cache.clearData();
        /* Every account they already had is theirs: joined, unless the form switches it off below. */
        for (const a of accts) if (a.user.active) await a.side.save({ username: uname, link: true });
        changed.production = 'access given, role ' + role;
      } else if (password) {
        for (const a of accts) await a.side.save({ username: uname, password });
        changed.password = 'changed';
      }
      const newName = b.display !== undefined ? String(b.display).trim() : '';
      if (newName && newName !== oldName) {
        for (const a of accts) await a.side.save({ username: uname, name: newName });
        changed.display = newName;
      }
      try { await applySides(uname, newName, !!b.grantProd, b, changed, password, force); }
      finally { if (Object.keys(changed).length) await audit(me.username, 'user.update', { detail: { username: target, ...changed } }); }
      return { ok: true, users: await peopleFor(me) };
    }
    let signOut = false;
    /* Store roles are checked against the role the person will have after this save. */
    const before = listUsers().find((u) => u.username.toLowerCase() === target.toLowerCase());
    const prodRoles: string[] = rt.global('FORMS_ROLES');
    const roleAfter = b.role === undefined ? (before ? before.role : 'operator') : (prodRoles.indexOf(String(b.role)) === -1 ? 'operator' : String(b.role));
    const storeRoles = wantedStoreRoles(me, b, roleAfter);
    /* "This is a different person": the other app's account of the same name
       gets a username of its own and becomes a person of its own in the list. */
    for (const side of SIDES) {
      const part = b[side.key];
      if (!part || part.rename === undefined) continue;
      const to = String(part.rename || '').trim().toLowerCase();
      const acct = side.user(target);
      if (!acct) throw new HttpError(404, 'There is no ' + side.label + ' account called "' + target + '".');
      if (acct.linked) throw new HttpError(400, 'That ' + side.label + ' account is joined to this person. It cannot be split off.');
      if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(to)) throw new HttpError(400, 'A username is 2–40 letters or digits (dots, dashes and underscores allowed), no spaces.');
      if (findUserRow(usersTab(), to) || sideAccounts(to).length) throw new HttpError(409, 'There is already a user called "' + to + '". Choose another username.');
      if (isNamedSuper(to) && !me.super) throw new HttpError(403, 'That username cannot be used. Choose another.');
      try { await side.rename(acct.username, to); }
      catch (e: any) { throw new HttpError(400, String((e && e.message) || e)); }
      changed[side.rt.id] = 'separate account renamed to ' + to;
      delete b[side.key];
    }
    checkSides(target.toLowerCase(), true, b);
    await commit(() => {
      const t = usersTab();
      const cols = userCols(t);
      const r = findUserRow(t, target);
      if (!r) throw new HttpError(404, 'No user called "' + target + '".');
      const current = listUsers().find((u) => u.row === r)!;
      const isSelf = current.username.toLowerCase() === me.username.toLowerCase();
      const roles: string[] = rt.global('FORMS_ROLES');
      /* Otherwise an admin could reset a super admin's password and sign in
         as them — or wake a switched-off one and do the same. */
      if ((current.super || current.guarded) && !me.super) throw new HttpError(404, 'No user called "' + target + '".');

      /* Every check first, every change after: a request that is refused
         leaves nothing half-done behind. */
      const todo: (() => void)[] = [];
      const newRole = b.role === undefined ? current.role : (roles.indexOf(String(b.role)) === -1 ? 'operator' : String(b.role));
      const newActive = b.active === undefined ? current.active : !!b.active;
      if (current.role === 'admin' && current.active && (newRole !== 'admin' || !newActive)) {
        if (isSelf) throw new HttpError(400, 'You cannot take admin access away from yourself.');
        if (activeAdmins(current.username) === 0) throw new HttpError(400, 'This is the last administrator. Make someone else an admin first.');
      }
      if (b.display !== undefined) {
        const d = String(b.display).trim();
        if (!d) throw new HttpError(400, 'The display name cannot be empty.');
        if (d !== current.display) todo.push(() => { t.set(r, 2, d); changed.display = d; });
      }
      if (b.forms !== undefined || b.all !== undefined) {
        const a = assignedText(b.forms, b.all);
        if (a !== current.assigned) todo.push(() => { t.set(r, 3, a); changed.forms = a; });
      }
      if (b.dispatch !== undefined) {
        const was = grantedScreens(wb, current.username).join(',');
        todo.push(() => { const now = setScreens(wb, current.username, b.dispatch).join(','); if (now !== was) changed.dispatch = now || 'none'; });
      }
      if (newRole !== current.role) todo.push(() => { t.set(r, cols['Role'], newRole); changed.role = newRole; });
      if (newActive !== current.active) todo.push(() => { t.set(r, 6, newActive ? 'YES' : 'NO'); changed.active = newActive; });
      if (b.password !== undefined && b.password !== '') {
        const fresh = checkPassword(b.password);
        todo.push(() => { t.set(r, 5, strongHash(current.username, fresh)); t.set(r, 4, ''); changed.password = 'changed'; });
      }
      let wantSuper = current.guarded && !current.superFixed;
      if (b.super !== undefined && !!b.super !== current.super) {
        if (!me.super) throw new HttpError(403, 'You do not have access to this.');
        if (current.superFixed) throw new HttpError(400, 'This account is a super admin by the server\'s settings (SUPER_ADMINS) and stays one.');
        if (b.super && (newRole !== 'admin' || !newActive)) throw new HttpError(400, 'A super admin must be an active user with the role admin.');
        if (!b.super && isSelf) throw new HttpError(400, 'You cannot take super admin away from yourself.');
        wantSuper = !!b.super;
        changed.super = !!b.super;
      }
      /* Someone who stops being an active admin stops being a super admin
         for good, not until the day they are made an admin again. */
      if (newRole !== 'admin' || !newActive) wantSuper = false;
      if (!current.superFixed && wantSuper !== (current.guarded && !current.superFixed)) todo.push(() => setSuper(t, r, wantSuper));
      if (b.unlinkTelegram) {
        todo.push(() => {
          t.set(r, cols['Telegram Chat ID'], '');
          t.set(r, cols['Telegram Code'], '');
          changed.telegram = 'unlinked';
        });
      }
      todo.forEach((f) => f());
      /* Open sign-ins hold the old forms and role, so they end here — on
         every screen. The admin's own survive a change to their own name or
         forms. A new password always ends the dashboard and marketing ones. */
      const security = changed.role !== undefined || changed.active !== undefined || changed.password !== undefined;
      if (!isSelf && (changed.forms || security)) dropSessions(current.username);
      if (security && (!isSelf || changed.password)) { revokeAll(current.username); signOut = true; }
    });
    rt.cache.clearData();
    if (signOut) {
      for (const side of SIDES) {
        try { await side.signOut(target); } catch (e: any) { req.log.warn({ app: side.rt.id, err: String(e && e.message) }, 'sign-out failed'); }
      }
    }
    try {
      const person = listUsers().find((u) => u.username.toLowerCase() === target.toLowerCase());
      await applySides(target.toLowerCase(), person ? person.display : '', true, b, changed);
      await saveStoreRoles(me, target, storeRoles, changed);
      if (changed.display) {
        /* Their name follows them into the apps the form did not touch. */
        for (const side of SIDES) {
          if (b[side.key]) continue;
          const m = side.user(target);
          if (m && m.linked) await side.save({ username: m.username, name: String(changed.display) });
        }
      }
    } finally {
      /* What did change is on record even if another app's part was refused. */
      if (Object.keys(changed).length) await audit(me.username, 'user.update', { detail: { username: target, ...changed } });
    }
    return { ok: true, users: await peopleFor(me) };
  });

  app.delete('/api/admin/users/:username', async (req) => {
    const me = await requireAdmin(req);
    const target = String((req.params as any).username || '');
    if (hiddenFrom(me).has(target.trim().toLowerCase())) throw new HttpError(404, 'No user called "' + target + '".');
    const accts = sideAccounts(target);
    if (!findUserRow(usersTab(), target)) {
      if (!accts.length) throw new HttpError(404, 'No user called "' + target + '".');
      if (isNamedSuper(accts[0].user.username) && !me.super) throw new HttpError(403, 'No user called "' + accts[0].user.username + '".');
      /* Their work carries their name, so the record stays; they just cannot sign in. */
      const gone: Record<string, string> = {};
      for (const a of accts) { await a.side.save({ username: a.user.username, active: false }); gone[a.side.rt.id] = 'access removed'; }
      await audit(me.username, 'user.delete', { detail: { username: target, ...gone } });
      return { ok: true, users: await peopleFor(me) };
    }
    /* Someone whose name is on store records (an issue, a receipt, a gate
       entry) is never removed, or the username could be given to another
       person and those records would point at them. They are switched off. */
    let keep = false;
    try { keep = await hasHistory(target); } catch { /* the store module is not there yet */ }
    await commit(() => {
      const t = usersTab();
      const r = findUserRow(t, target);
      if (target.toLowerCase() === me.username.toLowerCase()) throw new HttpError(400, 'You cannot delete your own account.');
      const u = listUsers().find((x) => x.row === r)!;
      if ((u.super || u.guarded) && !me.super) throw new HttpError(404, 'No user called "' + target + '".');
      if (u.role === 'admin' && u.active && activeAdmins(u.username) === 0) {
        throw new HttpError(400, 'This is the last administrator.');
      }
      dropSessions(u.username);
      revokeAll(u.username);
      if (keep) { t.set(r, 6, 'NO'); return; }
      forgetPassword(u.username);
      forgetScreens(wb, u.username);
      t.deleteRows(r, 1);
    });
    try { await endSessionsOf(target); } catch { /* the store module is not there yet */ }
    rt.cache.clearData();
    /* Their own access to the other apps goes with them; a separate account that only shares the name does not. */
    for (const a of accts) if (a.user.active && a.user.linked) await a.side.save({ username: a.user.username, active: false });
    await audit(me.username, 'user.delete', { detail: { username: target, ...(keep ? { kept: 'switched off, not removed: their name is on store records' } : {}) } });
    return { ok: true, users: await peopleFor(me) };
  });

  /* ----------------------------------------------------------- masters */
  /* The forms' dropdown lists and design pairs. Super admins only, like raw
     data: what is changed here changes every form on the floor. */
  const mastersPage = () => ({ ok: true, ...masters.catalog() });

  app.get('/api/admin/masters', async (req) => { await requireSuper(req); return mastersPage(); });

  app.post('/api/admin/masters/add', async (req) => {
    const me = await requireSuper(req);
    const b = (req.body || {}) as any;
    const done = await commit(() => masters.add(b.list, b.value, me.username));
    await audit(me.username, 'masters.add', { detail: { list: done.list, id: String(b.list), value: done.value, ...(done.restored ? { restored: true } : {}) } });
    return { ...mastersPage(), value: done.value, restored: done.restored };
  });

  app.post('/api/admin/masters/remove', async (req) => {
    const me = await requireSuper(req);
    const b = (req.body || {}) as any;
    const done = await commit(() => masters.remove(b.list, b.value, me.username));
    await audit(me.username, 'masters.remove', { detail: { list: done.list, id: String(b.list), value: done.value } });
    return { ...mastersPage(), value: done.value };
  });

  /* Which code a design name fills in. */
  app.post('/api/admin/masters/pair', async (req) => {
    const me = await requireSuper(req);
    const b = (req.body || {}) as any;
    const done = await commit(() => masters.pair(b.name, b.code, me.username));
    await audit(me.username, 'masters.pair', { detail: { name: done.name, code: done.code, was: done.was, ...(done.addedCode ? { addedCode: true } : {}) } });
    return { ...mastersPage(), name: done.name, code: done.code, addedCode: done.addedCode };
  });

  app.get('/api/admin/audit', async (req) => {
    const me = await requireAdmin(req);
    const q = (req.query || {}) as any;
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 200, 1), 1000);
    const before = parseInt(q.before, 10);
    /* What a super admin did, and what was done to one, is theirs to see. */
    const hidden = Array.from(hiddenFrom(me));
    const r = await pool.query(
      `SELECT id, at, actor, action, tab, row_no, col_no, old_val, new_val, detail
         FROM audit_log
        WHERE ($1::bigint IS NULL OR id < $1)
          AND NOT (lower(actor) = ANY($3::text[]))
          AND NOT (lower(coalesce(detail->>'username', '')) = ANY($3::text[]))
        ORDER BY id DESC LIMIT $2`,
      [isFinite(before) ? before : null, limit, hidden]);
    return { ok: true, entries: r.rows };
  });

  /* ---------------------------------------------------- import / backup */
  app.post('/api/admin/import', async (req) => {
    const me = await requireSuper(req);
    const file = await (req as any).file();
    if (!file) throw new HttpError(400, 'Choose the .xlsx file to import.');
    const buf: Buffer = await file.toBuffer();
    let parsed;
    try { parsed = await readXlsx(buf); }
    catch (e: any) { throw new HttpError(400, 'That file could not be read as an Excel workbook: ' + (e.message || e)); }
    /* Which workbook the file replaces: New Base, or another app's. */
    const book = String(((req.query || {}) as any).book || 'newbase');
    const owner = apps.find((a) => a.id === book && a.installed);
    if (book !== 'newbase' && !owner) throw new HttpError(400, 'There is no workbook called "' + book + '".');
    const usersName = owner ? 'Users' : String(rt.global('FORMS_CFG').USERS_TAB);
    const incoming = parsed.tabs.find((t) => t.name === usersName);
    if (!incoming) throw new HttpError(400, 'The workbook has no "' + usersName + '" tab, so nobody could sign in afterwards. Is this the right file? Nothing was imported.');
    await commit(() => {
      wb.replaceAll(parsed.tabs, book);
      ensureBundleColumns();
      refreshAll(wb);
    });
    rt.cache.clearData();
    bridge.reloadAll();
    /* Open dashboards must drop what they hold and load the new data. */
    try { if (rt.has('noteFullChange_')) await run('noteFullChange_', []); } catch { /* next rebuild catches up */ }
    if (owner && owner.has('reloadAll_')) { try { await runApp(owner, 'reloadAll_', []); } catch { /* it reloads on next use */ } }
    await audit(me.username, 'import', { detail: { file: file.filename, book, tabs: parsed.summary } });
    return { ok: true, tabs: parsed.summary };
  });

  /* Add rows to existing tabs (entries that were missed and written up
     later). `dry=1` only checks the file and says what would happen. */
  app.post('/api/admin/addrows', async (req) => {
    const me = await requireSuper(req);
    const file = await (req as any).file();
    if (!file) throw new HttpError(400, 'Choose the .xlsx file with the rows to add.');
    const buf: Buffer = await file.toBuffer();
    let parsed;
    try { parsed = await readXlsx(buf); }
    catch (e: any) { throw new HttpError(400, 'That file could not be read as an Excel workbook: ' + (e.message || e)); }
    const q = (req.query || {}) as any;
    const book = String(q.book || 'newbase');
    const owner = apps.find((a) => a.id === book && a.installed);
    if (book !== 'newbase' && !owner) throw new HttpError(400, 'There is no workbook called "' + book + '".');
    const sheets = parsed.tabs.filter((t) => t.rows.length > 0);
    if (!sheets.length) throw new HttpError(400, 'The file is empty.');
    const tsFormat = String(rt.global('FORMS_CFG').TIMESTAMP_FORMAT || 'dd/MM/yyyy HH:mm:ss');
    const plans = planAddRows(wb, sheets, book, tsFormat);
    const report = plans.map((p) => ({ tab: p.tab, rows: p.rows, ignored: p.ignored, placed: p.placed, errors: p.errors }));
    const bad = plans.some((p) => p.errors.length > 0);
    if (q.dry === '1' || q.dry === 'true') return { ok: true, dry: true, clean: !bad, tabs: report };
    if (bad) throw new HttpError(400, 'Nothing was added: ' + plans.filter((p) => p.errors.length).map((p) => p.tab + ' — ' + p.errors[0]).join('; '));
    await commit(() => {
      for (const p of plans) p.apply!();
      refreshAll(wb);
    });
    rt.cache.clearData();
    bridge.reloadAll();
    try { if (rt.has('noteFullChange_')) await run('noteFullChange_', []); } catch { /* next rebuild catches up */ }
    if (owner && owner.has('reloadAll_')) { try { await runApp(owner, 'reloadAll_', []); } catch { /* it reloads on next use */ } }
    await audit(me.username, 'addrows', { detail: { file: file.filename, book, tabs: report.map((r) => ({ tab: r.tab, rows: r.rows, placed: r.placed })) } });
    return { ok: true, tabs: report };
  });

  /* Timestamps saved as text (see importer/textdates.ts). `dry=1` only
     reports what would change. Safe to run again: it finds only text. */
  app.post('/api/admin/textdates', async (req) => {
    const me = await requireSuper(req);
    const q = (req.query || {}) as any;
    const book = String(q.book || 'newbase');
    const owner = apps.find((a) => a.id === book && a.installed);
    if (book !== 'newbase' && !owner) throw new HttpError(400, 'There is no workbook called "' + book + '".');
    const plan = planTextDates(wb, book);
    const report = plan.map(({ changes, ...rest }) => rest);
    if (q.dry === '1' || q.dry === 'true') return { ok: true, dry: true, columns: report };
    const tsFormat = String(rt.global('FORMS_CFG').TIMESTAMP_FORMAT || 'dd/MM/yyyy HH:mm:ss');
    const fixed = await commit(() => {
      const n = applyTextDates(wb, book, plan, tsFormat);
      if (n) refreshAll(wb);
      return n;
    });
    if (fixed) {
      rt.cache.clearData();
      bridge.reloadAll();
      try { if (rt.has('noteFullChange_')) await run('noteFullChange_', []); } catch { /* next rebuild catches up */ }
      if (owner && owner.has('reloadAll_')) { try { await runApp(owner, 'reloadAll_', []); } catch { /* it reloads on next use */ } }
      /* Every cell's old text goes in the log, so any one can be put back by hand. */
      await audit(me.username, 'textdates', { detail: { book, fixed, columns: plan.filter((c) => c.reading && c.fix).map((c) => ({
        tab: c.tab, column: c.column, reading: c.reading, rows: c.changes.map((x) => [x.row, x.was])
      })) } });
    }
    return { ok: true, fixed, columns: report };
  });

  /* ------------------------------------------------- telegram reports */
  const STORE_BOTS: StoreTg.BotKind[] = ['store', 'quote'];
  const isDay = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const kindOf = (v: unknown): ReportKind => {
    const k = String(v || '') as ReportKind;
    if (!KINDS.includes(k)) throw new HttpError(400, 'There is no report called "' + k + '".');
    return k;
  };
  /* Super admins are not shown to other admins (see README): not as people to
     send to either, and a save by such an admin keeps them where they were. */
  const reportsPage = (me: Admin) => {
    const hidden = hiddenFrom(me);
    const cfg = getConfig();
    for (const k of KINDS) cfg[k].to = cfg[k].to.filter((u) => !hidden.has(u.toLowerCase()));
    const st = getState();
    return {
      ok: true, config: cfg, botReady: botReady(), sendAt: SEND_AT, threshold: PROD_THRESHOLD,
      reportsBot: reportsBotPublic(), gradeBotReady: !!formsToken(),
      appBots: (['marketing', 'tracker'] as AppBot[]).map(appBotStatus).filter((b) => b.ready),
      storeBots: STORE_BOTS.map((id) => ({ id, ...StoreTg.botPublic(id) })),
      gradeBot: (() => { const g = gradeBotStatus(); g.team = g.team.filter((p) => !hidden.has(p.username.toLowerCase())); return g; })(),
      assistant: aiPublic(),
      assistantLog: aiLog().filter((e) => !hidden.has(e.who.toLowerCase())),
      custom: schedules().map(publicSchedule),
      yesterday: addDays(currentShiftDay(), -1),
      people: people().filter((p) => p.active && !hidden.has(p.username.toLowerCase()))
        .map((p) => ({ username: p.username, display: p.display, linked: !!p.chatId })),
      connected: telegramPeople().filter((p) => !hidden.has(p.username.toLowerCase())),
      pause: pauseStatus(),
      log: st.log.map((e) => ({ ...e, by: e.by && hidden.has(e.by.toLowerCase()) ? '' : e.by })),
      productionDays: productionDays()
    };
  };
  app.get('/api/admin/reports', async (req) => reportsPage(await requireSuper(req)));

  app.put('/api/admin/reports', async (req) => {
    const me = await requireSuper(req);
    const body = ((req.body || {}) as any).config || {};
    const hidden = hiddenFrom(me);
    const known = new Map(people().map((p) => [p.username.toLowerCase(), p.username]));
    const was = getConfig();
    const next = {} as Config;
    for (const k of KINDS) {
      const b = body[k] || {};
      const to = (Array.isArray(b.to) ? b.to : []).map((u: unknown) => known.get(String(u).toLowerCase()))
        .filter((u: string | undefined): u is string => !!u && !hidden.has(u.toLowerCase()));
      const kept = was[k].to.filter((u) => hidden.has(u.toLowerCase()));
      next[k] = { on: !!b.on, to: [...new Set([...to, ...kept])] };
    }
    await setConfig(next);
    await audit(me.username, 'reports.config', { detail: Object.fromEntries(KINDS.map((k) => [k, { on: next[k].on, to: next[k].to.filter((u) => !hidden.has(u.toLowerCase())) }])) });
    return reportsPage(me);
  });

  /* The reports bot: a second Telegram bot for the report PDFs and the
     assistant. The token is checked with Telegram before it is kept, and is
     never sent back. */
  app.put('/api/admin/reports/bot', async (req) => {
    const me = await requireSuper(req);
    const token = String(((req.body || {}) as any).token || '');
    try { await setReportsBot(token); } catch (e: any) { throw new HttpError(400, e.message); }
    await audit(me.username, 'reports.bot', { detail: { set: true, bot: reportsBotPublic().username } });
    return reportsPage(me);
  });
  /* The grade reporting bot (B / C alerts, connecting Telegram). Set here,
     no longer on the forms app's Notifications page. */
  app.put('/api/admin/telegram/grade-bot', async (req) => {
    const me = await requireSuper(req);
    const token = String(((req.body || {}) as any).token || '');
    try { await setGradeBot(token); } catch (e: any) { throw new HttpError(400, e.message); }
    await audit(me.username, 'telegram.gradebot', { detail: { bot: gradeBotStatus().username } });
    return reportsPage(me);
  });
  app.post('/api/admin/telegram/alert-checking', async (req) => {
    const me = await requireSuper(req);
    try { await startAlertChecking(); } catch (e: any) { throw new HttpError(400, 'Alert checking could not be turned on: ' + (e.message || e)); }
    await audit(me.username, 'telegram.alerts', { detail: { scanning: gradeBotStatus().scanning } });
    return reportsPage(me);
  });
  app.post('/api/admin/telegram/reset', async (req) => {
    const me = await requireSuper(req);
    try { await resetGradeBot(); } catch (e: any) { throw new HttpError(400, 'The bot could not be reset: ' + (e.message || e)); }
    await audit(me.username, 'telegram.reset');
    return reportsPage(me);
  });

  /* Pause or resume one bot's notifications, or all of them (maintenance). */
  app.post('/api/admin/telegram/pause', async (req) => {
    const me = await requireSuper(req);
    const b = (req.body || {}) as any;
    const bot = String(b.bot || '');
    if (bot !== 'all' && !BOT_IDS.includes(bot as BotId)) throw new HttpError(400, 'There is no bot called "' + bot + '".');
    let done;
    try { done = await setPaused(bot as BotId | 'all', b.paused !== false, me.username); } catch (e: any) { throw new HttpError(400, e.message); }
    if (done.length) await audit(me.username, b.paused !== false ? 'telegram.pause' : 'telegram.resume', { detail: { bots: done.map((d) => d.bot), told: done.reduce((n, d) => n + d.sent, 0) } });
    return { ...reportsPage(me), changed: done };
  });
  app.delete('/api/admin/telegram/grade-bot', async (req) => {
    const me = await requireSuper(req);
    await clearGradeBot(); await forgetPause('grade');
    await audit(me.username, 'telegram.gradebot', { detail: { removed: true } });
    return reportsPage(me);
  });

  /* Disconnect someone's Telegram, in every app their row covers. */
  app.post('/api/admin/telegram/disconnect', async (req) => {
    const me = await requireSuper(req);
    const id = String(((req.body || {}) as any).id || '');
    let apps: string[];
    try { apps = await disconnectPerson(id); } catch (e: any) { throw new HttpError(400, e.message); }
    await audit(me.username, 'telegram.disconnect', { detail: { person: id.slice(id.indexOf(':') + 1), apps } });
    return { ...reportsPage(me), disconnected: apps };
  });

  /* Domestic Marketing's and Container Tracker's own bots, set here only. */
  const appBotId = (v: unknown): AppBot => {
    const id = String(v || '');
    if (id !== 'marketing' && id !== 'tracker') throw new HttpError(400, 'There is no app called "' + id + '".');
    return id;
  };
  app.put('/api/admin/telegram/app-bot/:app', async (req) => {
    const me = await requireSuper(req);
    const id = appBotId((req.params as any).app);
    try { await setAppBot(id, String(((req.body || {}) as any).token || '')); } catch (e: any) { throw new HttpError(400, e.message); }
    await audit(me.username, 'telegram.appbot', { detail: { app: id, bot: appBotStatus(id).username } });
    return reportsPage(me);
  });
  app.delete('/api/admin/telegram/app-bot/:app', async (req) => {
    const me = await requireSuper(req);
    const id = appBotId((req.params as any).app);
    await clearAppBot(id); await forgetPause(id);
    await audit(me.username, 'telegram.appbot', { detail: { app: id, removed: true } });
    return reportsPage(me);
  });

  /* The Store app's two bots: its alerts, and the quotations sent for approval. Set here only. */
  const storeBotKind = (v: unknown): StoreTg.BotKind => {
    const id = String(v || '');
    if (id !== 'store' && id !== 'quote') throw new HttpError(400, 'There is no bot called "' + id + '".');
    return id;
  };
  /* The Store keeps its own log of everything, bots included. */
  const storeBotLog = async (me: Admin, kind: StoreTg.BotKind, removed: boolean) => {
    try {
      await pool.query("INSERT INTO st_log(person_id, actor, action, entity, entity_id, ref) VALUES (NULL,$1,$2,'bot',$3,$4)",
        [me.username, removed ? 'bot.remove' : 'bot.set', kind, kind === 'quote' ? 'store quotations bot' : 'store bot']);
    } catch { /* the store module is not there yet */ }
  };
  app.put('/api/admin/telegram/store-bot/:kind', async (req) => {
    const me = await requireSuper(req);
    const kind = storeBotKind((req.params as any).kind);
    try { await StoreTg.setBot(String(((req.body || {}) as any).token || ''), kind); } catch (e: any) { throw new HttpError(400, String((e && e.message) || e)); }
    await audit(me.username, 'telegram.storebot', { detail: { bot: kind, username: StoreTg.botPublic(kind).username } });
    await storeBotLog(me, kind, false);
    return reportsPage(me);
  });
  app.delete('/api/admin/telegram/store-bot/:kind', async (req) => {
    const me = await requireSuper(req);
    const kind = storeBotKind((req.params as any).kind);
    await StoreTg.clearBot(kind); await forgetPause(kind);
    await audit(me.username, 'telegram.storebot', { detail: { bot: kind, removed: true } });
    await storeBotLog(me, kind, true);
    return reportsPage(me);
  });

  app.delete('/api/admin/reports/bot', async (req) => {
    const me = await requireSuper(req);
    await clearReportsBot(); await forgetPause('reports');
    await audit(me.username, 'reports.bot', { detail: { set: false } });
    return reportsPage(me);
  });

  /* The help chatbot (DeepSeek) on its own Telegram bot. The DeepSeek key and
     the bot token are write-only: an empty box keeps the saved one. */
  app.put('/api/admin/assistant', async (req) => {
    const me = await requireSuper(req);
    const b = ((req.body || {}) as any).settings || {};
    try { await aiSave(b); } catch (e: any) { throw new HttpError(400, e.message); }
    const a = aiPublic();
    await audit(me.username, 'assistant.config', { detail: { on: a.on, model: a.model, bot: a.botUsername, hourly: a.hourly,
      keyChanged: !!(b.apiKey && String(b.apiKey).trim()) } });
    return reportsPage(me);
  });

  /* Reports put on a clock from the chatbot: switch one off or on, send it now, or remove it. */
  app.post('/api/admin/reports/custom', async (req) => {
    const me = await requireSuper(req);
    const b = (req.body || {}) as any;
    const id = String(b.id || ''), action = String(b.action || '');
    const s = schedules().find((x) => x.id === id);
    if (!s) throw new HttpError(404, 'That scheduled report is no longer there.');
    if (action === 'send') {
      const e = await sendSchedule(s);
      await audit(me.username, 'reports.custom.send', { detail: { name: s.name, to: e.to, ok: e.ok, note: e.note } });
      if (!e.ok) throw new HttpError(400, 'Not sent: ' + (e.note || 'nobody to send it to') + '.');
      return { ...reportsPage(me), sent: e };
    }
    if (action !== 'on' && action !== 'off' && action !== 'remove') throw new HttpError(400, 'There is no action "' + action + '".');
    try { await adminSchedule(id, action); } catch (e: any) { throw new HttpError(400, e.message); }
    await audit(me.username, 'reports.custom.' + action, { detail: { name: s.name } });
    return reportsPage(me);
  });

  /* The PDF itself, for a look before (or instead of) sending. */
  app.get('/api/admin/reports/pdf', async (req, reply) => {
    await requireSuper(req);
    const q = (req.query || {}) as any;
    const kind = kindOf(q.kind);
    const day = isDay(q.day) ? String(q.day) : addDays(currentShiftDay(), -1);
    const b = await commit(() => buildReport(kind, day));
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Disposition', 'inline; filename="' + b.filename + '"');
    reply.header('Cache-Control', 'no-store');
    return reply.send(b.pdf);
  });

  app.post('/api/admin/reports/send', async (req) => {
    const me = await requireSuper(req);
    const b = (req.body || {}) as any;
    const kind = kindOf(b.kind);
    const day = isDay(b.day) ? String(b.day) : addDays(currentShiftDay(), -1);
    const e = await deliver(kind, day, me.username);
    await audit(me.username, 'reports.send', { detail: { kind, day, to: e.to, ok: e.ok, note: e.note } });
    if (!e.ok) throw new HttpError(400, 'Not sent: ' + (e.note || 'nobody to send it to') + '.');
    return { ok: true, sent: e, page: reportsPage(me) };
  });

  /* ---------------------------------------------------- store settings */
  /* The Store app's rules, plant sections and self-check. They are the
     Store's own functions, run as the person signed in here. */
  /* A refusal by the Store, said as it is; its tables missing (a database not yet migrated) said in words. */
  const storeRefusal = (e: any): unknown => e instanceof StockError ? new HttpError(e.status, e.message)
    : e && e.code === '42P01' ? new HttpError(400, 'The Store app has no data on this server yet.') : e;
  const storeWho = async (me: Admin): Promise<StoreWho> => {
    let who: StoreWho | null = null;
    try { who = await whoByUsername(me.username); } catch (e: any) { throw storeRefusal(e); }
    if (!who) throw new HttpError(400, 'This account has no Store access.');
    return who;
  };
  const storeDo = async <T>(work: (c: StoreDb) => Promise<T>): Promise<T> => {
    try { return await storeTx(work); } catch (e: any) { throw storeRefusal(e); }
  };
  const storeSettingsPage = (who: StoreWho) => storeDo(async (c) => ({
    ok: true, ...(await storeGetSettings(c, who)), health: await storeHealth(c, who),
    sections: await storeAll<{ id: number; name: string; active: boolean }>(c, 'SELECT id, name, active FROM st_sections ORDER BY name')
  }));
  app.get('/api/admin/store/settings', async (req) => storeSettingsPage(await storeWho(await requireSuper(req))));

  app.put('/api/admin/store/settings', async (req) => {
    const me = await requireSuper(req);
    const who = await storeWho(me);
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const { values: was } = await storeDo((c) => storeGetSettings(c, who));
    await storeDo((c) => storeSaveSettings(c, who, b));
    const page = await storeSettingsPage(who);
    const changed = Object.fromEntries(Object.keys(page.values).filter((k) => page.values[k] !== was[k]).map((k) => [k, { was: was[k], now: page.values[k] }]));
    if (Object.keys(changed).length) {
      refreshSheetsSoon();                           // the Store workbook in Raw data follows
      await audit(me.username, 'store.settings', { detail: { rules: changed } });
    }
    return page;
  });

  app.post('/api/admin/store/sections', async (req) => {
    const me = await requireSuper(req);
    const who = await storeWho(me);
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
    const saved = await storeDo((c) => storeSaveSection(c, who, { id: b.id, name: b.name, active: b.active }));
    refreshSheetsSoon();                             // the Store workbook in Raw data follows
    await audit(me.username, 'store.settings', { detail: { section: saved.name, ...(b.id ? { changed: true, active: saved.active } : { added: true }) } });
    return storeSettingsPage(who);
  });

  app.get('/api/admin/export', async (req, reply) => {
    await requireSuper(req);
    const bookId = String(((req.query || {}) as any).book || 'newbase');
    const book = new ExcelJS.Workbook();
    const used = new Set<string>();
    for (const tab of wb.tabsOf(bookId).sort((a, b) => a.position - b.position)) {
      const t = wb.tab(tab.name, bookId)!;
      let name = t.name.replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31) || 'Sheet';
      while (used.has(name.toLowerCase())) name = name.slice(0, 28) + ' ' + (used.size + 1);
      used.add(name.toLowerCase());
      const ws = book.addWorksheet(name, {
        state: t.hidden ? 'hidden' : 'visible',
        views: t.frozenRows || t.frozenCols ? [{ state: 'frozen', ySplit: t.frozenRows, xSplit: t.frozenCols }] : []
      });
      for (let r = 1; r <= t.lastRow(); r++) {
        const src = t.rows[r - 1];
        if (!src) continue;
        for (let c = 1; c <= src.length; c++) {
          const v = src[c - 1];
          if (isEmpty(v)) continue;
          const cell = ws.getCell(r, c);
          if (v instanceof Date) {
            /* Written as the same wall-clock reading, which is what a sheet stores. */
            cell.value = isTimeOnly(v)
              ? new Date(Date.UTC(1899, 11, 30, v.getHours(), v.getMinutes(), v.getSeconds()))
              : new Date(Date.UTC(v.getFullYear(), v.getMonth(), v.getDate(), v.getHours(), v.getMinutes(), v.getSeconds(), v.getMilliseconds()));
            const clock = v.getHours() || v.getMinutes() || v.getSeconds();
            cell.numFmt = (t.format(r, c) || (isTimeOnly(v) ? (v.getSeconds() ? 'HH:mm:ss' : 'HH:mm') : clock ? 'dd/MM/yyyy HH:mm:ss' : 'dd/MM/yyyy')).replace(/M/g, 'm').replace(/H/g, 'h').replace(/hh:mm/g, 'hh:mm');
          } else {
            cell.value = v as any;
            const f = t.format(r, c);
            if (f && f !== 'General' && (typeof v === 'number' || f === '@')) cell.numFmt = f;
          }
        }
      }
      /* What a restore needs beyond the values: text columns and header colours. */
      for (const c of Object.keys(t.colFmt)) if (t.colFmt[+c] === '@') ws.getColumn(+c).numFmt = '@';
      for (const c of Object.keys(t.headerBg)) {
        const bg = String(t.headerBg[+c] || '');
        if (/^#[0-9a-f]{6}$/i.test(bg)) ws.getCell(1, +c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + bg.slice(1).toUpperCase() } };
      }
    }
    const buf = await book.xlsx.writeBuffer();
    const d = new Date();
    const stamp = d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2);
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', 'attachment; filename="' + (bookId === 'newbase' ? 'levanto-data' : bookId) + '-' + stamp + '.xlsx"');
    return Buffer.from(buf as ArrayBuffer);
  });

  /* A complete copy: every workbook with its layout and styling, the users
     and their (hashed) passwords, every setting, the change log. */
  app.get('/api/admin/backup', async (req, reply) => {
    const me = await requireSuper(req);
    const dump: any = await wb.dump();
    /* The Store app's records ride along as a copy to keep. A restore here never puts them back (see stock/control.ts). */
    try { dump.store = await storeTx(storeArchive); } catch { /* the store module is not there yet */ }
    const buf = await gzip(Buffer.from(JSON.stringify(dump), 'utf8'));
    const d = new Date();
    const two = (n: number) => ('0' + n).slice(-2);
    const stamp = d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + '-' + two(d.getHours()) + two(d.getMinutes());
    await audit(me.username, 'backup', { detail: { tabs: dump.tabs.length, bytes: buf.length } });
    reply.header('Content-Type', 'application/gzip').header('Cache-Control', 'no-store')
      .header('Content-Disposition', 'attachment; filename="levanto-full-' + stamp + '.lvbak"');
    return buf;
  });

  app.post('/api/admin/restore', async (req) => {
    const me = await requireSuper(req);
    const file = await (req as any).file();
    if (!file) throw new HttpError(400, 'Choose a full backup file (.lvbak).');
    const packed = await file.toBuffer();
    let dump: any;
    try { dump = JSON.parse((await gunzip(packed, { maxOutputLength: 1024 * 1024 * 1024 })).toString('utf8')); }
    catch { throw new HttpError(400, 'That file could not be read. It must be a full backup (.lvbak) downloaded from this page.'); }
    let done: { tabs: number; rows: number };
    try { done = await wb.restoreDump(dump); }
    catch (e: any) { throw new HttpError(400, String((e && e.message) || e)); }
    await commit(() => ensureBundleColumns());
    installComputed(wb);
    refreshAll(wb);
    rt.cache.clearData();
    for (const a of apps) a.cache.clearData();
    bridge.reloadAll();
    try { if (rt.has('noteFullChange_')) await run('noteFullChange_', []); } catch { /* next rebuild catches up */ }
    for (const a of apps) if (a.installed && a.has('reloadAll_') && wb.tabsOf(a.id).length) { try { await runApp(a, 'reloadAll_', []); } catch { /* it reloads on next use */ } }
    await audit(me.username, 'restore', { detail: { file: file.filename, madeAt: dump.madeAt, ...done } });
    return { ok: true, madeAt: dump.madeAt, ...done };
  });

  app.post('/api/admin/reload', async (req) => {
    const me = await requireSuper(req);
    await wb.reload();
    refreshAll(wb);
    rt.cache.clearData();
    bridge.reloadAll();
    await audit(me.username, 'reload');
    return { ok: true, tabs: wb.tabs.length };
  });
}
