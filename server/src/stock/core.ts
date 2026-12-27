/**
 * The store module's ground floor: transactions, who is asking and what they
 * may do, the change log, notifications, flags, readable numbers, settings.
 *
 * Unlike the rest of the app, the store keeps its data in ordinary database
 * tables (st_*, see migrations/004 onwards) and every action is one database
 * transaction. People are still the production users on the "App Users" tab:
 * the store adds roles of its own on top (st_person_roles).
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { pool } from '../db.js';
import { rt, wb } from '../app.js';
import { isSuper } from '../super.js';
import { isRevoked } from '../revoke.js';

export type Db = pg.PoolClient;

/** An answer the person should see as it is: what went wrong and what to do. */
export class StockError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const need = (ok: unknown, message: string, status = 400): void => { if (!ok) throw new StockError(status, message); };

/** Run work in one transaction: all of it happens, or none of it. */
export async function tx<T>(work: (c: Db) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await work(c);
    await c.query('COMMIT');
    return out;
  } catch (e: any) {
    try { await c.query('ROLLBACK'); } catch { /* connection gone */ }
    throw friendly(e);
  } finally { c.release(); }
}

/** A refusal by the database's own rules, said in words. */
function friendly(e: any): any {
  if (e instanceof StockError || !e || !e.code) return e;
  const con = String(e.constraint || '');
  if (e.code === '23514' && /st_stock/.test(con + ' ' + String(e.table || ''))) {
    return new StockError(409, /reserved/.test(con) ? 'That stock is reserved for a breakdown and cannot be given out.' : 'There is not enough stock for that.');
  }
  if (e.code === '23505') return new StockError(409, 'That already exists.');
  if (e.code === '23514' || e.code === '23502' || e.code === '23503') return new StockError(400, 'That cannot be saved as it is.' + (con ? ' (' + con + ')' : ''));
  if (e.code === 'P0001' && /^st: /.test(String(e.message))) return new StockError(409, 'That record cannot be changed.');
  return e;
}

export const one = async <T = any>(c: Db | pg.Pool, text: string, params: unknown[] = []): Promise<T | null> => ((await c.query(text, params)).rows[0] as T) || null;
export const all = async <T = any>(c: Db | pg.Pool, text: string, params: unknown[] = []): Promise<T[]> => (await c.query(text, params)).rows as T[];

/** A quantity as a number with at most three decimals; throws if it is not one. */
export function qty(v: unknown, what = 'Quantity', allowZero = false): number {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').trim());
  need(isFinite(n) && String(v ?? '').trim() !== '', what + ' must be a number.');
  need(allowZero ? n >= 0 : n > 0, what + (allowZero ? ' cannot be below zero.' : ' must be more than zero.'));
  need(n <= 1e9, what + ' is too large.');
  return Math.round(n * 1000) / 1000;
}
export const num = (v: unknown): number => Number(v) || 0;
export const text = (v: unknown, max = 500): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const int = (v: unknown): number => { const n = parseInt(String(v ?? ''), 10); need(isFinite(n), 'A number is missing.'); return n; };

/* ------------------------------------------------------------- people -- */

export const ROLES = ['indent', 'maintenance', 'store', 'store_manager', 'purchase', 'guard', 'approver'] as const;
export type Role = typeof ROLES[number];
export const ROLE_LABEL: Record<Role, string> = {
  indent: 'Can raise green slips', maintenance: 'Maintenance person', store: 'Store person', store_manager: 'Store manager',
  purchase: 'Purchase person', guard: 'Guard', approver: 'Receives quotations'
};
/* Separation of duties: roles one person may not hold together. */
export const CLASH: [Role, Role][] = [
  ['store', 'store_manager'], ['store', 'purchase'], ['store', 'guard'], ['purchase', 'guard'], ['store', 'approver'], ['purchase', 'approver']
];

export interface ProdUser { username: string; display: string; role: string; active: boolean; chatId: string }

/** Everyone on the "App Users" tab, read straight from the store. */
export function prodUsers(): ProdUser[] {
  const t = wb.tab(String((rt.global('FORMS_CFG') || {}).USERS_TAB || 'App Users'));
  if (!t) return [];
  const col: Record<string, number> = {};
  for (let c = 1; c <= t.lastCol(); c++) { const h = String(t.get(1, c) ?? '').trim(); if (h && !col[h]) col[h] = c; }
  const out: ProdUser[] = [];
  for (let r = 2; r <= t.lastRow(); r++) {
    const username = String(t.get(r, 1) ?? '').trim();
    if (!username) continue;
    const cell = (h: string) => (col[h] ? String(t.get(r, col[h]) ?? '').trim() : '');
    const role = cell('Role').toLowerCase();
    out.push({
      username, display: String(t.get(r, 2) ?? '').trim() || username,
      role: role === 'admin' || role === 'supervisor' ? role : 'operator',
      active: String(t.get(r, 6) ?? '').trim().toUpperCase() !== 'NO', chatId: cell('Telegram Chat ID')
    });
  }
  return out;
}
export function prodUser(username: string): ProdUser | null {
  const u = String(username || '').trim().toLowerCase();
  return prodUsers().find((x) => x.username.toLowerCase() === u) || null;
}

export interface Who {
  id: number; username: string; name: string;
  /** The top level: may do and see everything. Never named to anyone else. */
  control: boolean;
  admin: boolean; supervisor: boolean;
  roles: Set<Role>;
}

/** The person's permanent number in the store module, made the first time they are seen. */
export async function personId(c: Db | pg.Pool, username: string, name?: string): Promise<number> {
  const u = String(username).trim().toLowerCase();
  const have = await one<{ id: number; name: string }>(c, 'SELECT id, name FROM st_people WHERE username = $1', [u]);
  if (have && (!name || have.name === name)) return have.id;
  const r = await one<{ id: number }>(c,
    `INSERT INTO st_people(username, name) VALUES ($1, $2)
     ON CONFLICT (username) DO UPDATE SET name = CASE WHEN $3 THEN EXCLUDED.name ELSE st_people.name END RETURNING id`,
    [u, name || u, !!name]);
  return r!.id;
}

async function whoOf(c: Db | pg.Pool, p: ProdUser): Promise<Who> {
  const id = await personId(c, p.username, p.display);
  const rows = await all<{ role: Role }>(c, 'SELECT role FROM st_person_roles WHERE person_id = $1', [id]);
  return {
    id, username: p.username, name: p.display, control: isSuper(p.username), admin: p.role === 'admin', supervisor: p.role === 'supervisor',
    roles: new Set(rows.map((r) => r.role))
  };
}

/** The store's view of an (active) production user, or null. */
export async function whoByUsername(username: string): Promise<Who | null> {
  const p = prodUser(username);
  return p && p.active ? whoOf(pool, p) : null;
}

/** May this person do the work of this role? The top level may do all of it. */
export function may(who: Who, role: Role | 'control' | 'any'): boolean {
  if (who.control) return true;
  if (role === 'control') return false;
  if (role === 'any') return who.supervisor || who.roles.size > 0;
  if (role === 'indent') return who.supervisor || who.roles.has('indent');
  if (role === 'approver') return who.admin && who.roles.has('approver');
  return who.roles.has(role);
}
export function must(who: Who, ...roles: (Role | 'control' | 'any')[]): void {
  if (!roles.some((r) => may(who, r))) throw new StockError(403, 'You do not have access to this.');
}

/** Has this (active) production user any reason to open the store app? */
export async function storeAccess(username: string): Promise<boolean> {
  const p = prodUser(username);
  if (!p || !p.active) return false;
  return may(await whoOf(pool, p), 'any');
}

/* ----------------------------------------------------------- sign-ins -- */

const SESSION_DAYS = Math.max(1, Number(process.env.SESSION_DAYS) || 30);
const hashToken = (t: string) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** A store sign-in for someone who has just proved who they are. Null if they have no store access. */
export async function issueSession(username: string): Promise<string | null> {
  if (!(await storeAccess(username))) return null;
  const token = crypto.randomBytes(30).toString('base64url');
  const id = await personId(pool, username);
  await pool.query(`INSERT INTO st_sessions(token_hash, person_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`, [hashToken(token), id, SESSION_DAYS]);
  return token;
}

/** Who holds this sign-in, if it is still good. */
export async function sessionWho(token: string): Promise<Who | null> {
  if (!token || token.length > 200) return null;
  const s = await one<{ person_id: number; username: string; created_at: Date; expires_at: Date }>(pool,
    `SELECT s.person_id, p.username, s.created_at, s.expires_at FROM st_sessions s JOIN st_people p ON p.id = s.person_id
      WHERE s.token_hash = $1 AND s.ended_at IS NULL AND s.expires_at > now()`, [hashToken(token)]);
  if (!s) return null;
  const p = prodUser(s.username);
  /* Switched off, or their password or access changed since: the sign-in is over. */
  if (!p || !p.active || isRevoked(p.username, s.created_at.getTime())) {
    await pool.query('UPDATE st_sessions SET ended_at = now() WHERE token_hash = $1', [hashToken(token)]);
    return null;
  }
  const who = await whoOf(pool, p);
  if (!may(who, 'any')) return null;
  /* Good for as long as it is used. */
  if (s.expires_at.getTime() - Date.now() < (SESSION_DAYS - 1) * 864e5) {
    await pool.query(`UPDATE st_sessions SET expires_at = now() + make_interval(days => $2) WHERE token_hash = $1`, [hashToken(token), SESSION_DAYS]);
  }
  return who;
}
export async function endSession(token: string): Promise<void> {
  await pool.query('UPDATE st_sessions SET ended_at = now() WHERE token_hash = $1 AND ended_at IS NULL', [hashToken(token)]);
}
export async function endSessionsOf(username: string): Promise<void> {
  await pool.query(`UPDATE st_sessions s SET ended_at = now() FROM st_people p WHERE p.id = s.person_id AND p.username = $1 AND s.ended_at IS NULL`, [String(username).toLowerCase()]);
}

/* ---------------------------------------------- roles, as an admin act -- */

export interface PersonRoles { username: string; roles: Role[] }
export async function rolesOf(username: string): Promise<Role[]> {
  return (await all<{ role: Role }>(pool,
    `SELECT r.role FROM st_person_roles r JOIN st_people p ON p.id = r.person_id WHERE p.username = $1 ORDER BY r.role`, [String(username).trim().toLowerCase()])).map((r) => r.role);
}
export async function allRoles(): Promise<Record<string, Role[]>> {
  const out: Record<string, Role[]> = {};
  for (const r of await all<{ username: string; role: Role }>(pool,
    'SELECT p.username, r.role FROM st_person_roles r JOIN st_people p ON p.id = r.person_id ORDER BY r.role')) (out[r.username] = out[r.username] || []).push(r.role);
  return out;
}
/** The store roles asked for, checked: none that clash, and quotations only to an administrator. Throws with the reason. */
export function checkRoles(roles: unknown, prodRole: string): Role[] {
  const want = [...new Set((Array.isArray(roles) ? roles : []).map(String))].filter((r): r is Role => (ROLES as readonly string[]).includes(r));
  for (const [a, b] of CLASH) {
    need(!(want.includes(a) && want.includes(b)), '"' + ROLE_LABEL[a] + '" and "' + ROLE_LABEL[b] + '" cannot be the same person: one checks the other\'s work.');
  }
  need(!want.includes('approver') || prodRole === 'admin', 'Only an administrator can receive quotations.');
  return want;
}

/** Set someone's store roles. `by` is the administrator doing it. Returns what changed. */
export async function setRoles(by: string, username: string, roles: unknown): Promise<{ added: Role[]; removed: Role[] }> {
  const p = prodUser(username);
  need(p, 'No user called "' + username + '".', 404);
  const want = checkRoles(roles, p!.role);
  return tx(async (c) => {
    const id = await personId(c, p!.username, p!.display), byId = await personId(c, by);
    const have = (await all<{ role: Role }>(c, 'SELECT role FROM st_person_roles WHERE person_id = $1 FOR UPDATE', [id])).map((r) => r.role);
    const added = want.filter((r) => !have.includes(r)), removed = have.filter((r) => !want.includes(r));
    for (const r of added) await c.query('INSERT INTO st_person_roles(person_id, role, granted_by) VALUES ($1,$2,$3)', [id, r, byId]);
    if (removed.length) await c.query('DELETE FROM st_person_roles WHERE person_id = $1 AND role = ANY($2::text[])', [id, removed]);
    if (added.length || removed.length) {
      await c.query(`INSERT INTO st_log(person_id, actor, action, entity, entity_id, ref, old_val, new_val) VALUES ($1,$2,'roles.set','person',$3,$4,$5,$6)`,
        [byId, by, String(id), p!.username, JSON.stringify(have.sort()), JSON.stringify(want.sort())]);
    }
    return { added, removed };
  });
}

/** Has this person done anything in the store that carries their name? */
export async function hasHistory(username: string): Promise<boolean> {
  return !!(await one(pool, `SELECT 1 FROM st_log l JOIN st_people p ON p.id = l.person_id WHERE p.username = $1 LIMIT 1`, [String(username).trim().toLowerCase()]));
}

/* ---------------------------------------------------------------- log -- */

export async function log(c: Db, who: Who | null, action: string, entity: string, entityId: unknown, ref: string,
  oldVal?: unknown, newVal?: unknown, note?: string): Promise<void> {
  await c.query(
    `INSERT INTO st_log(person_id, actor, action, entity, entity_id, ref, old_val, new_val, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [who ? who.id : null, who ? who.name : 'system', action, entity, String(entityId ?? ''), ref || '',
     oldVal === undefined ? null : JSON.stringify(oldVal), newVal === undefined ? null : JSON.stringify(newVal), note || null]);
}

/* ------------------------------------------------------------ numbers -- */

/** The next readable number of a kind: GS-000041. */
export async function nextCode(c: Db, kind: string): Promise<string> {
  const r = await one<{ n: string }>(c,
    `INSERT INTO st_counters(kind, n) VALUES ($1, 1) ON CONFLICT (kind) DO UPDATE SET n = st_counters.n + 1 RETURNING n`, [kind]);
  return kind + '-' + String(r!.n).padStart(6, '0');
}

/* ----------------------------------------------------------- settings -- */

export const DEFAULTS = {
  /** Hours before an issue nobody confirmed is flagged. */
  confirmHours: 24,
  /** Days a fulfilled indent stays open for returns. */
  returnDays: 5,
  /** Hours before a gate entry with no receipt is flagged. */
  gateHours: 24,
  /** Usage alerts: this many times the normal week... */
  usageFactor: 2,
  /** ...worked out over this many earlier weeks... */
  usageWeeks: 8,
  /** ...and at least this much above it. */
  usageMin: 5,
  /** Items picked for each spot check. */
  spotItems: 5,
  /** Day of the month the audit opens. */
  auditDay: 15
};
export type Settings = typeof DEFAULTS;
export async function settings(c: Db | pg.Pool = pool): Promise<Settings> {
  const out: any = { ...DEFAULTS };
  for (const r of await all<{ key: string; value: any }>(c, 'SELECT key, value FROM st_settings')) if (r.key in DEFAULTS && typeof r.value === 'number') out[r.key] = r.value;
  return out;
}
export async function getSetting<T = any>(c: Db | pg.Pool, key: string, dflt: T): Promise<T> {
  const r = await one<{ value: T }>(c, 'SELECT value FROM st_settings WHERE key = $1', [key]);
  return r ? r.value : dflt;
}
export async function putSetting(c: Db, who: Who | null, key: string, value: unknown): Promise<void> {
  const old = await one<{ value: unknown }>(c, 'SELECT value FROM st_settings WHERE key = $1', [key]);
  await c.query(`INSERT INTO st_settings(key, value, updated_by) VALUES ($1,$2,$3)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`, [key, JSON.stringify(value), who ? who.id : null]);
  if (who) await log(c, who, 'setting.set', 'setting', key, key, old ? old.value : null, value);
}

/* ------------------------------------------------------ notifications -- */

/** Person numbers of everyone who holds a store role and can still sign in. */
export async function peopleWith(c: Db | pg.Pool, role: Role): Promise<number[]> {
  const active = new Set(prodUsers().filter((u) => u.active && (role !== 'approver' || u.role === 'admin')).map((u) => u.username.toLowerCase()));
  return (await all<{ id: number; username: string }>(c,
    'SELECT p.id, p.username FROM st_person_roles r JOIN st_people p ON p.id = r.person_id WHERE r.role = $1', [role]))
    .filter((p) => active.has(p.username)).map((p) => p.id);
}
/** The top level's person numbers. */
export async function controlIds(c: Db | pg.Pool): Promise<number[]> {
  const out: number[] = [];
  for (const u of prodUsers()) if (u.active && u.role === 'admin' && isSuper(u.username)) out.push(await personId(c, u.username, u.display));
  return out;
}

const esc = (s: string) => String(s).replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));

/** The store's own Telegram bot, '' when none is set. */
export function botToken(): string {
  try { return String(JSON.parse(wb.kvGet('store', 'bot') || '{}').token || ''); } catch { return ''; }
}

/** The bot quotations go out from for approval, '' when none is set (they then go out from the store's own bot). */
export function quoteBotToken(): string {
  try { return String(JSON.parse(wb.kvGet('store', 'quoteBot') || '{}').token || ''); } catch { return ''; }
}

/**
 * Tell people something needs them: a line in their in-app list, and the same
 * on Telegram for those who have connected it (sent in the background).
 */
export async function notify(c: Db, to: number[], title: string, body = '', link = '', opts: { telegram?: boolean } = {}): Promise<void> {
  const ids = [...new Set(to)].filter((n) => n > 0);
  if (!ids.length) return;
  await c.query(
    `INSERT INTO st_notifications(person_id, title, body, link) SELECT x, $2, $3, $4 FROM unnest($1::int[]) AS x`, [ids, title.slice(0, 200), body.slice(0, 1000), link]);
  if (opts.telegram === false || !botToken()) return;
  const names = await all<{ username: string }>(c, 'SELECT username FROM st_people WHERE id = ANY($1::int[])', [ids]);
  const byName = new Map(prodUsers().map((u) => [u.username.toLowerCase(), u]));
  for (const n of names) {
    const u = byName.get(n.username);
    if (!u || !u.active || !u.chatId) continue;
    await c.query(`INSERT INTO st_outbox(chat_id, payload, note) VALUES ($1, $2, 'notify')`,
      [u.chatId, JSON.stringify({ text: '<b>' + esc(title) + '</b>' + (body ? '\n' + esc(body) : ''), parse_mode: 'HTML', disable_web_page_preview: true })]);
  }
}

/* -------------------------------------------------------------- flags -- */

export type FlagKind = 'gate_mismatch' | 'gate_no_receipt' | 'receipt_no_gate' | 'price_up' | 'usage' | 'invoice_missing' | 'unconfirmed' | 'dispute'
  | 'scrap' | 'spot_check' | 'stock_check' | 'override' | 'log_chain';

/** Raise something for the top level to look into. With `dedupe`, the same thing is raised once. */
export async function flag(c: Db, kind: FlagKind, title: string, detail: unknown, entity = '', entityId: unknown = '', ref = '', dedupe?: string): Promise<boolean> {
  const r = await c.query(
    `INSERT INTO st_flags(kind, title, detail, entity, entity_id, ref, dedupe) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (dedupe) DO NOTHING RETURNING id`,
    [kind, title.slice(0, 300), JSON.stringify(detail ?? {}), entity, String(entityId ?? ''), ref, dedupe || null]);
  if (!r.rowCount) return false;
  await notify(c, await controlIds(c), title, '', '#/flags/' + r.rows[0].id);
  return true;
}

/**
 * Separation of duties: the person doing this step must not be the one who
 * did the step before it. The top level may, and each time it is recorded.
 */
export async function separate(c: Db, who: Who, earlier: number | null | undefined, message: string, ref: string): Promise<void> {
  if (!earlier || earlier !== who.id) return;
  if (!who.control) throw new StockError(403, message);
  await log(c, who, 'override', 'separation', ref, ref, undefined, { rule: message });
  await c.query(`INSERT INTO st_flags(kind, title, detail, ref) VALUES ('override', $1, $2, $3)`,
    ['Two steps in a row by ' + who.name + ' on ' + ref, JSON.stringify({ rule: message }), ref]);
}
