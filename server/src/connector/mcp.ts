/**
 * The connector's one address, /mcp: the Model Context Protocol over
 * "Streamable HTTP", answered with plain JSON, keeping nothing between calls.
 *
 * Claude speaks two generations of the protocol and may open with either:
 *   - revision 2026-07-28: no handshake; every call carries its version and
 *     the caller's abilities, and Claude first asks server/discover which
 *     versions are spoken here;
 *   - the revisions before it (2024-11-05 … 2025-11-25): an `initialize`
 *     handshake first, then the calls.
 * Both are answered here, from the same tools.
 *
 * Every call needs a key from the sign-in (store.ts), and is refused while
 * the connector is switched off.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { LIMITS, baseUrl, connectorOn, originAllowed, MCP_PATH } from './settings.js';
import { sessionByAccess, touch, countCall, type Session } from './store.js';
import { allow } from './limits.js';
import { SERVER_INFO, INSTRUCTIONS, toolList, toolNamed, isWrite, callTool } from './tools.js';

export const MODERN = '2026-07-28';
export const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const SUPPORTED = [MODERN, ...LEGACY];

const PV = 'io.modelcontextprotocol/protocolVersion';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const INFO = 'io.modelcontextprotocol/serverInfo';

/* Said to anyone who asks, signed in or not: so it says no more than this. */
export const OFF_MESSAGE = 'The Levanto connector is switched off.';

const rpcError = (id: unknown, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), error: { code, message, ...(data === undefined ? {} : { data }) } });

/** A header value that could not be sent as plain text comes wrapped (=?base64?…?=). */
function headerText(v: unknown): string {
  const s = String(Array.isArray(v) ? v[0] : v === undefined ? '' : v);
  const m = /^=\?base64\?(.*)\?=$/.exec(s);
  if (!m) return s;
  try { return Buffer.from(m[1], 'base64').toString('utf8'); } catch { return s; }
}

export function challenge(req: FastifyRequest, reply: FastifyReply, invalid: boolean): FastifyReply {
  const meta = baseUrl(req) + '/.well-known/oauth-protected-resource' + MCP_PATH;
  return reply.status(401)
    .header('WWW-Authenticate', 'Bearer ' + (invalid ? 'error="invalid_token", error_description="The connection has ended or expired. Connect again.", ' : '') + 'resource_metadata="' + meta + '"')
    .header('Cache-Control', 'no-store')
    .send(rpcError(undefined, 1401, invalid ? 'The connection has ended or expired. Connect again.' : 'Sign in to Levanto to use this connector.'));
}

async function signedIn(req: FastifyRequest, reply: FastifyReply): Promise<Session | null> {
  const h = String(req.headers.authorization || '');
  const token = /^bearer\s+/i.test(h) ? h.replace(/^bearer\s+/i, '').trim() : '';
  if (!token) { challenge(req, reply, false); return null; }
  const s = await sessionByAccess(token);
  if (!s) { challenge(req, reply, true); return null; }
  return s;
}

export async function mcpPost(req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  reply.header('Cache-Control', 'no-store');
  if (!originAllowed(String(req.headers.origin || ''), req)) return reply.status(403).send(rpcError(undefined, -32600, 'This page may not call the connector.'));
  if (!connectorOn()) return reply.status(503).header('Retry-After', '3600').send(rpcError(undefined, 1503, OFF_MESSAGE));
  const who = await signedIn(req, reply);
  if (!who) return reply;

  const msg: any = req.body;
  if (Array.isArray(msg)) return reply.status(400).send(rpcError(undefined, -32600, 'One message per request: batches are not part of the protocol any more.'));
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return reply.status(400).send(rpcError(undefined, -32600, 'Not a JSON-RPC 2.0 message.'));
  /* A notification, or an answer to something this server never asks: taken, nothing to say. */
  if (typeof msg.method !== 'string' || msg.id === undefined || msg.id === null) {
    if (typeof msg.method !== 'string' && msg.result === undefined && msg.error === undefined) return reply.status(400).send(rpcError(undefined, -32600, 'The message has no method.'));
    return reply.status(202).send();
  }
  const id = msg.id, method: string = msg.method;
  const params: any = msg.params && typeof msg.params === 'object' ? msg.params : {};
  const meta: any = params._meta && typeof params._meta === 'object' ? params._meta : {};
  const headerVersion = headerText(req.headers['mcp-protocol-version']);
  const modern = method !== 'initialize' && (meta[PV] !== undefined || headerVersion === MODERN);
  const ok = (result: Record<string, unknown>) => reply.status(200).send({ jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result, _meta: { [INFO]: SERVER_INFO } } : result });

  if (modern) {
    /* What an in-between proxy routes on (the headers) must be what is acted on (the body). */
    const mismatch = (what: string) => reply.status(400).send(rpcError(id, -32020, 'Header mismatch: ' + what));
    if (!headerVersion) return mismatch('the MCP-Protocol-Version header is missing.');
    if (typeof meta[PV] !== 'string') return reply.status(400).send(rpcError(id, -32602, 'The request is missing _meta["' + PV + '"].'));
    if (headerVersion !== meta[PV]) return mismatch('MCP-Protocol-Version header "' + headerVersion + '" does not match the body value "' + meta[PV] + '".');
    if (meta[PV] !== MODERN) return reply.status(400).send(rpcError(id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: meta[PV] }));
    const hm = headerText(req.headers['mcp-method']);
    if (!hm) return mismatch('the Mcp-Method header is missing.');
    if (hm !== method) return mismatch('Mcp-Method header "' + hm + '" does not match the body value "' + method + '".');
    if (method === 'tools/call') {
      const hn = headerText(req.headers['mcp-name']);
      if (!hn) return mismatch('the Mcp-Name header is missing.');
      if (hn !== String(params.name)) return mismatch('Mcp-Name header "' + hn + '" does not match the body value "' + String(params.name) + '".');
    }
    if (!meta[CAPS] || typeof meta[CAPS] !== 'object') return reply.status(400).send(rpcError(id, -32602, 'The request is missing _meta["' + CAPS + '"].'));
  } else if (headerVersion && !LEGACY.includes(headerVersion) && method !== 'initialize') {
    return reply.status(400).send(rpcError(id, -32022, 'Unsupported protocol version', { supported: SUPPORTED, requested: headerVersion }));
  }

  void touch(who.id, req.ip).catch(() => undefined);

  if (method === 'initialize') {
    const asked = String(params.protocolVersion || '');
    return ok({
      protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO, instructions: INSTRUCTIONS
    });
  }
  if (method === 'server/discover' && modern) {
    return ok({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ttlMs: 3600000, cacheScope: 'private' });
  }
  if (method === 'ping' && !modern) return ok({});
  if (method === 'tools/list') {
    return ok(modern ? { tools: toolList(), ttlMs: 300000, cacheScope: 'private' } : { tools: toolList() });
  }
  if (method === 'tools/call') {
    const name = String(params.name || '');
    if (!toolNamed(name)) return reply.status(200).send(rpcError(id, -32602, 'Unknown tool: ' + name));
    const write = isWrite(name);
    if (!allow((write ? 'w|' : 'r|') + who.id, write ? LIMITS.writesPerMinute : LIMITS.readsPerMinute)) {
      return ok({ content: [{ type: 'text', text: 'Too many calls in the last minute (' + (write ? LIMITS.writesPerMinute + ' changes' : LIMITS.readsPerMinute + ' reads') + ' a minute at most). Wait a minute and carry on.' }], isError: true });
    }
    void countCall(who.id).catch(() => undefined);
    const out = await callTool(who, name, params.arguments);
    return ok({ content: out.content, isError: out.isError });
  }
  /* Anything else the protocol has (prompts, resources, subscriptions) is not offered here. */
  return reply.status(modern ? 404 : 200).send(rpcError(id, -32601, 'Method not found: ' + method));
}
