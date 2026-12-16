import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* The plant runs on India time. Every date the app formats, every "today" and
   every shift boundary is worked out in this zone, as it was in Apps Script
   (appsscript.json: Asia/Kolkata). Must be set before any Date is created. */
process.env.TZ = process.env.APP_TIMEZONE || 'Asia/Kolkata';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function int(name: string, dflt: number): number {
  const v = parseInt(process.env[name] || '', 10);
  return isFinite(v) ? v : dflt;
}

/** A name only this machine or this building can reach: never the real site. */
export function isPrivateHost(host: string): boolean {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.localhost') || h.endsWith('.lan') || h.indexOf('.') === -1) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/**
 * May this copy talk to Telegram?
 *
 * Only the real site may. A copy on someone's computer usually holds a backup
 * of the real data, and with it the real bot's token and every supervisor's
 * chat: left to itself it would message them about test entries, and would
 * take the bot's incoming messages away from the real site. So Telegram is on
 * only where PUBLIC_URL is a public https address, and off everywhere else,
 * unless TELEGRAM=on / TELEGRAM=off says otherwise.
 */
export function telegramAllowed(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.TELEGRAM || '').trim().toLowerCase();
  if (v === 'on') return true;
  if (v === 'off') return false;
  try {
    const u = new URL(String(env.PUBLIC_URL || ''));
    return u.protocol === 'https:' && !isPrivateHost(u.hostname);
  } catch { return false; }
}

export const config = {
  root,
  timezone: process.env.TZ!,
  port: int('PORT', 8080),
  host: process.env.HOST || '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL || 'postgres://levanto:levanto@127.0.0.1:5432/levanto',
  /** Public address of the app, used in links sent out by the Telegram bot. */
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(root, 'data')),
  legacyDir: path.resolve(process.env.LEGACY_DIR || path.join(root, 'legacy')),
  dashboardDir: path.resolve(process.env.DASHBOARD_DIR || path.join(root, 'legacy-dashboard')),
  marketingDir: path.resolve(process.env.MARKETING_DIR || path.join(root, 'legacy-marketing')),
  trackerDir: path.resolve(process.env.TRACKER_DIR || path.join(root, 'legacy-tracker')),
  monoDir: path.resolve(process.env.MONO_DIR || path.join(root, 'monosheets')),
  adminDir: path.resolve(process.env.ADMIN_DIR || path.join(root, 'public', 'admin')),
  migrationsDir: path.join(root, 'migrations'),
  /** Background jobs (grade-alert scan, Telegram poll). Off in tests. */
  scheduler: process.env.SCHEDULER !== 'off',
  /* Behind Caddy or the Cloudflare tunnel: believe only a proxy on this machine's own
     private network for the visitor's address (the last public entry of
     X-Forwarded-For). The first
     entry is whatever the visitor chose to send, and the sign-in brake is
     counted per address. */
  trustProxy: process.env.TRUST_PROXY === '1' ? 'loopback, uniquelocal, linklocal' : false as string | false,
  maxBodyBytes: int('MAX_BODY_MB', 30) * 1024 * 1024,
  fetchTimeoutMs: int('FETCH_TIMEOUT_MS', 10000),
  /** See telegramAllowed: off on any copy that is not the real site. */
  telegram: telegramAllowed()
};

export type Config = typeof config;
