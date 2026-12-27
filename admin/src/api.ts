const TOKEN_KEY = 'levanto.admin.token';

export function getToken(): string | null {
  try { return JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null'); } catch { return null; }
}
export function setToken(t: string | null): void {
  if (t) { localStorage.setItem(TOKEN_KEY, JSON.stringify(t)); return; }
  /* Signing out here signs out of the forms app and dashboard too. */
  for (const k of [TOKEN_KEY, 'sw_tok', 'slabworksKey', 'dm_token', 'ct_token', 'dm_snap', 'ct_snap']) localStorage.removeItem(k);
}

/** There is one sign-in page for every app; it brings the person back here. */
export function toSignIn(): void {
  location.replace('/login?next=' + encodeURIComponent('/admin/' + location.hash));
}

async function renew(): Promise<boolean> {
  try {
    const get = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
    /* Never round and round: three tries in half a minute, then the sign-in page. */
    let tries: number[] = [];
    try { tries = (JSON.parse(sessionStorage.getItem('lev.renew') || '[]') as number[]).filter((t) => Date.now() - t < 30000); } catch { /* none */ }
    if (tries.length >= 3) return false;
    tries.push(Date.now()); sessionStorage.setItem('lev.renew', JSON.stringify(tries));
    const d = get('slabworksKey');
    const body = { want: 'admin', token: '', key: (d && d.key) || '', mkt: get('dm_token') || '', trk: get('ct_token') || '' };
    if (!body.key && !body.mkt && !body.trk) return false;
    const r = await (await fetch('/api/sso', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    if (!r || !r.ok || !r.value) return false;
    localStorage.setItem(TOKEN_KEY, JSON.stringify(r.value));
    localStorage.setItem('sw_tok', JSON.stringify(r.value));
    return true;
  } catch { return false; }
}

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

let onSignedOut: (() => void) | null = null;
export function whenSignedOut(f: () => void): void { onSignedOut = f; }

export async function api<T = any>(path: string, opts: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers as Record<string, string> || {}) };
  const tk = getToken();
  if (tk) headers.Authorization = 'Bearer ' + tk;
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  let res: Response;
  try { res = await fetch('/api/admin' + path, { ...opts, headers, body }); }
  catch { throw new ApiError('The server could not be reached. Check the connection and try again.', 0); }
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || !data || data.ok === false) {
    if (res.status === 401 && path !== '/login') {
      /* This screen's sign-in ran out, but the person may still be signed in
         elsewhere in this browser: sign this screen in again and carry on. */
      if (await renew()) { location.reload(); return new Promise<T>(() => undefined); }
      setToken(null); onSignedOut?.();
    }
    throw new ApiError((data && data.error) || 'The server answered HTTP ' + res.status + '.', res.status);
  }
  return data as T;
}

export interface FormInfo { key: string; no: number; title: string; abbr: string }
export interface MktUser {
  id: string; username: string; name: string; role: string; mobile: string; areas: string; steps: string[]; active: boolean; linked: boolean;
}
export interface User {
  row: number; username: string; display: string; assigned: string; all: boolean; forms: string[];
  active: boolean; hasPassword: boolean; lastLogin: string; role: string; telegramLinked: boolean;
  super: boolean; superFixed: boolean;
  /** Has an account on the production side (forms, dashboard, admin panel). */
  prod: boolean;
  /** Screens of the Dispatch app ticked for them (admins have every one). */
  dispatch: string[];
  /** Their Domestic Marketing account, if any. */
  mkt: MktUser | null;
  /** Their Container Tracker account, if any. */
  trk: MktUser | null;
  /** What they do in the Store app. Only sent to those who may set it. */
  store?: string[];
}
export interface AuditEntry {
  id: string; at: string; actor: string; action: string; tab: string | null; row_no: number | null;
  col_no: number | null; old_val: string | null; new_val: string | null; detail: any;
}
