/**
 * The Claude connector: its switch, its address and its fixed limits.
 *
 * The connector is a second way in to the raw data, beside the sheet editor,
 * for the same few people (super.ts). It is off until someone turns it on in
 * the admin panel, and while it is off nothing of it answers: not the
 * sign-in, not a connection made earlier.
 */
import type { FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { wb } from '../app.js';

const SCOPE = 'connector';

export const LIMITS = {
  /** Cells in one proposal. */
  cells: 500,
  /** How long a proposal waits to be applied. */
  proposalMs: 15 * 60 * 1000,
  /** Proposals one connection may have waiting at once. */
  proposalsHeld: 20,
  /** Rows one read returns, and the most it can be asked for. */
  rows: 50, rowsMax: 200,
  /** Characters of one answer: well under what Claude accepts from a tool. */
  answerChars: 60000,
  /** Characters of one cell shown in an answer. */
  cellChars: 500,
  /** Calls a minute, per connection. */
  readsPerMinute: 120, writesPerMinute: 20,
  /** A key for the data lasts an hour; Claude renews it by itself. */
  accessMs: 60 * 60 * 1000,
  /** A connection nobody used for this long ends. */
  idleMs: 30 * 24 * 60 * 60 * 1000,
  /** The one-time code handed back to Claude after the sign-in. */
  codeMs: 60 * 1000
};

export function connectorOn(): boolean { return wb.kvGet(SCOPE, 'enabled') === '1'; }
/** Call inside a commit. */
export function setConnectorOn(on: boolean): void {
  if (on) wb.kvSet(SCOPE, 'enabled', '1'); else wb.kvDelete(SCOPE, 'enabled');
}

/** The site's own address, as people and Claude reach it. */
export function baseUrl(req: FastifyRequest): string {
  if (config.publicUrl) return config.publicUrl;
  return req.protocol + '://' + req.host;
}
export const MCP_PATH = '/mcp';
/** What a key is issued for: this connector and nothing else. */
export const resourceUrl = (req: FastifyRequest) => baseUrl(req) + MCP_PATH;

/** Lowercase scheme and host, no fragment, no trailing slash: how two spellings of one address compare. */
export function canonical(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return (u.protocol + '//' + u.host.toLowerCase() + u.pathname.replace(/\/+$/, '') + u.search);
  } catch { return ''; }
}

const list = (name: string, dflt: string) => String(process.env[name] === undefined ? dflt : process.env[name])
  .split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Where a sign-in may hand its result. Claude on the web, the desktop app and
 * phones all use one address at claude.ai; Claude Code, on a person's own
 * computer, listens on that computer for a moment. Anything else is refused,
 * so a sign-in can never be pointed at another site.
 */
export function redirectAllowed(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
  const fixed = list('CONNECTOR_REDIRECTS', 'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback');
  return u.protocol === 'https:' && fixed.includes(u.origin + u.pathname);
}
export function isLoopback(uri: string): boolean {
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(uri).hostname); } catch { return false; }
}
/** Two redirect addresses are the same; on a person's own computer the port is whatever was free. */
export function sameRedirect(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const x = new URL(a), y = new URL(b);
    return isLoopback(a) && isLoopback(b) && x.protocol === y.protocol && x.hostname === y.hostname && x.pathname === y.pathname && x.search === y.search;
  } catch { return false; }
}

/** Sites whose own description of their app is believed (a "client ID metadata document"). */
export function clientHostTrusted(host: string): boolean {
  return list('CONNECTOR_CLIENT_HOSTS', 'claude.ai,claude.com').includes(host.toLowerCase());
}

/** Other sites' pages that may call the connector from a browser. Claude itself calls from its servers, with no page behind it. */
export function originAllowed(origin: string, req: FastifyRequest): boolean {
  if (!origin) return true;
  const mine = canonical(baseUrl(req));
  return canonical(origin) === mine || list('CONNECTOR_ORIGINS', 'https://claude.ai,https://claude.com').includes(origin);
}
