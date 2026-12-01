/**
 * "Sign this person out everywhere."
 *
 * Forms sessions are stored and can simply be deleted. A dashboard key and a
 * marketing token are self-contained and signed, so nothing can be deleted:
 * instead each person has a moment before which nothing issued to them is
 * honoured. It moves forward whenever their password, role or access changes.
 */
import { wb } from './app.js';

const SCOPE = 'revoked';
const key = (username: string) => String(username || '').trim().toLowerCase();

/** Everything issued to this person up to now stops working. Call inside a commit. */
export function revokeAll(username: string): void {
  if (key(username)) wb.kvSet(SCOPE, key(username), String(Date.now()));
}

/** Was something issued at `issuedAt` (ms) to this person revoked since? */
export function isRevoked(username: string, issuedAt: number): boolean {
  const at = Number(wb.kvGet(SCOPE, key(username)) || 0);
  return at > 0 && !(issuedAt > at);
}

/** When a dashboard key was issued, and to whom. Null if it is not shaped like one. */
export function dashKeyClaim(k: string, sessionHours: number): { username: string; issuedAt: number } | null {
  const dot = String(k || '').indexOf('.');
  if (dot < 1) return null;
  try {
    const body = String(k).slice(0, dot).replace(/-/g, '+').replace(/_/g, '/');
    const c = JSON.parse(Buffer.from(body, 'base64').toString('utf8'));
    if (!c || typeof c.u !== 'string' || !(c.exp > 0)) return null;
    return { username: c.u, issuedAt: c.exp - sessionHours * 3600 * 1000 };
  } catch { return null; }
}

/** When a marketing token was issued (they last 30 days). */
export function mktTokenIssuedAt(token: string): number {
  const p = String(token || '').split('.');
  return p.length === 3 && Number(p[1]) > 0 ? Number(p[1]) - 30 * 864e5 : 0;
}
