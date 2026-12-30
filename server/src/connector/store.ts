/**
 * Who is connected through the Claude connector.
 *
 * A connection is made when a person signs in on the app's own page and
 * approves it. Claude then holds two keys: one for the data, good for an
 * hour, and one to get the next hour's key. Only a hash of each is kept
 * here, so neither this table nor a copy of the database opens anything.
 *
 * A connection is honoured only while the person behind it is still an
 * active super admin (super.ts) and nothing has signed them out everywhere
 * since (revoke.ts: a new password, a changed role). It is checked on every
 * call, not once at sign-in.
 */
import crypto from 'node:crypto';
import { pool } from '../db.js';
import { isSuper } from '../super.js';
import { isRevoked } from '../revoke.js';
import { LIMITS } from './settings.js';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (bytes: number) => crypto.randomBytes(bytes).toString('base64url');
export const shortId = (prefix: string) => prefix + crypto.randomBytes(6).toString('hex');

export interface Client { client_id: string; name: string; redirect_uris: string[]; document?: boolean }
export interface Session { id: string; username: string; client_id: string; client_name: string; created_at: Date }
export interface Keys { access_token: string; refresh_token: string; expires_in: number }

/* ---------------------------------------------------------- clients -- */

const MAX_CLIENTS = 500;

export async function registerClient(name: string, redirectUris: string[]): Promise<Client> {
  /* Registering is open to anyone who can reach the site, as the protocol
     has it. What nobody signed in with is not kept for long, and there is a
     ceiling, so the table cannot be filled from outside. */
  const idle = `NOT EXISTS (SELECT 1 FROM connector_sessions s WHERE s.client_id = c.client_id AND s.ended_at IS NULL)`;
  await pool.query(`DELETE FROM connector_clients c WHERE ${idle} AND
    ((c.last_used_at IS NULL AND c.created_at < now() - interval '1 day') OR c.last_used_at < now() - interval '90 days')`);
  let n = Number((await pool.query('SELECT count(*)::int AS n FROM connector_clients')).rows[0].n);
  if (n >= MAX_CLIENTS) {
    /* Full of apps nobody ever signed in with: the oldest of those make room. */
    const gone = await pool.query(`DELETE FROM connector_clients WHERE client_id IN (SELECT c.client_id FROM connector_clients c
      WHERE c.last_used_at IS NULL AND c.created_at < now() - interval '10 minutes' AND ${idle} ORDER BY c.created_at LIMIT 100)`);
    n -= gone.rowCount || 0;
  }
  if (n >= MAX_CLIENTS) throw new Error('Too many apps are waiting to connect. Try again later.');
  const c: Client = { client_id: 'lc_' + rand(18), name: name.slice(0, 80), redirect_uris: redirectUris };
  await pool.query('INSERT INTO connector_clients(client_id, name, redirect_uris) VALUES ($1,$2,$3)', [c.client_id, c.name, JSON.stringify(c.redirect_uris)]);
  return c;
}

/** A person signed in through this app: it is kept (an app nobody signed in with is forgotten after a day). */
export async function clientUsed(clientId: string): Promise<void> {
  await pool.query('UPDATE connector_clients SET last_used_at = now() WHERE client_id = $1', [clientId]);
}

export async function registeredClient(clientId: string): Promise<Client | null> {
  const r = await pool.query('SELECT client_id, name, redirect_uris FROM connector_clients WHERE client_id = $1', [clientId]);
  return r.rows[0] ? { client_id: r.rows[0].client_id, name: r.rows[0].name, redirect_uris: r.rows[0].redirect_uris || [] } : null;
}

/* ------------------------------------------------- the one-time code -- */

export interface Code { clientId: string; clientName: string; redirectUri: string; challenge: string; username: string; resource: string; until: number }
const codes = new Map<string, Code>();

export function issueCode(c: Omit<Code, 'until'>): string {
  const now = Date.now();
  for (const [k, v] of codes) if (v.until < now) codes.delete(k);
  const code = rand(32);
  codes.set(sha(code), { ...c, until: now + LIMITS.codeMs });
  return code;
}
/** A code works once. */
export function takeCode(code: string): Code | null {
  const k = sha(String(code || ''));
  const c = codes.get(k);
  codes.delete(k);
  return c && c.until >= Date.now() ? c : null;
}

/* --------------------------------------------------------- sessions -- */

function newKeys(): { keys: Keys; accessHash: string; refreshHash: string } {
  const access = 'lvc_a_' + rand(32), refresh = 'lvc_r_' + rand(32);
  return { keys: { access_token: access, refresh_token: refresh, expires_in: Math.floor(LIMITS.accessMs / 1000) }, accessHash: sha(access), refreshHash: sha(refresh) };
}

export async function openSession(username: string, client: { id: string; name: string }, ip: string): Promise<{ id: string; keys: Keys }> {
  const id = shortId('cs_');
  const k = newKeys();
  await pool.query(`INSERT INTO connector_sessions(id, username, client_id, client_name, last_ip, access_hash, access_expires, refresh_hash, refresh_expires)
    VALUES ($1,$2,$3,$4,$5,$6, now() + $7 * interval '1 millisecond', $8, now() + $9 * interval '1 millisecond')`,
    [id, username, client.id, client.name.slice(0, 80), ip.slice(0, 64), k.accessHash, LIMITS.accessMs, k.refreshHash, LIMITS.idleMs]);
  return { id, keys: k.keys };
}

/** Is the person behind this connection still allowed in? */
export function stillAllowed(s: Session): boolean {
  try { return isSuper(s.username) && !isRevoked(s.username, new Date(s.created_at).getTime()); } catch { return false; }
}

const row = (r: any): Session => ({ id: r.id, username: r.username, client_id: r.client_id, client_name: r.client_name, created_at: r.created_at });

export async function sessionByAccess(token: string): Promise<Session | null> {
  if (!/^lvc_a_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const r = await pool.query(`SELECT id, username, client_id, client_name, created_at FROM connector_sessions
    WHERE access_hash = $1 AND ended_at IS NULL AND access_expires > now()`, [sha(token)]);
  if (!r.rows[0]) return null;
  const s = row(r.rows[0]);
  if (!stillAllowed(s)) { await endSession(s.id, 'access removed'); return null; }
  return s;
}

/**
 * The next hour's key. The renewing key is replaced each time it is used;
 * the one before stays good for two minutes, for a renewal whose answer was
 * lost on the way. An older one turning up means a copy is in other hands:
 * the connection ends.
 */
export async function renew(refreshToken: string, clientId: string): Promise<Keys | null> {
  if (!/^lvc_r_[A-Za-z0-9_-]{20,}$/.test(refreshToken)) return null;
  const h = sha(refreshToken);
  const r = await pool.query(`SELECT id, username, client_id, client_name, created_at, refresh_hash, prev_refresh_until, refresh_expires > now() AS live, ended_at
    FROM connector_sessions WHERE refresh_hash = $1 OR prev_refresh_hash = $1`, [h]);
  const x = r.rows[0];
  if (!x || x.ended_at || x.client_id !== clientId) return null;
  const s = row(x);
  if (!x.live) { await endSession(s.id, 'not used for a month'); return null; }
  if (!stillAllowed(s)) { await endSession(s.id, 'access removed'); return null; }
  if (x.refresh_hash !== h && !(x.prev_refresh_until && new Date(x.prev_refresh_until).getTime() > Date.now())) {
    await endSession(s.id, 'an old key was used again');
    return null;
  }
  const k = newKeys();
  await pool.query(`UPDATE connector_sessions SET access_hash = $2, access_expires = now() + $3 * interval '1 millisecond',
      prev_refresh_hash = refresh_hash, prev_refresh_until = now() + interval '2 minutes',
      refresh_hash = $4, refresh_expires = now() + $5 * interval '1 millisecond' WHERE id = $1`,
    [s.id, k.accessHash, LIMITS.accessMs, k.refreshHash, LIMITS.idleMs]);
  return k.keys;
}

const touched = new Map<string, number>();
/** Note that the connection was used (at most once a minute per connection reaches the database). */
export async function touch(id: string, ip: string): Promise<void> {
  const now = Date.now();
  if (now - (touched.get(id) || 0) < 60000) return;
  if (touched.size > 5000) touched.clear();
  touched.set(id, now);
  await pool.query('UPDATE connector_sessions SET last_used_at = now(), last_ip = $2 WHERE id = $1', [id, ip.slice(0, 64)]);
}
export async function countCall(id: string): Promise<void> {
  await pool.query('UPDATE connector_sessions SET calls = calls + 1 WHERE id = $1', [id]);
}

export async function endSession(id: string, by: string): Promise<boolean> {
  const r = await pool.query(`UPDATE connector_sessions SET ended_at = now(), ended_by = $2, access_hash = NULL, refresh_hash = NULL, prev_refresh_hash = NULL
    WHERE id = $1 AND ended_at IS NULL`, [id, by.slice(0, 80)]);
  return (r.rowCount || 0) > 0;
}
export async function endAll(by: string): Promise<number> {
  const r = await pool.query(`UPDATE connector_sessions SET ended_at = now(), ended_by = $1, access_hash = NULL, refresh_hash = NULL, prev_refresh_hash = NULL
    WHERE ended_at IS NULL`, [by.slice(0, 80)]);
  return r.rowCount || 0;
}
/** Ends the connection a key belongs to (Claude's own "disconnect"). */
export async function endByToken(token: string): Promise<void> {
  const h = sha(String(token || ''));
  await pool.query(`UPDATE connector_sessions SET ended_at = now(), ended_by = 'disconnected in Claude', access_hash = NULL, refresh_hash = NULL, prev_refresh_hash = NULL
    WHERE ended_at IS NULL AND (access_hash = $1 OR refresh_hash = $1)`, [h]);
}

export interface SessionInfo { id: string; username: string; client: string; connected: string; lastUsed: string | null; calls: number; live: boolean; ended: string | null; endedBy: string | null }
export async function listSessions(): Promise<SessionInfo[]> {
  const r = await pool.query(`SELECT id, username, client_name, created_at, last_used_at, calls, ended_at, ended_by, refresh_expires > now() AS live
    FROM connector_sessions WHERE ended_at IS NULL OR ended_at > now() - interval '30 days' ORDER BY (ended_at IS NULL) DESC, created_at DESC LIMIT 60`);
  return r.rows.map((x: any) => ({
    id: x.id, username: x.username, client: x.client_name || 'Claude', connected: new Date(x.created_at).toISOString(),
    lastUsed: x.last_used_at ? new Date(x.last_used_at).toISOString() : null, calls: x.calls,
    live: !x.ended_at && !!x.live, ended: x.ended_at ? new Date(x.ended_at).toISOString() : (x.live ? null : 'expired'), endedBy: x.ended_by || (x.ended_at || x.live ? null : 'not used for a month')
  }));
}
