/* Talking to the server: the store sign-in kept in this browser, one sign-in
   shared with the other Levanto apps, and calls that can safely be repeated. */

const KEY = 'st_tok';
const read = (k: string): any => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };

export function token(): string { return read(KEY) || ''; }

/** Signed in elsewhere in this browser (Forms, Dashboard, Marketing...)? Then ask for a Store sign-in from that. */
async function signInFromOtherApp(): Promise<boolean> {
  const dash = read('slabworksKey');
  const creds = { want: 'store', token: read('sw_tok') || read('levanto.admin.token') || '', key: (dash && dash.key) || '', mkt: read('dm_token') || '', trk: read('ct_token') || '' };
  if (!creds.token && !creds.key && !creds.mkt && !creds.trk) return false;
  try {
    const r = await (await fetch('/api/sso', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds) })).json();
    if (r && r.ok && r.value) { localStorage.setItem(KEY, JSON.stringify(r.value)); return true; }
  } catch { /* offline: fall through to the sign-in page */ }
  return false;
}

/** Nothing here signs this person in: to the one sign-in page (or their other apps, if they have no Store access). */
export function leave(denied = false): never {
  localStorage.removeItem(KEY);
  location.replace(denied ? '/start?choose&denied=store' : '/login?next=' + encodeURIComponent('/store' + location.hash));
  throw new Error('leaving');
}

export class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

let renewing: Promise<boolean> | null = null;
async function call(method: 'GET' | 'POST', path: string, body?: unknown, rid?: string): Promise<any> {
  const send = () => fetch('/api/store' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token(), ...(method === 'POST' ? { 'Content-Type': 'application/json', 'X-Request-Id': rid! } : {}) },
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    /* a small save still leaves when the tab is being closed (the browser allows this up to 64 KB) */
    keepalive: method === 'POST' && JSON.stringify(body ?? {}).length < 50000
  });
  let res: Response;
  try { res = await send(); } catch { throw new ApiError(0, 'No connection. Check the network and try again.'); }
  if (res.status === 401) {
    renewing = renewing || signInFromOtherApp().finally(() => { renewing = null; });
    if (await renewing) res = await send(); else leave(!!(read('sw_tok') || read('dm_token') || read('ct_token')));
    if (res.status === 401) leave(true);
  }
  const j = await res.json().catch(() => null);
  if (!j || !j.ok) throw new ApiError(res.status, (j && j.error) || 'The server gave an unreadable answer (' + res.status + ').');
  if (method === 'POST' && path !== '/logout') afterSave();
  return j;
}
/* Something was saved: the numbers in the menu may have changed, so whoever shows them is told. */
let afterSave: () => void = () => undefined;
export function onSave(f: () => void): void { afterSave = f; }

/** A number of its own for every save: if the phone sends it twice, the server carries it out once. */
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

export const api = {
  get: <T = any>(path: string): Promise<T> => call('GET', path),
  post: <T = any>(path: string, body?: unknown): Promise<T> => call('POST', path, body, newId())
};

export async function signOut(): Promise<void> {
  try { await api.post('/logout'); } catch { /* signed out here either way */ }
  for (const k of [KEY, 'sw_tok', 'levanto.admin.token', 'slabworksKey', 'dm_token', 'ct_token', 'dm_snap', 'ct_snap']) localStorage.removeItem(k);
  try { sessionStorage.removeItem('lev.apps'); } catch { /* private mode */ }
  location.replace('/login');
}

/* ------------------------------------------------------------ files -- */

/** A photo is made smaller before it is sent (1600px, JPEG): phones take 5 MB pictures and the plant's network is slow. */
async function shrink(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/') || file.size < 400 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * scale); cv.height = Math.round(bmp.height * scale);
    cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height);
    const out = await new Promise<Blob | null>((res) => cv.toBlob(res, 'image/jpeg', 0.8));
    return out || file;
  } catch { return file; }
}

export interface Uploaded { id: string; name: string; mime: string }
export async function upload(file: File, kind: 'indent' | 'quotation' | 'invoice'): Promise<Uploaded> {
  const blob = await shrink(file);
  const form = new FormData();
  form.set('file', blob, blob === file ? file.name : file.name.replace(/\.\w+$/, '') + '.jpg');
  let res: Response;
  try { res = await fetch('/api/store/files?kind=' + kind, { method: 'POST', headers: { Authorization: 'Bearer ' + token() }, body: form }); }
  catch { throw new ApiError(0, 'The file did not go through. Check the network and try again.'); }
  const j = await res.json().catch(() => null);
  if (!j || !j.ok) throw new ApiError(res.status, (j && j.error) || 'The file could not be saved.');
  return j.file;
}

/** A stored file, fetched with this person's sign-in, as an address the page can show. */
const blobs = new Map<string, string>();
export async function fileUrl(id: string): Promise<string> {
  if (blobs.has(id)) return blobs.get(id)!;
  const res = await fetch('/api/store/files/' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + token() } });
  if (!res.ok) throw new ApiError(res.status, 'That file cannot be opened.');
  const url = URL.createObjectURL(await res.blob());
  blobs.set(id, url);
  return url;
}

/* ------------------------------------------------------------ words -- */

const pad = (n: number) => String(n).padStart(2, '0');
export function when(v: string | Date | null | undefined, withTime = true): string {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  const today = new Date(), same = d.toDateString() === today.toDateString();
  const time = (d.getHours() % 12 || 12) + ':' + pad(d.getMinutes()) + ' ' + (d.getHours() < 12 ? 'AM' : 'PM');
  if (same && withTime) return time;
  const date = pad(d.getDate()) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + (d.getFullYear() !== today.getFullYear() ? ' ' + d.getFullYear() : '');
  return withTime ? date + ', ' + time : date;
}
export const day = (v: string | Date | null | undefined) => when(v, false);
export const num = (n: unknown): string => (n === null || n === undefined || n === '' ? '' : String(Math.round(Number(n) * 1000) / 1000));
export const money = (n: unknown): string => '₹' + (Math.round(Number(n || 0) * 100) / 100).toLocaleString('en-IN');
export const isoDay = (d = new Date()) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
