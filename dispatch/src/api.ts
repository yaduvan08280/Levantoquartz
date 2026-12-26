/* Talking to the server. The forms app's own sign-in is used: one person, one sign-in. */
const KEY = 'sw_tok';
const read = (k: string): any => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch('/api/dispatch' + path, {
      method, headers: { Authorization: 'Bearer ' + (read(KEY) || ''), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined
    });
  } catch { throw new ApiError(0, 'No connection. Check the network and try again.'); }
  if (res.status === 401) {
    /* Ran out: the page's own sign-in helper (ssoSnippet) renews it from another app, or asks for it. */
    localStorage.removeItem(KEY);
    throw new ApiError(401, 'Your sign-in has ended. Sign in again.');
  }
  const j = await res.json().catch(() => null);
  if (!j || !j.ok) throw new ApiError(res.status, (j && j.error) || 'The server gave an unreadable answer (' + res.status + ').');
  return j;
}
export const api = {
  get: <T = any>(path: string): Promise<T> => call('GET', path),
  post: <T = any>(path: string, body?: unknown): Promise<T> => call('POST', path, body)
};

export async function signOut(): Promise<void> {
  const token = read(KEY);
  try { await fetch('/api/run/api_logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([token]) }); } catch { /* signed out here either way */ }
  localStorage.removeItem(KEY);                       // the sign-in helper then clears the other apps' and goes to the sign-in page
}

/* ------------------------------------------------------------ words -- */
const pad = (n: number) => String(n).padStart(2, '0');
export function when(v: string | Date | null | undefined, withTime = true): string {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  const today = new Date();
  const time = (d.getHours() % 12 || 12) + ':' + pad(d.getMinutes()) + ' ' + (d.getHours() < 12 ? 'AM' : 'PM');
  if (withTime && d.toDateString() === today.toDateString()) return time;
  const date = pad(d.getDate()) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + (d.getFullYear() !== today.getFullYear() ? ' ' + d.getFullYear() : '');
  return withTime ? date + ', ' + time : date;
}
export const num = (n: number) => n.toLocaleString('en-IN');
export const plural = (n: number, one: string, many = one + 's') => num(n) + ' ' + (n === 1 ? one : many);
export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
/** "LQ-214 · Calacatta" — the code, and the name where the design has one. */
export const designOf = (code: string, name?: string) => (!code ? 'No design recorded' : name && name !== code ? code + ' · ' + name : code);
