/**
 * The Claude connector's routes.
 *
 *   /mcp                      what Claude talks to (connector/mcp.ts)
 *   /.well-known/…            where Claude learns how to sign in
 *   /connector/register       Claude introduces itself (or names a page that does)
 *   /connector/authorize      the person signs in on the app's own page
 *   /connector/token          the one-time code becomes the keys; keys are renewed
 *   /connector/revoke         Claude gives a connection up
 *   /api/admin/connector…     the admin panel: the switch, the connections
 *
 * Sign-in is OAuth 2.1 as the Model Context Protocol asks for it: the app's
 * own accounts, PKCE, no shared secret, and only a super admin gets through
 * (the page says no more than "You do not have access to this." to anyone
 * else). All of it is switched off until someone turns the connector on.
 */
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { pool } from '../db.js';
import { rt, run } from '../app.js';
import { isSuper } from '../super.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { prepare, settle } from '../passwords.js';
import { LIMITS, MCP_PATH, baseUrl, resourceUrl, canonical, connectorOn, setConnectorOn, loadConnectorSwitch, redirectAllowed, sameRedirect, isLoopback, clientHostTrusted } from '../connector/settings.js';
import { allow } from '../connector/limits.js';
import { registerClient, registeredClient, clientUsed, issueCode, takeCode, openSession, renew, endSession, endAll, endByToken, listSessions, type Client } from '../connector/store.js';
import { mcpPost, OFF_MESSAGE } from '../connector/mcp.js';
import { signInPage, messagePage } from '../connector/page.js';
import { recentForPanel } from '../connector/changes.js';

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'";

async function note(actor: string, action: string, detail: Record<string, unknown>): Promise<void> {
  await pool.query('INSERT INTO audit_log(actor, action, detail) VALUES ($1,$2,$3)', [actor, action, JSON.stringify(detail)]);
}

/* ------------------------------------------- who is asking to connect -- */

const documents = new Map<string, { at: number; client: Client | null }>();
let fetching = 0;

/**
 * An app that names itself by a web address: the address is a small document,
 * on the app's own site, saying what it is called and where a sign-in may
 * return to. Only sites this server trusts are asked (claude.ai), so the
 * server never fetches an address a stranger chose.
 */
async function documentClient(id: string, ip: string): Promise<Client | null> {
  let u: URL;
  try { u = new URL(id); } catch { return null; }
  const local = u.protocol === 'http:' && isLoopback(id);
  if (!(u.protocol === 'https:' || local) || u.pathname === '/' || u.hash || u.username || !clientHostTrusted(u.host)) return null;
  const hit = documents.get(id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.client;
  /* Each address not seen before costs a request to that site: a few a minute per caller, and a few at a time in all. */
  if (!allow('doc|' + ip, 6) || fetching >= 4) return null;
  fetching++;
  let client: Client | null = null;
  try {
    const res = await fetch(id, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    const text = res.ok ? await res.text() : '';
    const doc = text && text.length <= 64 * 1024 ? JSON.parse(text) : null;
    if (doc && doc.client_id === id && Array.isArray(doc.redirect_uris)) {
      const uris = doc.redirect_uris.filter((x: unknown) => typeof x === 'string' && redirectAllowed(x)).slice(0, 10);
      if (uris.length) client = { client_id: id, name: String(doc.client_name || u.host).slice(0, 80), redirect_uris: uris, document: true };
    }
  } catch { client = null; } finally { fetching--; }
  if (documents.size > 200) documents.clear();
  /* A failure is remembered only briefly: the site may be back in a moment. */
  documents.set(id, { at: client ? Date.now() : Date.now() - 4.5 * 60 * 1000, client });
  return client;
}

async function clientOf(id: string, ip: string): Promise<Client | null> {
  if (/^https?:\/\//i.test(id)) return documentClient(id, ip);
  if (!/^lc_[A-Za-z0-9_-]{10,}$/.test(id)) return null;
  return registeredClient(id);
}

/* ---------------------------------------------------------- the ask -- */

interface AuthAsk { client: Client; redirect: string; state: string; challenge: string; resource: string; scope: string }

const FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

function back(reply: FastifyReply, redirect: string, params: Record<string, string>, iss: string): FastifyReply {
  const u = new URL(redirect);
  for (const [k, v] of Object.entries(params)) if (v !== '') u.searchParams.set(k, v);
  u.searchParams.set('iss', iss);
  return reply.header('Cache-Control', 'no-store').redirect(u.toString(), 303);
}

/** Checks what Claude sent. An answer that is a string is a page to show; an error goes back to Claude. */
async function readAsk(src: Record<string, any>, req: FastifyRequest, reply: FastifyReply): Promise<AuthAsk | null> {
  const s = (k: string) => String(src[k] === undefined || src[k] === null ? '' : src[k]);
  const page = (text: string) => { reply.status(400).header('Content-Security-Policy', PAGE_CSP).type('text/html; charset=utf-8').send(messagePage('This link cannot be used', text)); return null; };
  const client = s('client_id') ? await clientOf(s('client_id'), req.ip) : null;
  if (!client) return page('The app asking to connect is not one Levanto knows. In Claude, remove the connector and add it again.');
  const redirect = s('redirect_uri') || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
  if (!redirect || !redirectAllowed(redirect) || !client.redirect_uris.some((r) => sameRedirect(r, redirect))) {
    return page('The address to return to after signing in is not one this app registered. Nothing was done.');
  }
  const iss = baseUrl(req), state = s('state');
  const fail = (error: string, text: string) => { back(reply, redirect, { error, error_description: text, state }, iss); return null; };
  if (s('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(s('code_challenge')) || s('code_challenge_method') !== 'S256') return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  const resource = s('resource');
  if (resource && canonical(resource) !== canonical(resourceUrl(req)) && canonical(resource) !== canonical(iss)) {
    return fail('invalid_target', 'This sign-in is only for ' + resourceUrl(req) + '.');
  }
  return { client, redirect, state, challenge: s('code_challenge'), resource: resourceUrl(req), scope: s('scope') };
}

function show(reply: FastifyReply, src: Record<string, any>, ask: AuthAsk, extra: { error?: string; username?: string } = {}, status = 200): FastifyReply {
  const fields: Record<string, string> = {};
  for (const k of FIELDS) if (src[k] !== undefined && src[k] !== null && String(src[k]) !== '') fields[k] = String(src[k]);
  let host = '';
  try { host = new URL(ask.redirect).host; } catch { /* checked before */ }
  const local = isLoopback(ask.redirect);
  /* An app is named by the site that answers for it, not by what it calls itself. */
  const app = ask.client.document ? new URL(ask.client.client_id).host + ' (' + ask.client.name + ')' : (ask.client.name || 'An app') + (local ? '' : ', through ' + host);
  return reply.status(status).header('Cache-Control', 'no-store').header('Content-Security-Policy', PAGE_CSP).header('X-Frame-Options', 'DENY')
    .type('text/html; charset=utf-8').send(signInPage({ fields, app, returnsTo: local ? 'this computer (' + host + ')' : host, local, ...extra }));
}

const pkceOk = (verifier: string, challenge: string) =>
  /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && crypto.createHash('sha256').update(verifier).digest('base64url') === challenge;

/* ------------------------------------------------------- admin panel -- */

async function panelUser(req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
  const h = String(req.headers.authorization || '');
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  let name = '';
  try {
    if (!token) throw new Error('none');
    const s: any = await run('fRequireSession_', [token]);
    const u: any = rt.call('fFindUser_', [s.username]);
    if (!u || !u.active || u.role !== 'admin') { reply.status(403).send({ ok: false, error: 'This area is for administrators.' }); return null; }
    name = u.username;
  } catch { reply.status(401).send({ ok: false, error: 'Sign in first.' }); return null; }
  if (!isSuper(name)) { reply.status(403).send({ ok: false, error: 'You do not have access to this.' }); return null; }
  return name;
}

export async function connectorRoutes(app: FastifyInstance): Promise<void> {
  await loadConnectorSwitch();
  /* The sign-in's own messages arrive as a form; only these routes read one. */
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => {
    const out: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(String(body))) if (!(k in out)) out[k] = v;
    done(null, out);
  });
  app.setErrorHandler((err: any, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err: String((err && err.stack) || err) }, 'connector');
    if (req.url.split('?')[0] === MCP_PATH) {
      return reply.status(status).send({ jsonrpc: '2.0', error: status === 500 ? { code: -32603, message: 'Something went wrong on the server.' } : { code: -32700, message: 'The request could not be read.' } });
    }
    reply.status(status).send({ error: status === 500 ? 'server_error' : 'invalid_request', error_description: status === 500 ? 'Something went wrong on the server.' : 'The request could not be read.' });
  });
  const off = (reply: FastifyReply) => reply.status(503).header('Retry-After', '3600').header('Cache-Control', 'no-store')
    .send({ error: 'temporarily_unavailable', error_description: OFF_MESSAGE });
  const busy = (reply: FastifyReply) => reply.status(429).header('Retry-After', '60').send({ error: 'slow_down', error_description: 'Too many requests. Wait a minute.' });

  /* ------------------------------------------------------------ /mcp -- */
  app.post(MCP_PATH, { bodyLimit: 1024 * 1024 }, mcpPost);
  /* The protocol's older generation could also listen here for news; there is none to send. */
  const notHere = async (_req: FastifyRequest, reply: FastifyReply) => reply.status(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32600, message: 'Use POST.' } });
  app.get(MCP_PATH, notHere);
  app.delete(MCP_PATH, notHere);

  /* ------------------------------------------------------- discovery -- */
  const resourceMeta = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!connectorOn()) return off(reply);
    return reply.header('Cache-Control', 'no-store').send({
      resource: resourceUrl(req), authorization_servers: [baseUrl(req)], bearer_methods_supported: ['header'], resource_name: 'Levanto'
    });
  };
  app.get('/.well-known/oauth-protected-resource', resourceMeta);
  app.get('/.well-known/oauth-protected-resource' + MCP_PATH, resourceMeta);

  const serverMeta = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!connectorOn()) return off(reply);
    const b = baseUrl(req);
    return reply.header('Cache-Control', 'no-store').send({
      issuer: b,
      authorization_endpoint: b + '/connector/authorize', token_endpoint: b + '/connector/token',
      registration_endpoint: b + '/connector/register', revocation_endpoint: b + '/connector/revoke',
      response_types_supported: ['code'], response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['offline_access'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true
    });
  };
  app.get('/.well-known/oauth-authorization-server', serverMeta);
  app.get('/.well-known/oauth-authorization-server' + MCP_PATH, serverMeta);

  /* -------------------------------------------------------- register -- */
  app.post('/connector/register', async (req, reply) => {
    if (!connectorOn()) return off(reply);
    if (!allow('reg|' + req.ip, 20, 3600000)) return busy(reply);
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as any;
    const uris: unknown[] = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
    if (!uris.length || uris.length > 10 || !uris.every((u) => typeof u === 'string' && redirectAllowed(u))) {
      return reply.status(400).send({ error: 'invalid_redirect_uri', error_description: 'A sign-in can only return to Claude (https://claude.ai/api/mcp/auth_callback) or to a program on the person\'s own computer (http://localhost or http://127.0.0.1).' });
    }
    let c: Client;
    try { c = await registerClient(String(b.client_name || 'Claude').replace(/[^\x20-\x7E]/g, '').trim() || 'Claude', uris as string[]); }
    catch (e: any) { return reply.status(503).send({ error: 'temporarily_unavailable', error_description: String(e.message || e) }); }
    return reply.status(201).header('Cache-Control', 'no-store').send({
      client_id: c.client_id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: c.name, redirect_uris: c.redirect_uris,
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      ...(typeof b.application_type === 'string' ? { application_type: b.application_type } : {})
    });
  });

  /* ------------------------------------------------------- authorize -- */
  const offPage = (reply: FastifyReply) => reply.status(503).header('Content-Security-Policy', PAGE_CSP).type('text/html; charset=utf-8')
    .send(messagePage('Not available', 'This is switched off at the moment.'));

  app.get('/connector/authorize', async (req, reply) => {
    if (!connectorOn()) return offPage(reply);
    if (!allow('auth|' + req.ip, 60)) return reply.status(429).type('text/html; charset=utf-8').send(messagePage('Slow down', 'Too many tries. Wait a minute and try again.'));
    const q = (req.query || {}) as Record<string, any>;
    const ask = await readAsk(q, req, reply);
    if (!ask) return reply;
    return show(reply, q, ask);
  });

  app.post('/connector/authorize', async (req, reply) => {
    if (!connectorOn()) return offPage(reply);
    if (!allow('auth|' + req.ip, 60)) return reply.status(429).type('text/html; charset=utf-8').send(messagePage('Slow down', 'Too many tries. Wait a minute and try again.'));
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const ask = await readAsk(b, req, reply);
    if (!ask) return reply;
    const iss = baseUrl(req);
    if (b.decision !== 'allow') return back(reply, ask.redirect, { error: 'access_denied', error_description: 'The person chose not to connect.', state: ask.state }, iss);

    const username = String(b.username || '').trim(), password = String(b.password || '');
    const attempt = new Attempt(req.ip, username);
    if (attempt.blocked) return show(reply, b, ask, { error: TOO_MANY, username }, 429);
    await new Promise((r) => setTimeout(r, 250));
    const pass = await prepare(username, password);
    const res: any = await run('api_login', [username, pass]);
    if (!res || !res.ok) return show(reply, b, ask, { error: (res && res.error) || 'Could not sign in.', username }, 401);
    attempt.succeeded();
    await settle(username, password, pass);
    /* The sign-in was only to know who this is: it is not kept. */
    try { await run('api_logout', [res.token]); } catch { /* already ended */ }
    if (!isSuper(res.user.username)) return show(reply, b, ask, { error: 'You do not have access to this.', username }, 403);

    const code = issueCode({ clientId: ask.client.client_id, clientName: ask.client.document ? new URL(ask.client.client_id).host : ask.client.name,
      redirectUri: ask.redirect, challenge: ask.challenge, username: res.user.username, resource: ask.resource });
    return back(reply, ask.redirect, { code, state: ask.state }, iss);
  });

  /* ----------------------------------------------------------- token -- */
  app.post('/connector/token', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    if (!connectorOn()) return off(reply);
    if (!allow('tok|' + req.ip, 120)) return busy(reply);
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const s = (k: string) => String(b[k] === undefined || b[k] === null ? '' : b[k]);
    const bad = (error: string, text: string) => reply.status(400).send({ error, error_description: text });
    const grant = s('grant_type');

    if (grant === 'authorization_code') {
      const c = takeCode(s('code'));
      if (!c) return bad('invalid_grant', 'The code is not valid, was already used, or is more than a minute old. Start the connection again.');
      if (c.clientId !== s('client_id')) return bad('invalid_grant', 'The code was given to another app.');
      if (s('redirect_uri') && s('redirect_uri') !== c.redirectUri) return bad('invalid_grant', 'redirect_uri is not the one the sign-in used.');
      if (!pkceOk(s('code_verifier'), c.challenge)) return bad('invalid_grant', 'The code_verifier does not match.');
      if (s('resource') && canonical(s('resource')) !== canonical(c.resource) && canonical(s('resource')) !== canonical(baseUrl(req))) return bad('invalid_target', 'These keys are only for ' + c.resource + '.');
      if (!isSuper(c.username)) return bad('invalid_grant', 'You do not have access to this.');
      const made = await openSession(c.username, { id: c.clientId, name: c.clientName }, req.ip);
      await clientUsed(c.clientId);
      await note(c.username, 'connector.connect', { session: made.id, app: c.clientName });
      return { ...made.keys, token_type: 'Bearer', scope: 'offline_access' };
    }
    if (grant === 'refresh_token') {
      const keys = await renew(s('refresh_token'), s('client_id'));
      if (!keys) return bad('invalid_grant', 'The connection has ended or expired. Connect again.');
      return { ...keys, token_type: 'Bearer', scope: 'offline_access' };
    }
    return bad('unsupported_grant_type', 'Only authorization_code and refresh_token are supported.');
  });

  app.post('/connector/revoke', async (req, reply) => {
    if (!allow('rev|' + req.ip, 60)) return busy(reply);
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    if (b.token) await endByToken(String(b.token));
    return reply.status(200).send({});
  });

  /* ----------------------------------------------------- admin panel -- */
  app.get('/api/admin/connector', async (req, reply) => {
    if (!(await panelUser(req, reply))) return reply;
    return {
      ok: true, on: connectorOn(), url: resourceUrl(req), secure: resourceUrl(req).startsWith('https://'),
      sessions: await listSessions(), changes: await recentForPanel(20),
      limits: { cells: LIMITS.cells, proposalMinutes: Math.round(LIMITS.proposalMs / 60000), readsPerMinute: LIMITS.readsPerMinute, writesPerMinute: LIMITS.writesPerMinute }
    };
  });

  app.post('/api/admin/connector', async (req, reply) => {
    const me = await panelUser(req, reply);
    if (!me) return reply;
    const on = !!((req.body || {}) as any).on;
    if (on !== connectorOn()) {
      await setConnectorOn(on);
      await note(me, on ? 'connector.on' : 'connector.off', {});
    }
    return { ok: true, on: connectorOn() };
  });

  app.post('/api/admin/connector/disconnect', async (req, reply) => {
    const me = await panelUser(req, reply);
    if (!me) return reply;
    const b = (req.body || {}) as any;
    if (b.all) {
      const n = await endAll('ended by ' + me);
      if (n) await note(me, 'connector.disconnect', { all: true, sessions: n });
      return { ok: true, ended: n };
    }
    const done = await endSession(String(b.id || ''), 'ended by ' + me);
    if (done) await note(me, 'connector.disconnect', { session: String(b.id) });
    return { ok: true, ended: done ? 1 : 0 };
  });
}
