/**
 * One brake on password guessing, shared by every sign-in screen (forms,
 * dashboard, admin panel, sheets, marketing). Attempts are counted before the
 * password is checked, so a burst of parallel requests cannot slip under the
 * limit, and a wrong password for one person is also a strike against the
 * address it came from.
 */
const WINDOW_MS = 10 * 60 * 1000;
const PER_USER = 10;          // wrong passwords per username + address
const PER_ADDRESS = 60;       // wrong passwords per address, any username
const MAX_ENTRIES = 20000;

interface Entry { n: number; until: number }
const fails = new Map<string, Entry>();

function live(key: string): Entry | null {
  const e = fails.get(key);
  if (!e) return null;
  if (e.until <= Date.now()) { fails.delete(key); return null; }
  return e;
}
function strike(key: string): void {
  const e = live(key) || { n: 0, until: Date.now() + WINDOW_MS };
  e.n++;
  fails.set(key, e);
}

export const TOO_MANY = 'Too many wrong attempts. Wait ten minutes and try again.';

export class Attempt {
  private userKey: string;
  private ipKey: string;
  readonly blocked: boolean;
  constructor(ip: string, username: unknown) {
    const name = String(username === undefined || username === null ? '' : username).trim().toLowerCase().slice(0, 64);
    this.ipKey = 'ip|' + String(ip || '').slice(0, 64);
    this.userKey = this.ipKey + '|' + name;
    const u = live(this.userKey), a = live(this.ipKey);
    this.blocked = !!(u && u.n >= PER_USER) || !!(a && a.n >= PER_ADDRESS);
    /* Counted now, as a failure; a success takes it back. */
    if (!this.blocked) {
      if (fails.size >= MAX_ENTRIES) sweep(true);
      strike(this.userKey); strike(this.ipKey);
    }
  }
  /** The password was right: this attempt was not a guess. */
  succeeded(): void {
    fails.delete(this.userKey);
    const a = live(this.ipKey);
    if (a) { a.n = Math.max(0, a.n - 1); if (!a.n) fails.delete(this.ipKey); }
  }
}

function sweep(hard = false): void {
  const now = Date.now();
  for (const [k, e] of fails) if (e.until <= now) fails.delete(k);
  if (hard && fails.size >= MAX_ENTRIES) fails.clear();      // under flood: forget rather than grow
}
setInterval(sweep, 60000).unref();

/* A second, smaller brake for calls that make the server talk to an outside
   service on the caller's behalf (Telegram): one every few seconds per caller. */
const lastCall = new Map<string, number>();
export function tooSoon(who: string, what: string, gapMs = 3000): boolean {
  const k = what + '|' + String(who).slice(0, 80), now = Date.now();
  const prev = lastCall.get(k) || 0;
  if (now - prev < gapMs) return true;
  if (lastCall.size > 5000) lastCall.clear();
  lastCall.set(k, now);
  return false;
}
