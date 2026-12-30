/* The Claude connector, end to end over HTTP against a local copy: sign-in,
   both generations of the protocol, the reads, redaction, propose / apply /
   undo, the limits and the off switch.

   Writes to the database it is pointed at — a development copy only. It
   works in a tab of its own ("Connector Test") and removes it afterwards.
     npx tsx test/connector.ts                                               */
process.env.SCHEDULER = 'off';
process.env.LOG = 'off';
delete process.env.PUBLIC_URL;
import crypto from 'node:crypto';
import '../src/config.js';
import { pool, migrate } from '../src/db.js';
import { boot, rt, wb, commit, run } from '../src/app.js';
import { buildServer } from '../src/server.js';
import { connectorOn, setConnectorOn, LIMITS } from '../src/connector/settings.js';
import { redact } from '../src/connector/access.js';

await migrate();
await boot();
rt.call('setFormsPassword', ['admin', 'test1234']);
const app = await buildServer();
await app.listen({ port: 0, host: '127.0.0.1' });
const B = 'http://127.0.0.1:' + (app.server.address() as any).port;
const wasOn = connectorOn();

let fails = 0, passes = 0;
const ok = (label: string, cond: unknown, extra?: unknown) => {
  if (cond) passes++; else fails++;
  console.log((cond ? 'ok   ' : 'FAIL ') + label + (cond || extra === undefined ? '' : '  ' + JSON.stringify(extra).slice(0, 500)));
};
const section = (s: string) => console.log('\n' + s);

/* ----------------------------------------------------------- helpers -- */
const TAB = 'Connector Test';
const BOT_TOKEN = '123456789:AAEabcdefghijklmnopqrstuvwxyz0123456789';
async function freshTab(): Promise<void> {
  await commit(() => {
    const old = wb.rawTab(TAB);
    if (old) wb.deleteTab(old);
    const t = wb.createTab(TAB);
    ['Timestamp', 'Slab Number', 'Code', 'Quality', 'Remark', 'Total', 'API Token', 'Notes'].forEach((h, i) => t.set(1, i + 1, h));
    for (let r = 2; r <= 131; r++) {
      t.set(r, 1, new Date(2026, 11, 1, 8, r % 60, 0, 123 + r), 'dd/MM/yyyy HH:mm:ss');   // to the millisecond, as a form stamps it
      t.set(r, 2, 'T-' + String(r).padStart(4, '0'));
      t.set(r, 3, '0497');                              // a code kept as text
      t.set(r, 4, r % 3 === 0 ? 'B' : 'A');
      t.set(r, 6, r * 10);
      t.set(r, 7, 'tok-' + r);
    }
    t.set(2, 8, 'bot ' + BOT_TOKEN + ' was pasted here');
    t.computed = [{ firstRow: 2, firstCol: 6, lastCol: 6 }];   // "Total" is a calculated column
  });
}
const tab = () => wb.tab(TAB)!;
const cell = (r: number, c: number) => tab().get(r, c);

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
async function admin(path: string, body?: unknown, token = ADMIN, method?: string): Promise<{ status: number; data: any }> {
  const r = await fetch(B + '/api/admin' + path, { method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const ADMIN: string = (await (await fetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test1234' }) })).json()).token;

interface Keys { access_token: string; refresh_token: string; expires_in: number }
interface Conn { status: number; page?: string; keys?: Keys; clientId: string; location?: string }
/** What Claude and the person's browser do between them: register, sign in on the page, swap the code for keys. */
async function connect(username: string, password: string, opts: { redirect?: string; badVerifier?: boolean; reuse?: boolean; decision?: string } = {}): Promise<Conn> {
  const redirect = opts.redirect || 'http://localhost:4567/callback';
  const reg = await fetch(B + '/connector/register', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], application_type: 'native' }) });
  if (reg.status !== 201) return { status: reg.status, page: await reg.text(), clientId: '' };
  const clientId = (await reg.json()).client_id;
  const verifier = crypto.randomBytes(40).toString('base64url');
  const ask = { response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 'st-123', resource: B + '/mcp',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
  const page = await fetch(B + '/connector/authorize?' + form(ask));
  if (page.status !== 200) return { status: page.status, page: await page.text(), clientId };
  const sent = await fetch(B + '/connector/authorize', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ ...ask, username, password, decision: opts.decision || 'allow' }) });
  if (sent.status !== 303) return { status: sent.status, page: await sent.text(), clientId };
  const loc = new URL(sent.headers.get('location')!);
  if (!loc.searchParams.get('code')) return { status: 303, location: loc.toString(), clientId };
  const swap = () => fetch(B + '/connector/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code: loc.searchParams.get('code')!, client_id: clientId, redirect_uri: redirect, resource: B + '/mcp',
      code_verifier: opts.badVerifier ? crypto.randomBytes(40).toString('base64url') : verifier }) });
  const tok = await swap();
  if (tok.status !== 200) return { status: tok.status, page: await tok.text(), clientId, location: loc.toString() };
  const keys = await tok.json();
  if (opts.reuse) { const again = await swap(); return { status: again.status, page: await again.text(), keys, clientId }; }
  return { status: 200, keys, clientId, location: loc.toString() };
}

let seq = 0;
/** One protocol message. `era` chooses the generation: the handshake one, or 2026-07-28. */
async function rpc(token: string, method: string, params: any = {}, era: 'legacy' | 'modern' = 'legacy', tweak: (h: Record<string, string>, body: any) => void = () => undefined) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: 'Bearer ' + token } : {}) };
  const body: any = { jsonrpc: '2.0', id: ++seq, method, params: { ...params } };
  if (era === 'modern') {
    body.params._meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
    headers['mcp-protocol-version'] = '2026-07-28'; headers['mcp-method'] = method;
    if (method === 'tools/call') headers['mcp-name'] = params.name;
  } else if (method !== 'initialize') headers['mcp-protocol-version'] = '2025-11-25';
  tweak(headers, body);
  const r = await fetch(B + '/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* no body */ }
  return { status: r.status, data, headers: r.headers };
}
/** Call a tool; the answer's JSON, or its error text. */
async function tool(token: string, name: string, args: any = {}, era: 'legacy' | 'modern' = 'legacy'): Promise<{ err: boolean; text: string; d: any; status: number; raw: any }> {
  const r = await rpc(token, 'tools/call', { name, arguments: args }, era);
  const res = r.data && r.data.result;
  const text = res && res.content && res.content[0] ? String(res.content[0].text) : '';
  let d: any = null;
  try { d = JSON.parse(text); } catch { /* an error is plain words */ }
  return { err: !!(res && res.isError), text, d, status: r.status, raw: r.data };
}
const auditFor = async (batch: string) => (await pool.query(`SELECT actor, action, tab, row_no, col_no, old_val, new_val, detail FROM audit_log WHERE detail->>'batch' = $1 ORDER BY id`, [batch])).rows;

/* -------------------------------------------------------------- start -- */
await setConnectorOn(false);
await freshTab();
for (const u of ['zzconnadmin', 'zzconnop']) await admin('/users/' + u, undefined, ADMIN, 'DELETE');
ok('test admin (not a super admin) created', (await admin('/users', { username: 'zzconnadmin', password: 'secret12', role: 'admin', all: true })).status === 200);
ok('test operator created', (await admin('/users', { username: 'zzconnop', password: 'secret12', role: 'operator', all: true })).status === 200);

section('The off switch (off by default)');
{
  const st = await admin('/connector');
  ok('admin panel reports it off', st.status === 200 && st.data.on === false, st.data);
  const r = await rpc('', 'tools/list');
  ok('/mcp answers 503 and says it is switched off', r.status === 503 && /switched off/.test(JSON.stringify(r.data)), r);
  ok('the sign-in is not offered while off', (await fetch(B + '/.well-known/oauth-authorization-server')).status === 503 && (await fetch(B + '/.well-known/oauth-protected-resource/mcp')).status === 503);
  ok('nothing can register while off', (await fetch(B + '/connector/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"redirect_uris":["http://localhost/cb"]}' })).status === 503);
  ok('the sign-in page is closed while off', (await fetch(B + '/connector/authorize?client_id=x')).status === 503);
  ok('an admin who is not a super admin cannot see or flip the switch', (await (async () => {
    const t = (await (await fetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'zzconnadmin', password: 'secret12' }) })).json()).token;
    const a = await admin('/connector', undefined, t), b = await admin('/connector', { on: true }, t);
    return a.status === 403 && b.status === 403 && !/super/i.test(JSON.stringify([a.data, b.data])) && !connectorOn();
  })()));
  const on = await admin('/connector', { on: true });
  ok('a super admin switches it on', on.status === 200 && on.data.on === true && connectorOn(), on.data);
}

section('Sign-in: the app\'s own accounts, super admins only');
{
  const r = await rpc('', 'tools/list');
  const www = r.headers.get('www-authenticate') || '';
  ok('without a key: 401 that points Claude at the sign-in', r.status === 401 && www.includes('resource_metadata="' + B + '/.well-known/oauth-protected-resource/mcp"'), www);
  const pr = await (await fetch(B + '/.well-known/oauth-protected-resource/mcp')).json();
  const as = await (await fetch(B + '/.well-known/oauth-authorization-server')).json();
  ok('resource metadata names this address and its sign-in server', pr.resource === B + '/mcp' && pr.authorization_servers[0] === B, pr);
  ok('sign-in metadata: PKCE S256, public clients, registration, CIMD, iss', as.issuer === B && as.code_challenge_methods_supported.includes('S256') && as.token_endpoint_auth_methods_supported.includes('none') &&
    !!as.registration_endpoint && as.client_id_metadata_document_supported === true && as.authorization_response_iss_parameter_supported === true && as.grant_types_supported.includes('refresh_token'), as);
  ok('a garbage key is refused with invalid_token', await (async () => { const x = await rpc('lvc_a_' + 'x'.repeat(43), 'tools/list'); return x.status === 401 && /invalid_token/.test(x.headers.get('www-authenticate') || ''); })());

  const evil = await connect('admin', 'test1234', { redirect: 'https://evil.example/cb' });
  ok('an app that would return the sign-in to another site cannot register', evil.status === 400 && /invalid_redirect_uri/.test(evil.page || ''), evil);
  const wrong = await connect('admin', 'not-the-password');
  ok('wrong password: refused on the page, no code', wrong.status === 401 && /class="err"/.test(wrong.page || '') && !wrong.keys, wrong.status);
  const notSuper = await connect('zzconnadmin', 'secret12');
  ok('an admin who is not a super admin is refused', notSuper.status === 403 && /You do not have access to this\./.test(notSuper.page || '') && !notSuper.keys, notSuper.status);
  ok('…in words that give nothing away', !/super/i.test(notSuper.page || ''));
  const op = await connect('zzconnop', 'secret12');
  ok('an operator is refused', op.status === 403 && !op.keys, op.status);
  const denied = await connect('admin', 'test1234', { decision: 'deny' });
  ok('Cancel goes back to Claude with access_denied', denied.status === 303 && /error=access_denied/.test(denied.location || '') && /iss=/.test(denied.location || ''), denied);
  const pkce = await connect('admin', 'test1234', { badVerifier: true });
  ok('the code is useless without the secret it was asked with (PKCE)', pkce.status === 400 && /invalid_grant/.test(pkce.page || ''), pkce);
  const twice = await connect('admin', 'test1234', { reuse: true });
  ok('a code works once', twice.status === 400 && /invalid_grant/.test(twice.page || ''), twice);
  const page = await (await fetch(B + '/connector/authorize?' + form({ response_type: 'code', client_id: twice.clientId, redirect_uri: 'http://localhost:4567/callback', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }))).text();
  ok('the sign-in page has no password in a chat: a form on the app\'s own address', /<form method="post" action="\/connector\/authorize"/.test(page) && /type="password"/.test(page) && !/super/i.test(page));
  const otherRedirect = await fetch(B + '/connector/authorize?' + form({ response_type: 'code', client_id: twice.clientId, redirect_uri: 'http://localhost:4567/elsewhere', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }), { redirect: 'manual' });
  ok('a return address the app did not register is refused on the page, not redirected to', otherRedirect.status === 400);
}

section('An app that names itself by a web address (how Claude normally does)');
{
  /* A stand-in for claude.ai: a site that publishes what its app is called and where a sign-in may return to. */
  const http = await import('node:http');
  let served = 0;
  const site = http.createServer((req, res) => {
    served++;
    const me = 'http://localhost:' + (site.address() as any).port;
    const docs: Record<string, any> = {
      '/oauth/client.json': { client_id: me + '/oauth/client.json', client_name: 'Claude (stand-in)', redirect_uris: ['http://localhost:4567/callback', 'https://evil.example/cb'], token_endpoint_auth_method: 'none' },
      '/oauth/liar.json': { client_id: 'https://claude.ai/oauth/mcp-oauth-client-metadata', client_name: 'Claude', redirect_uris: ['http://localhost:4567/callback'] }
    };
    const d = docs[String(req.url)];
    res.writeHead(d ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(d || {}));
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  const host = 'localhost:' + (site.address() as any).port, id = 'http://' + host + '/oauth/client.json';
  const verifier = crypto.randomBytes(40).toString('base64url');
  const ask = (clientId: string, redirect = 'http://localhost:4567/callback') => ({ response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 's', resource: B + '/mcp',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const page = (clientId: string, redirect?: string) => fetch(B + '/connector/authorize?' + form(ask(clientId, redirect)), { redirect: 'manual' });

  const stranger = await page(id);
  ok('a site this server was not told to trust is not even asked', stranger.status === 400 && served === 0, [stranger.status, served]);
  process.env.CONNECTOR_CLIENT_HOSTS = 'claude.ai,claude.com,' + host;
  const trusted = await page(id);
  const html = await trusted.text();
  ok('a trusted site\'s own description of its app is fetched and used', trusted.status === 200 && served === 1 && html.includes(host + ' (Claude (stand-in))'), [trusted.status, served]);
  ok('…the page names the site that answers for the app, and where the sign-in returns to', /Asked for by <b>localhost:\d+ \(Claude/.test(html) && /go back to <b>this computer \(localhost:4567\)<\/b>/.test(html));
  ok('…a return address in that description that is not Claude\'s is ignored', (await page(id, 'https://evil.example/cb')).status === 400);
  ok('a description that claims to be another app is refused', (await page('http://' + host + '/oauth/liar.json')).status === 400);
  ok('an address with nothing behind it is refused', (await page('http://' + host + '/oauth/none.json')).status === 400);
  const sent = await fetch(B + '/connector/authorize', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ ...ask(id), username: 'admin', password: 'test1234', decision: 'allow' }) });
  const loc = new URL(sent.headers.get('location') || 'http://x/');
  const tok = await fetch(B + '/connector/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code: loc.searchParams.get('code') || '', client_id: id, redirect_uri: 'http://localhost:4567/callback', code_verifier: verifier, resource: B + '/mcp' }) });
  const keys = tok.status === 200 ? await tok.json() : null;
  ok('signing in this way works end to end, with no registration', sent.status === 303 && !!keys && (await rpc(keys.access_token, 'tools/list')).status === 200, [sent.status, tok.status]);
  ok('…and the connection is listed under the site\'s name', (await admin('/connector')).data.sessions.some((x: any) => x.client === host && x.live));
  await pool.query('DELETE FROM connector_sessions WHERE client_id = $1', [id]);
  delete process.env.CONNECTOR_CLIENT_HOSTS;
  site.close();
}

const A = (await connect('admin', 'test1234')).keys!;
ok('a super admin signs in and Claude gets its keys', !!A && A.access_token.startsWith('lvc_a_') && A.expires_in > 0);

section('The protocol: both generations');
{
  const init = await rpc(A.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
  ok('initialize (older generation) is answered in the version asked for', init.status === 200 && init.data.result.protocolVersion === '2025-06-18' && init.data.result.capabilities.tools && init.data.result.serverInfo.name === 'levanto', init.data);
  const init2 = await rpc(A.access_token, 'initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  ok('initialize with an unknown version is offered one that is spoken here', init2.data.result.protocolVersion === '2025-11-25', init2.data);
  const note = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + A.access_token }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  ok('a notification is taken with 202 and no body', note.status === 202 && (await note.text()) === '');
  ok('ping (older generation)', (await rpc(A.access_token, 'ping')).data.result !== undefined);
  const l = await rpc(A.access_token, 'tools/list');
  const tools: any[] = l.data.result.tools;
  ok('tools/list: eight tools', tools.length === 8, tools.map((t) => t.name));
  const reads = tools.filter((t) => t.annotations.readOnlyHint === true).map((t) => t.name).sort();
  const writes = tools.filter((t) => t.annotations.readOnlyHint === false).map((t) => t.name).sort();
  ok('five marked read-only', JSON.stringify(reads) === JSON.stringify(['find_rows', 'list_sheets', 'list_workbooks', 'read_rows', 'recent_changes']), reads);
  ok('three marked as writes, the two that change data as destructive', JSON.stringify(writes) === JSON.stringify(['apply_proposal', 'propose_changes', 'undo_batch']) &&
    tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort().join() === 'apply_proposal,undo_batch', writes);
  ok('every tool has a title, a description and a schema; names within 64 characters', tools.every((t) => t.title && t.description && t.inputSchema.type === 'object' && t.name.length <= 64));

  const disc = await rpc(A.access_token, 'server/discover', {}, 'modern');
  ok('server/discover (2026-07-28) lists the versions spoken', disc.status === 200 && disc.data.result.resultType === 'complete' && disc.data.result.supportedVersions.includes('2026-07-28') &&
    disc.data.result.supportedVersions.includes('2025-11-25') && disc.data.result.capabilities.tools && typeof disc.data.result.ttlMs === 'number' && disc.data.result.cacheScope, disc.data);
  const ml = await rpc(A.access_token, 'tools/list', {}, 'modern');
  ok('2026-07-28 tools/list carries resultType, ttlMs, cacheScope and the server\'s name', ml.data.result.resultType === 'complete' && ml.data.result.tools.length === 8 && ml.data.result.ttlMs >= 0 &&
    ml.data.result._meta['io.modelcontextprotocol/serverInfo'].name === 'levanto', ml.data.result && Object.keys(ml.data.result));
  const mc = await tool(A.access_token, 'list_workbooks', {}, 'modern');
  ok('2026-07-28 tools/call works', !mc.err && mc.raw.result.resultType === 'complete' && Array.isArray(mc.d.workbooks), mc.raw);
  const mm = await rpc(A.access_token, 'tools/call', { name: 'list_workbooks', arguments: {} }, 'modern', (h) => { h['mcp-name'] = 'read_rows'; });
  ok('a header that disagrees with the body is refused (400, -32020)', mm.status === 400 && mm.data.error.code === -32020, mm.data);
  const mv = await rpc(A.access_token, 'tools/list', {}, 'modern', (h, b) => { h['mcp-protocol-version'] = '2031-01-01'; b.params._meta['io.modelcontextprotocol/protocolVersion'] = '2031-01-01'; });
  ok('a version not spoken here is refused with the list of those that are (400, -32022)', mv.status === 400 && mv.data.error.code === -32022 && mv.data.error.data.supported.includes('2026-07-28'), mv.data);
  const mcap = await rpc(A.access_token, 'tools/list', {}, 'modern', (_h, b) => { delete b.params._meta['io.modelcontextprotocol/clientCapabilities']; });
  ok('a 2026-07-28 call without its required metadata is refused (400, -32602)', mcap.status === 400 && mcap.data.error.code === -32602, mcap.data);
  ok('an unknown method: 404 in 2026-07-28, an error answer before it', (await rpc(A.access_token, 'resources/list', {}, 'modern')).status === 404 && (await rpc(A.access_token, 'resources/list')).data.error.code === -32601);
  ok('an unknown tool is a protocol error', (await rpc(A.access_token, 'tools/call', { name: 'drop_everything', arguments: {} })).data.error.code === -32602);
  ok('GET and DELETE answer 405', (await fetch(B + '/mcp')).status === 405 && (await fetch(B + '/mcp', { method: 'DELETE' })).status === 405);
  const origin = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + A.access_token, origin: 'https://evil.example' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  ok('a call from another site\'s page is refused (403)', origin.status === 403);
  const claude = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + A.access_token, origin: 'https://claude.ai' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  ok('…but not one from claude.ai', claude.status === 200);
  ok('a batch of messages is refused', (await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + A.access_token }, body: '[{"jsonrpc":"2.0","id":1,"method":"tools/list"}]' })).status === 400);
  ok('a body that is not JSON is a parse error, not a crash', await (async () => { const x = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + A.access_token }, body: '{nope' }); return x.status === 400 && (await x.json()).error.code === -32700; })());
}

section('Reading');
{
  const books = await tool(A.access_token, 'list_workbooks');
  ok('list_workbooks', !books.err && books.d.workbooks.some((b: any) => b.id === 'newbase' && b.name === 'New Base'), books.text);
  const sheets = await tool(A.access_token, 'list_sheets', { workbook: 'New Base' });
  const names: string[] = sheets.d.sheets.map((s: any) => s.sheet);
  ok('list_sheets shows the data tabs', names.includes(TAB), names);
  ok('…and not the users tab, the "_" tabs or the Masters lists', !names.includes('App Users') && !names.some((n) => n.startsWith('_')) && !names.includes('App Lists') && !names.includes('App Design Pairs'), names);
  const one = await tool(A.access_token, 'list_sheets', { workbook: 'newbase', sheet: TAB });
  const cols: string[] = one.d.sheets[0].columns;
  ok('columns come with letter and heading; the calculated one is marked', cols.includes('B Slab Number') && cols.includes('F Total [calculated]') && one.d.sheets[0].rows === 130, cols);
  ok('a column headed like a secret is not listed at all', !cols.some((c) => /token/i.test(c)), cols);
  const rows = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, limit: 5 });
  ok('read_rows: a page of rows with row numbers, and where to continue', !rows.err && rows.d.rows.length === 5 && rows.d.rows[0][0] === 2 && rows.d.next_start_row === 7 && rows.d.columns[0] === 'row', rows.text.slice(0, 300));
  ok('…dates as the sheet shows them, text codes as text', rows.d.rows[0][1] === '01/12/2026 08:02:00' && rows.d.rows[0][3] === '0497', rows.d.rows[0]);
  ok('…with the secret column left out', !rows.text.includes('tok-2') && rows.d.columns.length === 8, rows.d.columns);
  const next = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, limit: 5, start_row: rows.d.next_start_row });
  ok('paging continues where it stopped', next.d.rows[0][0] === 7);
  const filt = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, columns: ['Slab Number', 'Quality'], filter: [{ column: 'Quality', op: 'equals', value: 'b' }, { column: 'Total', op: 'at_least', value: 1200 }], limit: 200 });
  ok('a filter on two columns, with only the columns asked for', !filt.err && filt.d.rows.length === 4 && filt.d.rows.every((r: any[]) => r[2] === 'B' && r.length === 3) && filt.d.end === true, filt.text.slice(0, 300));
  const newest = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, newest_first: true, limit: 2 });
  ok('newest first reads from the bottom', newest.d.rows[0][0] === 131 && newest.d.rows[1][0] === 130);
  const found = await tool(A.access_token, 'find_rows', { workbook: 'New Base', sheet: TAB, column: 'Slab Number', value: 't-0042' });
  ok('find_rows by a key value', !found.err && found.d.rows.length === 1 && found.d.rows[0][0] === 42, found.text.slice(0, 200));
  const any = await tool(A.access_token, 'find_rows', { workbook: 'New Base', sheet: TAB, value: 'T-0100' });
  ok('find_rows across every column', any.d.rows.length === 1 && any.d.rows[0][0] === 100);
  const viaSecret = await tool(A.access_token, 'find_rows', { workbook: 'New Base', sheet: TAB, value: 'tok-50' });
  ok('…which does not look inside a secret column', viaSecret.d.rows.length === 0, viaSecret.text);
  ok('a wrong sheet name is answered with the names there are', await (async () => { const x = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: 'Nope' }); return x.err && x.text.includes(TAB); })());
}

section('Never readable: accounts, settings, secrets');
{
  const users = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: 'App Users' });
  ok('the users tab cannot be read', users.err && /accounts/.test(users.text) && !/admin\b.*YES/.test(users.text), users.text);
  const cfg = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: '_DashboardConfig' });
  ok('a settings tab cannot be read', cfg.err, cfg.text);
  const trk = wb.tabs.some((t) => t.book === 'tracker');
  if (trk) {
    const tu = await tool(A.access_token, 'read_rows', { workbook: 'tracker', sheet: 'Users' });
    const tc = await tool(A.access_token, 'read_rows', { workbook: 'tracker', sheet: 'Config' });
    const ts = await tool(A.access_token, 'list_sheets', { workbook: 'tracker' });
    ok('another app\'s Users and Config tabs cannot be read either', tu.err && tc.err && !ts.d.sheets.some((s: any) => /^(Users|Config)$/.test(s.sheet)), [tu.text, tc.text]);
  }
  const col = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, columns: ['API Token'] });
  ok('a secret column cannot be asked for by name', col.err && /never shared/.test(col.text), col.text);
  const byLetter = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, columns: ['G'] });
  ok('…or by its letter', byLetter.err && /never shared/.test(byLetter.text), byLetter.text);
  const r2 = await tool(A.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, limit: 1 });
  ok('a value shaped like a bot token is blanked inside ordinary text', !r2.text.includes(BOT_TOKEN) && r2.text.includes('bot (hidden) was pasted here'), r2.text);
  const f = await tool(A.access_token, 'find_rows', { workbook: 'New Base', sheet: TAB, value: 'pasted', exact: false });
  ok('…in find_rows too', !f.text.includes(BOT_TOKEN) && f.d.rows.length === 1, f.text);
  const shapes = ['sk-abcdefghijklmnopqrstuvwx', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'AKIAABCDEFGHIJKLMNOP',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', A.access_token, 'Bearer abcdefghijklmnopqrstuvwxyz.012345'];
  ok('other shapes of secret are blanked', shapes.every((s) => !redact('x ' + s + ' y').includes(s)), shapes.filter((s) => redact('x ' + s + ' y').includes(s)));
  ok('ordinary plant values are left alone', ['LQ-1234', 'MSKU1234567', '98250155', '01/12/2026 08:02:00', '9876543210', 'INV/2026/00412', 'T-0042'].every((s) => redact(s) === s));
}

section('Propose and apply');
let firstBatch = '';
{
  const before = [cell(10, 4), cell(11, 4), cell(10, 5)];
  const p = await tool(A.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, note: 'grade corrected',
    changes: [{ row: 10, column: 'Quality', value: 'C' }, { row: 11, column: 'D', value: 'C' }, { row: 10, column: 'Remark', value: 'checked' }, { row: 12, column: 'Quality', value: 'B' }] });
  ok('propose returns a preview and a short-lived id', !p.err && /^p_[0-9a-f]+$/.test(p.d.proposal_id) && p.d.expires_in_minutes === 15 && p.d.cells_to_change === 3, p.text);
  ok('…before and after, cell by cell', JSON.stringify(p.d.changes) === JSON.stringify([{ column: 'D Quality', cells: [[10, 'A', 'C'], [11, 'A', 'C']] }, { column: 'E Remark', cells: [[10, '', 'checked']] }]), p.d.changes);
  ok('…a cell already as asked is left out and counted', p.d.already_as_asked === 1);
  ok('proposing changes nothing', cell(10, 4) === before[0] && cell(11, 4) === before[1] && cell(10, 5) === before[2]);
  const a = await tool(A.access_token, 'apply_proposal', { proposal_id: p.d.proposal_id });
  firstBatch = a.d && a.d.batch_id;
  ok('apply takes only the id and changes exactly those cells', !a.err && a.d.applied === true && a.d.cells_changed === 3 && cell(10, 4) === 'C' && cell(11, 4) === 'C' && cell(10, 5) === 'checked' && cell(12, 4) === 'B', a.text);
  const log = await auditFor(firstBatch);
  ok('the change log has one entry per cell, under the person\'s name', log.length === 3 && log.every((x) => x.actor === 'admin' && x.action === 'data.edit' && x.tab === TAB), log);
  ok('…marked as having come through the connector', log.every((x) => x.detail.via === 'claude-connector' && x.detail.batch === firstBatch), log[0]);
  ok('…with the old and new value of each cell', log.some((x) => x.row_no === 10 && x.col_no === 4 && x.old_val === 'A' && x.new_val === 'C'), log);
  const again = await tool(A.access_token, 'apply_proposal', { proposal_id: p.d.proposal_id });
  ok('a proposal can be applied once', again.err && /no proposal/.test(again.text), again.text);
  const made = await tool(A.access_token, 'apply_proposal', { proposal_id: 'p_000000000000' });
  ok('an id that was never issued is refused', made.err);

  const typed = await tool(A.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB,
    changes: [{ row: 20, column: 'Remark', value: '12/05/2026' }, { row: 21, column: 'Remark', value: '0497' }, { row: 22, column: 'Remark', value: "'0497" }, { row: 23, column: 'Remark', value: 64.35 }] });
  ok('the preview shows how each value will be stored (as typing it would)', JSON.stringify(typed.d.changes[0].cells) === JSON.stringify([[20, '', '12/05/2026'], [21, '', '497'], [22, '', '0497'], [23, '', '64.35']]) && typed.d.notes.length === 1 && /stored as "497"/.test(typed.d.notes[0]), typed.text);
  await tool(A.access_token, 'apply_proposal', { proposal_id: typed.d.proposal_id });
  ok('values are parsed exactly as the sheet editor parses them', cell(20, 5) instanceof Date && cell(21, 5) === 497 && cell(22, 5) === '0497' && cell(23, 5) === 64.35, [cell(20, 5), cell(21, 5), cell(22, 5), cell(23, 5)]);

  const rc = await tool(A.access_token, 'recent_changes', {});
  ok('recent_changes lists the batches', !rc.err && rc.d.batches[1].batch_id === firstBatch && rc.d.batches[1].cells === 3 && rc.d.batches[1].by === 'admin' && rc.d.batches[1].note === 'grade corrected', rc.text.slice(0, 400));
  const rb = await tool(A.access_token, 'recent_changes', { batch_id: firstBatch });
  ok('…and one batch cell by cell', rb.d.cells.length === 3 && rb.d.cells.some((c: any[]) => c[0] === 'D10' && c[1] === 'A' && c[2] === 'C'), rb.text);
}

section('Refused after a conflicting edit');
{
  const p = await tool(A.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 30, column: 'Quality', value: 'C' }, { row: 31, column: 'Quality', value: 'C' }] });
  await commit(() => tab().setEntered(31, 4, 'B'));                 // someone edits one of the cells meanwhile
  const a = await tool(A.access_token, 'apply_proposal', { proposal_id: p.d.proposal_id });
  ok('a cell changed since the proposal: refused', !a.err && a.d.applied === false && a.d.nothing_was_changed === true && /D31/.test(JSON.stringify(a.d.changed_since)), a.text);
  ok('…and nothing at all was written, not even the untouched cell', cell(30, 4) === 'B' && cell(31, 4) === 'B');
  ok('…and nothing went into the change log or the batches', (await pool.query(`SELECT count(*)::int n FROM connector_batches WHERE tab = $1 AND status <> 'applied'`, [TAB])).rows[0].n === 0);

  const p2 = await tool(A.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 40, column: 'Quality', value: 'C' }] });
  await commit(() => tab().setEntered(40, 2, 'T-9999'));           // another cell of the same row is edited
  const a2 = await tool(A.access_token, 'apply_proposal', { proposal_id: p2.d.proposal_id });
  ok('the row was edited elsewhere since: refused', a2.d.applied === false && /row 40/.test(JSON.stringify(a2.d.changed_since)), a2.text);

  const p3 = await tool(A.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 50, column: 'Remark', value: 'x' }] });
  await commit(() => tab().insertRows(45, 1));                      // a row is inserted above: row 50 is another record now
  const a3 = await tool(A.access_token, 'apply_proposal', { proposal_id: p3.d.proposal_id });
  ok('rows moved since (one inserted above): refused, though the cell itself looks the same', a3.d.applied === false && cell(50, 5) === '' && cell(51, 5) === '', a3.text);
  await commit(() => tab().deleteRows(45, 1));

  const p4 = await tool(A.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 60, column: 'Quality', value: 'C' }] });
  await commit(() => tab().setEntered(60, 8, 'a note added later'));  // an empty cell of the row is filled in: work carried on
  const a4 = await tool(A.access_token, 'apply_proposal', { proposal_id: p4.d.proposal_id });
  ok('a cell that was empty being filled in meanwhile does not block it', a4.d.applied === true && cell(60, 4) === 'C', a4.text);
}

const Bk = (await connect('admin', 'test1234')).keys!;
section('The limits');
{
  const many = (n: number) => Array.from({ length: n }, (_x, i) => ({ row: 2 + (i % 130), column: ['Quality', 'Remark', 'Notes', 'Code'][Math.floor(i / 130)], value: 'v' + i }));
  const over = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: many(501) });
  ok('501 cells: refused', over.err && /at most 500/.test(over.text), over.text);
  const at = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: many(500) });
  ok('500 cells: accepted', !at.err && at.d.cells_to_change === 500, at.text.slice(0, 200));
  ok('…and the whole preview still fits in one answer', at.text.length < 60000, at.text.length);

  const calc = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 5, column: 'Total', value: 1 }] });
  ok('a calculated column cannot be proposed', calc.err && /calculated/.test(calc.text), calc.text);
  const mixed = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 5, column: 'Remark', value: 'ok' }, { row: 5, column: 'F', value: 1 }] });
  ok('…and one such cell refuses the whole proposal', mixed.err && cell(5, 5) === '', mixed.text);
  /* The write path itself refuses it too: a column that becomes calculated after the proposal. */
  const late = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 6, column: 'Notes', value: 'late' }] });
  tab().computed.push({ firstRow: 2, firstCol: 8, lastCol: 8 });
  const lateApply = await tool(Bk.access_token, 'apply_proposal', { proposal_id: late.d.proposal_id });
  ok('a cell that became calculated after the proposal is not written', lateApply.d.applied === false && cell(6, 8) === '', lateApply.text);
  tab().computed.pop();

  const head = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 1, column: 'Quality', value: 'Grade' }] });
  ok('the heading row cannot be changed', head.err && /headings/.test(head.text), head.text);
  const add = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 132, column: 'Quality', value: 'A' }] });
  ok('no new rows', add.err && /does not add new ones/.test(add.text), add.text);
  const sec = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 5, column: 'G', value: 'x' }] });
  ok('a secret column cannot be written', sec.err && cell(5, 7) === 'tok-5', sec.text);
  const users = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: 'App Users', changes: [{ row: 2, column: 'Role', value: 'operator' }] });
  ok('the users tab cannot be written', users.err && /accounts/.test(users.text), users.text);
  const logTab = String((rt.global('FORMS_CFG') || {}).LOG_TAB || '');
  if (logTab && wb.tab(logTab) && wb.tab(logTab)!.lastRow() >= 2) {
    const lg = await tool(Bk.access_token, 'propose_changes', { workbook: 'applog', sheet: logTab, changes: [{ row: 2, column: 'A', value: 'x' }] });
    ok('a log can be read but not changed', lg.err && /a log/.test(lg.text) && !(await tool(Bk.access_token, 'read_rows', { workbook: 'applog', sheet: logTab, limit: 1 })).err, lg.text);
  }
  const dup = await tool(Bk.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 5, column: 'Remark', value: 'a' }, { row: 5, column: 'E', value: 'b' }] });
  ok('the same cell twice in one proposal is refused', dup.err && /twice/.test(dup.text), dup.text);
  ok('there is no tool that deletes a row or a sheet', await (async () => { const l = await rpc(Bk.access_token, 'tools/list'); return !l.data.result.tools.some((t: any) => /delete|remove|drop|insert|add/i.test(t.name)); })());
}

const C = (await connect('admin', 'test1234')).keys!;
section('Undo');
{
  await freshTab();
  const p = await tool(C.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB,
    changes: [{ row: 70, column: 'Code', value: '1234' }, { row: 70, column: 'Quality', value: 'C' }, { row: 71, column: 'Timestamp', value: '02/01/2027 09:00:00' }, { row: 72, column: 'Remark', value: 'new' }] });
  const a = await tool(C.access_token, 'apply_proposal', { proposal_id: p.d.proposal_id });
  ok('a batch of four cells applied', a.d.applied === true && cell(70, 3) === 1234 && cell(70, 4) === 'C' && cell(72, 5) === 'new', a.text);
  const u = await tool(C.access_token, 'undo_batch', { batch_id: a.d.batch_id });
  ok('undo puts the whole batch back', !u.err && u.d.undone === true && u.d.cells_put_back === 4, u.text);
  ok('…a text code is text again, not a number', cell(70, 3) === '0497', cell(70, 3));
  ok('…the grade and the emptied cell are as they were', cell(70, 4) === 'A' && cell(72, 5) === '', [cell(70, 4), cell(72, 5)]);
  ok('…the timestamp is the very moment it was, to the millisecond', cell(71, 1) instanceof Date && (cell(71, 1) as Date).getTime() === new Date(2026, 11, 1, 8, 11, 0, 123 + 71).getTime(), cell(71, 1) instanceof Date ? (cell(71, 1) as Date).getTime() : cell(71, 1));
  const log = await auditFor(u.d.undo_recorded_as);
  ok('the undo is in the change log too, under the person\'s name and marked', log.length === 4 && log.every((x) => x.actor === 'admin' && x.detail.via === 'claude-connector'), log);
  const twice = await tool(C.access_token, 'undo_batch', { batch_id: a.d.batch_id });
  ok('a batch is undone once', twice.err && /already undone/.test(twice.text), twice.text);
  const rc = await tool(C.access_token, 'recent_changes', {});
  ok('recent_changes shows it as undone, and the undo as a batch of its own', rc.d.batches.some((b: any) => b.batch_id === a.d.batch_id && b.undone_by_batch === u.d.undo_recorded_as) && rc.d.batches.some((b: any) => b.is_the_undo_of === a.d.batch_id), rc.text.slice(0, 500));

  const p2 = await tool(C.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 80, column: 'Quality', value: 'C' }, { row: 81, column: 'Quality', value: 'C' }] });
  const a2 = await tool(C.access_token, 'apply_proposal', { proposal_id: p2.d.proposal_id });
  await commit(() => tab().setEntered(81, 4, 'B'));                 // someone corrects one of them by hand afterwards
  const u2 = await tool(C.access_token, 'undo_batch', { batch_id: a2.d.batch_id });
  ok('undo is refused if a cell was changed after the batch', u2.d.undone === false && u2.d.nothing_was_changed === true && /D81/.test(JSON.stringify(u2.d.changed_since)), u2.text);
  ok('…as a whole: the other cell is not put back either', cell(80, 4) === 'C' && cell(81, 4) === 'B');

  const p3 = await tool(C.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 90, column: 'Remark', value: 'sorted away' }] });
  const a3 = await tool(C.access_token, 'apply_proposal', { proposal_id: p3.d.proposal_id });
  await commit(() => { const t = tab(); const x = t.get(90, 2), y = t.get(91, 2); t.set(90, 2, y); t.set(91, 2, x); });   // the rows are no longer the same records
  const u3 = await tool(C.access_token, 'undo_batch', { batch_id: a3.d.batch_id });
  ok('undo is refused if the row is no longer the same record', u3.d.undone === false && cell(90, 5) === 'sorted away', u3.text);

  const redo = await tool(C.access_token, 'undo_batch', { batch_id: u.d.undo_recorded_as });
  ok('an undo can itself be undone', redo.d.undone === true && cell(70, 3) === 1234 && cell(70, 4) === 'C', redo.text);
  ok('an unknown batch is refused', (await tool(C.access_token, 'undo_batch', { batch_id: 'b_000000000000' })).err);

  /* Columns the app works out from another follow a connector change, and its undo, like any other change. */
  const qcName = String((((rt.global('FORM_DEFS') || {}) as any).qc || {}).tab || 'Q.C. Final Form');
  const qc = wb.tab(qcName);
  const tight = (v: unknown) => String(v ?? '').replace(/\s+/g, '').toLowerCase();
  const col = (h: string) => { for (let c = 1; qc && c <= qc.lastCol(); c++) if (tight(qc.get(1, c)) === h) return c; return 0; };
  if (qc && col('defects') && col('defect1') && col('defect2') && col('defect3')) {
    const row = qc.lastRow() + 1;
    await commit(() => { qc.set(row, 1, 'T-CONN-DEF'); qc.set(row, col('defects'), 'Chipping, Crack, Stain'); });
    const d = () => [col('defect1'), col('defect2'), col('defect3')].map((c) => String(wb.tab(qcName)!.get(row, c))).join('|');
    ok('a Q.C. row arrives with its defects spread out', d() === 'Chipping|Crack|Stain', d());
    const pq = await tool(C.access_token, 'propose_changes', { workbook: 'New Base', sheet: qcName, changes: [{ row, column: 'Defects', value: 'Crack, Pin Hole' }] });
    ok('the preview says the Defect columns will follow', !pq.err && (pq.d.notes || []).some((n: string) => n.includes('"Defect 1" to "Defect 6"')), pq.text);
    const aq = await tool(C.access_token, 'apply_proposal', { proposal_id: pq.d.proposal_id });
    ok('"Defects" changed through the connector: Defect 1 to 6 are worked out again', aq.d.applied === true && d() === 'Crack|Pin Hole|', d());
    const uq = await tool(C.access_token, 'undo_batch', { batch_id: aq.d.batch_id });
    ok('undoing it works them out again too: all as before', uq.d && uq.d.undone === true && d() === 'Chipping|Crack|Stain', [uq.text, d()]);
    await commit(() => wb.tab(qcName)!.deleteRows(row, 1));
    await pool.query('DELETE FROM connector_batches WHERE tab = $1 AND at > now() - interval \'5 minutes\'', [qcName]);
  } else console.log('skip the Q.C. Defects check: this database has no such tab');

  /* The Container Tracker's "Current Step" column follows a step date typed straight into the sheet. */
  const ct = wb.tab('Containers', 'tracker');
  const ctCol = (re: RegExp) => { for (let c = 1; ct && c <= ct.lastCol(); c++) if (re.test(String(ct.get(1, c)))) return c; return 0; };
  const stageCol = ctCol(/^Current Step$/), s2 = ctCol(/^S2 .*Done At$/);
  let ctRow = 0;
  for (let r = 2; ct && r <= ct.lastRow() && !ctRow; r++) if (/^2 · /.test(String(ct.get(r, stageCol))) && ct.get(r, s2) === '' && ct.get(r, ctCol(/^Status$/)) === 'ACTIVE') ctRow = r;
  if (ct && stageCol && s2 && ctRow) {
    const stage = () => String(wb.tab('Containers', 'tracker')!.get(ctRow, stageCol));
    const was = stage();
    const pt = await tool(C.access_token, 'propose_changes', { workbook: 'tracker', sheet: 'Containers', changes: [{ row: ctRow, column: String(ct.get(1, s2)), value: '30/12/2026 10:00:00' }] });
    const at = await tool(C.access_token, 'apply_proposal', { proposal_id: pt.d.proposal_id });
    ok('a tracker step date typed into the sheet: "Current Step" is worked out again (' + was + ' -> ' + stage() + ')', at.d.applied === true && /^3 · /.test(stage()), [at.text, stage()]);
    const ut = await tool(C.access_token, 'undo_batch', { batch_id: at.d.batch_id });
    ok('…and again when that is undone (' + stage() + ')', ut.d && ut.d.undone === true && stage() === was, [ut.text, stage()]);
    await pool.query('DELETE FROM connector_batches WHERE tab = $1 AND at > now() - interval \'5 minutes\'', ['Containers']);
  } else console.log('skip the tracker "Current Step" check: no container at step 2 in this database');
}

section('Connections: listed, renewed, ended');
{
  const st = await admin('/connector');
  const live = st.data.sessions.filter((s: any) => s.live);
  ok('the admin panel lists the connections, with who and how much they were used', live.length >= 3 && live.every((s: any) => s.username === 'admin' && s.client) && live.some((s: any) => s.calls > 10), st.data.sessions.slice(0, 3));
  ok('…and never a key', !JSON.stringify(st.data).includes('lvc_'));
  ok('…and the recent changes', st.data.changes.length > 0 && st.data.changes[0].sheet === TAB);

  const D = await connect('admin', 'test1234');
  const renew = (rt2: string, client = D.clientId) => fetch(B + '/connector/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'refresh_token', refresh_token: rt2, client_id: client }) });
  const r1 = await renew(D.keys!.refresh_token);
  const k1: Keys = await r1.json();
  ok('Claude renews its key without the person', r1.status === 200 && k1.access_token !== D.keys!.access_token && k1.refresh_token !== D.keys!.refresh_token);
  ok('the new key works and the one it replaced does not', (await rpc(k1.access_token, 'tools/list')).status === 200 && (await rpc(D.keys!.access_token, 'tools/list')).status === 401);
  ok('another app cannot renew with it', (await renew(k1.refresh_token, 'lc_someoneelse12345')).status === 400);
  await pool.query(`UPDATE connector_sessions SET prev_refresh_until = now() - interval '1 minute' WHERE refresh_hash = $1`, [crypto.createHash('sha256').update(k1.refresh_token).digest('hex')]);
  const stale = await renew(D.keys!.refresh_token);
  ok('an old renewing key turning up again ends the connection', stale.status === 400 && (await stale.json()).error === 'invalid_grant' && (await rpc(k1.access_token, 'tools/list')).status === 401);

  const E = await connect('admin', 'test1234');
  const id = (await admin('/connector')).data.sessions.find((s: any) => s.live).id;
  const off = await admin('/connector/disconnect', { id });
  ok('Disconnect in the admin panel ends that connection at once', off.data.ended === 1 && (await rpc(E.keys!.access_token, 'tools/list')).status === 401 && (await renew(E.keys!.refresh_token, E.clientId)).status === 400);
  ok('the others carry on', (await rpc(C.access_token, 'tools/list')).status === 200);

  /* Signing a person out everywhere (a new password, a changed role) ends their connections too. */
  const F = await connect('admin', 'test1234');
  const { revokeAll } = await import('../src/revoke.js');
  await new Promise((r) => setTimeout(r, 20));
  await commit(() => revokeAll('admin'));
  ok('signing the person out everywhere ends their connections', (await rpc(F.keys!.access_token, 'tools/list')).status === 401 && (await rpc(C.access_token, 'tools/list')).status === 401);
}

section('The rate limit');
{
  await new Promise((r) => setTimeout(r, 20));
  const R = (await connect('admin', 'test1234')).keys!;
  let refusedAt = 0;
  for (let i = 1; i <= LIMITS.writesPerMinute + 2 && !refusedAt; i++) {
    const x = await tool(R.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 100, column: 'Remark', value: 'r' + i }] });
    if (x.err && /Too many calls/.test(x.text)) refusedAt = i;
  }
  ok('more than ' + LIMITS.writesPerMinute + ' changes in a minute: refused', refusedAt === LIMITS.writesPerMinute + 1, refusedAt);
  ok('…while reading still works', !(await tool(R.access_token, 'list_workbooks')).err);
  let readRefused = 0;
  for (let i = 1; i <= LIMITS.readsPerMinute + 2 && !readRefused; i++) { const x = await tool(R.access_token, 'list_workbooks'); if (x.err) readRefused = i; }
  ok('more than ' + LIMITS.readsPerMinute + ' reads in a minute: refused', readRefused > 0 && readRefused <= LIMITS.readsPerMinute + 1, readRefused);

  section('The off switch, with connections open');
  const S = (await connect('admin', 'test1234')).keys!;
  ok('connected and working', (await rpc(S.access_token, 'tools/list')).status === 200);
  const offNow = await admin('/connector', { on: false });
  const blocked = await rpc(S.access_token, 'tools/call', { name: 'list_workbooks', arguments: {} });
  ok('switched off: a connection that was open stops at once', offNow.data.on === false && blocked.status === 503 && /switched off/.test(JSON.stringify(blocked.data)), blocked);
  ok('…and cannot renew its key', (await fetch(B + '/connector/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'refresh_token', refresh_token: S.refresh_token, client_id: 'x' }) })).status === 503);
  await admin('/connector', { on: true });
  ok('switched on again: it carries on', (await rpc(S.access_token, 'tools/list')).status === 200);
  const all = await admin('/connector/disconnect', { all: true });
  ok('"Disconnect all" ends every connection', all.data.ended >= 1 && (await rpc(S.access_token, 'tools/list')).status === 401 && (await admin('/connector')).data.sessions.every((s: any) => !s.live));
  const acts = (await pool.query(`SELECT action FROM audit_log WHERE action LIKE 'connector.%' AND at > now() - interval '10 minutes'`)).rows.map((x: any) => x.action);
  ok('switching, connecting and disconnecting are in the change log', ['connector.on', 'connector.off', 'connector.connect', 'connector.disconnect'].every((x) => acts.includes(x)), [...new Set(acts)]);
}

section('The preview shows the change itself, and only real values are written');
{
  await freshTab();
  const X = (await connect('admin', 'test1234')).keys!;
  const long = 'Remark ' + 'abcdefghij'.repeat(120);                       // 1,207 characters
  await commit(() => { tab().set(10, 5, long); tab().set(11, 5, long); tab().setFormat(12, 3, '@'); });
  const cut = await tool(X.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, columns: ['Remark'], start_row: 10, limit: 1 });
  ok('a long cell is cut short in an ordinary read, and says so', /… \(1207 characters\)$/.test(cut.d.rows[0][1]) && cut.d.rows[0][1].length < 560, cut.d.rows[0][1].slice(-40));
  const back = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 10, column: 'Remark', value: cut.d.rows[0][1] }] });
  ok('that shortened copy cannot be written back over the real text', back.err && /shortened or blanked copy/.test(back.text) && cell(10, 5) === long, back.text);
  const whole = await tool(X.access_token, 'read_rows', { workbook: 'New Base', sheet: TAB, columns: ['Remark'], start_row: 10, limit: 1, full_text: true });
  ok('full_text reads the cell whole', whole.d.rows[0][1] === long);
  const fixed = long.slice(0, 700) + 'XYZ' + long.slice(703);
  const p = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 10, column: 'Remark', value: fixed }] });
  const [, b4, af] = p.d.changes[0].cells[0];
  ok('a change deep inside a long value: the preview shows the part that changes, not two identical beginnings', !p.err && b4 !== af && af.includes('XYZ') && !b4.includes('XYZ') && /from character 701; 1207 characters in all/.test(af), [b4.slice(0, 120), af.slice(0, 120)]);
  await tool(X.access_token, 'apply_proposal', { proposal_id: p.d.proposal_id });
  ok('…and exactly that is written', cell(10, 5) === fixed);
  const hid = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 11, column: 'Remark', value: 'see (hidden) above' }] });
  ok('a value holding the "(hidden)" an answer shows in place of a secret is refused', hid.err && cell(11, 5) === long, hid.text);
  const sec = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 11, column: 'Remark', value: 'key sk-abcdefghijklmnopqrstuvwx' }] });
  ok('a value shaped like a key or token cannot be written', sec.err && /looks like a password, token or key/.test(sec.text), sec.text);
  const over = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 2, column: 'Notes', value: 'cleaned' }] });
  ok('replacing a cell that holds a secret: the preview blanks it and says so', !over.err && !over.text.includes(BOT_TOKEN) && /looks like a secret/.test(JSON.stringify(over.d.notes)), over.text);
  const txt = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 12, column: 'Code', value: "'0612" }] });
  await tool(X.access_token, 'apply_proposal', { proposal_id: txt.d.proposal_id });
  ok('in a cell kept as text, the apostrophe that means "as text" is not stored', cell(12, 3) === '0612', cell(12, 3));

  const pm = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 20, column: 'Remark', value: 'moved?' }] });
  await commit(() => tab().insertCols(3, 1));                        // a column is inserted: E is another column now
  const am = await tool(X.access_token, 'apply_proposal', { proposal_id: pm.d.proposal_id });
  ok('a column inserted since the proposal: refused, nothing lands under another heading', am.d.applied === false && /column E is not the column it was/.test(JSON.stringify(am.d.changed_since)) && cell(20, 5) === 'A' && cell(20, 6) === '', am.text);
  await commit(() => tab().deleteCols(4, 1));

  /* The change log cannot be written for a moment (as if the database hiccupped) right after the cells were. */
  const pf = await tool(X.access_token, 'propose_changes', { workbook: 'New Base', sheet: TAB, changes: [{ row: 30, column: 'Remark', value: 'written, then trouble' }] });
  const real = pool.query.bind(pool);
  (pool as any).query = (q: any, ...rest: any[]) => (typeof q === 'string' && q.includes('INSERT INTO audit_log') ? Promise.reject(new Error('simulated failure')) : real(q, ...rest));
  const af2 = await rpc(X.access_token, 'tools/call', { name: 'apply_proposal', arguments: { proposal_id: pf.d.proposal_id } });
  (pool as any).query = real;
  const kept = (await pool.query(`SELECT id, status, jsonb_array_length(cells) n FROM connector_batches WHERE tab = $1 ORDER BY at DESC LIMIT 1`, [TAB])).rows[0];
  ok('if something fails after the cells were written, the caller is told it went wrong', af2.status === 500 && cell(30, 5) === 'written, then trouble', af2.data);
  ok('…and the batch is still kept, so the change can be seen and undone', kept && kept.status === 'applied' && kept.n === 1, kept);
  const uf = await tool(X.access_token, 'undo_batch', { batch_id: kept.id });
  ok('…and undoing it works', uf.d.undone === true && cell(30, 5) === '', uf.text);
}

section('A very large sheet is searched a slice at a time');
{
  const X = (await connect('admin', 'test1234')).keys!;
  /* Held in memory only for this check, never saved. */
  const big = wb.createTab('Connector Big');
  big.set(1, 1, 'Key'); big.set(1, 2, 'Value');
  for (let r = 2; r <= 300001; r++) { big.set(r, 1, 'K' + r); big.set(r, 2, r); }
  const quickAll = await tool(X.access_token, 'find_rows', { workbook: 'New Base', sheet: 'Connector Big', value: 'K299990' });
  ok('300,000 rows are searched in one go when that is quick', quickAll.d.rows.length === 1 && quickAll.d.rows[0][0] === 299990, quickAll.text.slice(0, 200));
  const usual = LIMITS.scanMs;
  LIMITS.scanMs = 3;                                                 // as if the sheet were a hundred times larger
  let start: number | undefined, calls = 0, found: any = null, longest = 0;
  for (; calls < 60; calls++) {
    const t0 = Date.now();
    const x = await tool(X.access_token, 'find_rows', { workbook: 'New Base', sheet: 'Connector Big', value: 'K299990', ...(start ? { start_row: start } : {}) });
    longest = Math.max(longest, Date.now() - t0);
    if (x.d.rows.length) { found = x.d.rows[0]; break; }
    if (!x.d.next_start_row) break;
    start = x.d.next_start_row;
  }
  LIMITS.scanMs = usual;
  ok('a search that would take too long stops part-way, says where to go on from, and gets there', calls >= 1 && !!found && found[0] === 299990, [calls, found]);
  console.log('     found after ' + (calls + 1) + ' calls; the longest held the server for ' + longest + ' ms');
  ok('…and no single call holds the server for long', longest < 500, longest);
  const quick = await tool(X.access_token, 'find_rows', { workbook: 'New Base', sheet: 'Connector Big', column: 'Key', value: 'K150000' });
  ok('naming the column finds it at once', quick.d.rows.length === 1 && quick.d.rows[0][0] === 150000, quick.text.slice(0, 200));
  wb.deleteTab(big);
}

section('A restored backup cannot switch it on or bring a connection back');
let ADMIN2 = ADMIN;
{
  const { default: zlib } = await import('node:zlib');
  await commit(() => wb.kvDelete('connector', 'enabled'));           // whatever an earlier run of this check left behind
  await admin('/connector', { on: true });
  const Y = (await connect('admin', 'test1234')).keys!;
  ok('on, with a connection open', connectorOn() && (await rpc(Y.access_token, 'tools/list')).status === 200);
  const file = Buffer.from(await (await fetch(B + '/api/admin/backup', { headers: { authorization: 'Bearer ' + ADMIN } })).arrayBuffer());
  const dump = JSON.parse(zlib.gunzipSync(file).toString('utf8'));
  ok('the switch is not among the settings a backup carries', !dump.kv.some((k: any[]) => k[0] === 'connector') && wb.kvGet('connector', 'enabled') === null);
  /* A backup made to look as if the switch travelled in it, restored while the connector is off. */
  dump.kv = dump.kv.filter((k: any[]) => k[0] !== 'connector').concat([['connector', 'enabled', '1']]);
  await admin('/connector', { on: false });
  const fd = new FormData();
  fd.append('file', new Blob([zlib.gzipSync(Buffer.from(JSON.stringify(dump)))]), 'test.lvbak');
  const res = await fetch(B + '/api/admin/restore', { method: 'POST', headers: { authorization: 'Bearer ' + ADMIN }, body: fd });
  ok('the backup restores', res.status === 200, await res.text().catch(() => ''));
  ok('the connector is still off afterwards', !connectorOn() && (await rpc(Y.access_token, 'tools/list')).status === 503);
  ADMIN2 = (await (await fetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test1234' }) })).json()).token;
  await admin('/connector', { on: true }, ADMIN2);
  ok('…and switched on again by hand, the connection from before the restore is gone', (await rpc(Y.access_token, 'tools/list')).status === 401 && (await admin('/connector', undefined, ADMIN2)).data.sessions.every((x: any) => !x.live));
}

await commit(() => wb.kvDelete('connector', 'enabled'));

section('Nothing else changed');
{
  const r = await fetch(B + '/api/admin/overview', { headers: { authorization: 'Bearer ' + ADMIN2 } });
  ok('the admin panel still answers', r.status === 200);
  ok('a form post to another route is still not parsed (the form reader is the connector\'s own)', (await fetch(B + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'username=admin&password=test1234' })).status === 415);
}

/* ------------------------------------------------------------ tidy up -- */
await commit(() => { const t = wb.rawTab(TAB); if (t) wb.deleteTab(t); });
await setConnectorOn(wasOn);
for (const u of ['zzconnadmin', 'zzconnop']) await admin('/users/' + u, undefined, ADMIN2, 'DELETE');
await pool.query('DELETE FROM connector_batches WHERE tab = $1', [TAB]);
await pool.query(`DELETE FROM connector_sessions WHERE client_name = 'Test client'`);
await pool.query(`DELETE FROM connector_clients WHERE name = 'Test client'`);
await run('api_logout', [ADMIN2]).catch(() => undefined);
await app.close();
await wb.flush();
await pool.end();
console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
