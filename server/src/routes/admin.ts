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
import { rt, wb, run, commit, bridge, apps, runApp } from '../app.js';
import { refreshAll, installComputed } from '../store/computed.js';

const gzip = promisify(zlib.gzip) as (b: Buffer) => Promise<Buffer>;
const gunzip = promisify(zlib.gunzip) as (b: Buffer, o?: zlib.ZlibOptions) => Promise<Buffer>;
import { editValue, formatDate, isEmpty, isTimeOnly } from '../store/values.js';
import { Tab } from '../store/workbook.js';
import { readXlsx } from '../importer/xlsx.js';
import { listTriggers } from '../gas/services.js';
import { isSuper, isNamedSuper, superColumn, SUPER_HEADER } from '../super.js';
import { mktUsers, mktUser, mktSave, mktSignOut, mktRoles, marketingReady, type MktUser } from '../people.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { revokeAll } from '../revoke.js';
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

/** Raw data, import and backup: super admins only. */
async function requireSuper(req: FastifyRequest): Promise<Admin> {
  const me = await requireAdmin(req);
  if (!me.super) throw new HttpError(403, 'Only a super admin can do this.');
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
 * Everyone, across every app: production users with their marketing access
 * (if any) beside them, then the people who only have a marketing account.
 */
function listPeople() {
  const mk = mktUsers();
  const byName = new Map<string, MktUser>(mk.map((m) => [m.username.toLowerCase(), m]));
  const seen = new Set<string>();
  const out: any[] = listUsers().map((u) => {
    seen.add(u.username.toLowerCase());
    return { ...u, prod: true, mkt: byName.get(u.username.toLowerCase()) || null };
  });
  for (const m of mk) {
    if (seen.has(m.username.toLowerCase())) continue;
    out.push({
      row: 0, username: m.username, display: m.name || m.username, assigned: '', all: false, forms: [],
      active: m.active, hasPassword: true, lastLogin: '', role: '', telegramLinked: false,
      super: false, superFixed: false, guarded: isNamedSuper(m.username), prod: false, mkt: m
    });
  }
  return out;
}

/** Everything that could refuse the Marketing part of a user form — checked before anything is saved. */
function checkMarketing(username: string, hasProd: boolean, m: any): void {
  if (!m || typeof m !== 'object') return;
  if (!marketingReady()) throw new HttpError(400, 'Domestic Marketing has no data yet. Import its workbook first (Import & backup).');
  if (m.access === false) return;
  const cur = mktUser(username);
  if (cur && hasProd && !cur.linked && m.link !== true) {
    throw new HttpError(409, 'A separate Marketing account called "' + cur.username + '" already exists (' + (cur.name || 'no name') +
      '). Tick "This is the same person" to join the two, or leave Marketing access off.');
  }
  const role = String(m.role || (cur && cur.role) || '');
  if (!mktRoles()[role]) throw new HttpError(400, 'Pick a role for Marketing.');
}

/** Apply the Marketing part of a user form. `hasProd`: the person also has a production account. */
async function applyMarketing(username: string, display: string, hasProd: boolean, m: any, password?: string): Promise<string | null> {
  if (!m || typeof m !== 'object') return null;
  checkMarketing(username, hasProd, m);
  const cur = mktUser(username);
  if (m.access === false) {
    /* A separate account that only shares the name is someone else's: leave it alone. */
    if (cur && cur.active && (cur.linked || !hasProd)) { await mktSave({ username, active: false }); return 'access removed'; }
    return null;
  }
  const link = hasProd ? true : undefined;
  await mktSave({
    username, name: display || undefined, role: String(m.role || (cur && cur.role) || ''), mobile: m.mobile, areas: m.areas,
    active: true, link, password: hasProd ? undefined : password
  });
  return (cur ? '' : 'access given, ') + 'role ' + String(m.role || (cur && cur.role));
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

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((err: any, _req, reply) => {
    const status = err instanceof HttpError ? err.status : (err.statusCode || 500);
    if (status >= 500) app.log.error(err);
    reply.status(status).send({ ok: false, error: status >= 500 && !(err instanceof HttpError) ? 'Something went wrong on the server.' : err.message });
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
    await requireAdmin(req);
    const users = listUsers();
    const log = wb.tab(String(rt.global('FORMS_CFG').LOG_TAB || ''));
    const today = new Date(); today.setHours(0, 0, 0, 0);
    let entriesToday = 0, lastEntry = '';
    if (log) {
      for (let r = log.lastRow(); r >= 2; r--) {
        const ts = log.get(r, 1);
        if (!(ts instanceof Date)) continue;
        if (!lastEntry) lastEntry = log.display(r, 1) + ' — ' + log.display(r, 3) + ' by ' + log.display(r, 2);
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
    await requireAdmin(req);
    return {
      ok: true, users: listPeople(), forms: formCatalog(), roles: rt.global('FORMS_ROLES'),
      marketing: { ready: marketingReady(), roles: mktRoles() }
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
    if (findUserRow(usersTab(), username) || mktUser(username)) throw new HttpError(409, 'There is already a user called "' + username + '".');
    /* That name is a super admin by the server's settings: whoever holds it is one. */
    if (isNamedSuper(username) && !me.super) throw new HttpError(403, 'Only a super admin can create the account "' + username + '".');
    if (b.prod === false) {
      /* Marketing only: an account in that app, with its own password. */
      if (!b.mkt || b.mkt.access === false) throw new HttpError(400, 'Give the person access to at least one app.');
      const what = await applyMarketing(username, String(b.display || '').trim() || username.toUpperCase(), false, b.mkt, password);
      await audit(me.username, 'user.create', { detail: { username, marketing: what } });
      return { ok: true, users: listPeople() };
    }
    const roles: string[] = rt.global('FORMS_ROLES');
    const role = roles.indexOf(String(b.role)) === -1 ? 'operator' : String(b.role);
    const assigned = assignedText(b.forms, b.all);
    if (b.mkt && b.mkt.access) checkMarketing(username, true, b.mkt);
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
      revokeAll(username);                            // nothing issued to an earlier holder of this name survives
    });
    rt.cache.clearData();
    const mk = b.mkt && b.mkt.access ? await applyMarketing(username, String(b.display || '').trim() || username.toUpperCase(), true, b.mkt) : null;
    await audit(me.username, 'user.create', { detail: { username, role, forms: assigned, ...(mk ? { marketing: mk } : {}) } });
    return { ok: true, users: listPeople() };
  });

  app.patch('/api/admin/users/:username', async (req) => {
    const me = await requireAdmin(req);
    const target = String((req.params as any).username || '');
    const b = (req.body || {}) as any;
    const changed: Record<string, unknown> = {};
    if (!findUserRow(usersTab(), target)) {
      /* Someone who only has a marketing account. */
      const m = mktUser(target);
      if (!m) throw new HttpError(404, 'No user called "' + target + '".');
      if (isNamedSuper(m.username) && !me.super) throw new HttpError(403, 'Only a super admin can change the account "' + m.username + '".');
      if (b.display !== undefined && !String(b.display).trim()) throw new HttpError(400, 'The display name cannot be empty.');
      if (b.mkt) checkMarketing(m.username, !!b.grantProd, b.grantProd ? { ...b.mkt, link: true } : b.mkt);
      if (b.grantProd) {
        /* Give them the production side too: from now on one password, set here. */
        const password = checkPassword(b.password);
        const roles: string[] = rt.global('FORMS_ROLES');
        const role = roles.indexOf(String(b.grantProd.role)) === -1 ? 'operator' : String(b.grantProd.role);
        const assigned = assignedText(b.grantProd.forms, b.grantProd.all);
        await commit(() => {
          const t = usersTab();
          const cols = userCols(t);
          const r = t.lastRow() + 1;
          t.set(r, 1, m.username);
          t.set(r, 2, String(b.display || m.name || '').trim() || m.username.toUpperCase());
          t.set(r, 3, assigned);
          t.set(r, 5, strongHash(m.username, password));
          t.set(r, 6, 'YES');
          t.set(r, cols['Role'], role);
          revokeAll(m.username);
        });
        rt.cache.clearData();
        await mktSave({ username: m.username, link: true });
        changed.production = 'access given, role ' + role;
      } else if (b.password) {
        await mktSave({ username: m.username, password: checkPassword(b.password) });
        changed.password = 'changed';
      }
      if (b.display !== undefined && String(b.display).trim() && String(b.display).trim() !== m.name) {
        await mktSave({ username: m.username, name: String(b.display).trim() });
        changed.display = String(b.display).trim();
      }
      const mk = await applyMarketing(m.username, '', !!b.grantProd, b.grantProd && b.mkt ? { ...b.mkt, link: true } : b.mkt);
      if (mk) changed.marketing = mk;
      if (Object.keys(changed).length) await audit(me.username, 'user.update', { detail: { username: target, ...changed } });
      return { ok: true, users: listPeople() };
    }
    let signOut = false;
    if (b.mkt) checkMarketing(target.toLowerCase(), true, b.mkt);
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
      if ((current.super || current.guarded) && !me.super) throw new HttpError(403, 'Only a super admin can change a super admin.');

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
      if (newRole !== current.role) todo.push(() => { t.set(r, cols['Role'], newRole); changed.role = newRole; });
      if (newActive !== current.active) todo.push(() => { t.set(r, 6, newActive ? 'YES' : 'NO'); changed.active = newActive; });
      if (b.password !== undefined && b.password !== '') {
        const fresh = checkPassword(b.password);
        todo.push(() => { t.set(r, 5, strongHash(current.username, fresh)); t.set(r, 4, ''); changed.password = 'changed'; });
      }
      let wantSuper = current.guarded && !current.superFixed;
      if (b.super !== undefined && !!b.super !== current.super) {
        if (!me.super) throw new HttpError(403, 'Only a super admin can make someone a super admin.');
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
    if (signOut) { try { await mktSignOut(target); } catch (e: any) { req.log.warn({ err: String(e && e.message) }, 'marketing sign-out failed'); } }
    try {
      if (b.mkt) {
        const person = listUsers().find((u) => u.username.toLowerCase() === target.toLowerCase());
        const mk = await applyMarketing(target.toLowerCase(), person ? person.display : '', true, b.mkt);
        if (mk) changed.marketing = mk;
      } else if (changed.display) {
        const m = mktUser(target);
        if (m && m.linked) await mktSave({ username: m.username, name: String(changed.display) });
      }
    } finally {
      /* What did change is on record even if the Marketing part was refused. */
      if (Object.keys(changed).length) await audit(me.username, 'user.update', { detail: { username: target, ...changed } });
    }
    return { ok: true, users: listPeople() };
  });

  app.delete('/api/admin/users/:username', async (req) => {
    const me = await requireAdmin(req);
    const target = String((req.params as any).username || '');
    const m = mktUser(target);
    if (!findUserRow(usersTab(), target)) {
      if (!m) throw new HttpError(404, 'No user called "' + target + '".');
      if (isNamedSuper(m.username) && !me.super) throw new HttpError(403, 'Only a super admin can remove the account "' + m.username + '".');
      /* Their visits and orders carry their name, so the record stays; they just cannot sign in. */
      await mktSave({ username: m.username, active: false });
      await audit(me.username, 'user.delete', { detail: { username: target, marketing: 'access removed' } });
      return { ok: true, users: listPeople() };
    }
    await commit(() => {
      const t = usersTab();
      const r = findUserRow(t, target);
      if (target.toLowerCase() === me.username.toLowerCase()) throw new HttpError(400, 'You cannot delete your own account.');
      const u = listUsers().find((x) => x.row === r)!;
      if ((u.super || u.guarded) && !me.super) throw new HttpError(403, 'Only a super admin can delete a super admin.');
      if (u.role === 'admin' && u.active && activeAdmins(u.username) === 0) {
        throw new HttpError(400, 'This is the last administrator.');
      }
      dropSessions(u.username);
      revokeAll(u.username);
      forgetPassword(u.username);
      t.deleteRows(r, 1);
    });
    rt.cache.clearData();
    /* Their own marketing access goes with them; a separate account that only shares the name does not. */
    if (m && m.active && m.linked) await mktSave({ username: m.username, active: false });
    await audit(me.username, 'user.delete', { detail: { username: target } });
    return { ok: true, users: listPeople() };
  });

  app.get('/api/admin/audit', async (req) => {
    await requireAdmin(req);
    const q = (req.query || {}) as any;
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 200, 1), 1000);
    const before = parseInt(q.before, 10);
    const r = await pool.query(
      `SELECT id, at, actor, action, tab, row_no, col_no, old_val, new_val, detail
         FROM audit_log WHERE ($1::bigint IS NULL OR id < $1) ORDER BY id DESC LIMIT $2`,
      [isFinite(before) ? before : null, limit]);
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
    const dump = await wb.dump();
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
