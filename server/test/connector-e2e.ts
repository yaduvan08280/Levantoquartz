/* The Claude connector driven by the official MCP client library
   (@modelcontextprotocol/client), the way Claude drives it: the library finds
   the sign-in from the 401, registers itself, sends the "browser" to the
   sign-in page, swaps the code for keys, and then lists and calls the tools.
   Run once for each way a client can open: the older `initialize` handshake,
   automatic negotiation, and revision 2026-07-28 pinned.

   Writes to the database it is pointed at — a development copy only.
     npx tsx test/connector-e2e.ts                                          */
process.env.SCHEDULER = 'off';
process.env.LOG = 'off';
delete process.env.PUBLIC_URL;
import '../src/config.js';
import { Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/client';
import { pool, migrate } from '../src/db.js';
import { boot, rt, wb, commit } from '../src/app.js';
import { buildServer } from '../src/server.js';
import { connectorOn, setConnectorOn } from '../src/connector/settings.js';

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

const TAB = 'Connector Test';
await setConnectorOn(true);
await commit(() => {
  const old = wb.rawTab(TAB);
  if (old) wb.deleteTab(old);
  const t = wb.createTab(TAB);
  ['Timestamp', 'Slab Number', 'Quality', 'Remark'].forEach((h, i) => t.set(1, i + 1, h));
  for (let r = 2; r <= 21; r++) { t.set(r, 1, new Date(2026, 11, 1, 8, r, 0), 'dd/MM/yyyy HH:mm:ss'); t.set(r, 2, 'E-' + String(r).padStart(4, '0')); t.set(r, 3, 'A'); }
});

/** What the library asks of the app it lives in: somewhere to keep the keys, and a way to send the person to a page. */
class Memory implements OAuthClientProvider {
  info: any; keys: any; verifier = ''; sentTo: URL | null = null; discovery: any;
  get redirectUrl() { return 'http://localhost:3118/callback'; }
  get clientMetadata() {
    return { client_name: 'E2E client', redirect_uris: ['http://localhost:3118/callback'], grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'native' } as any;
  }
  state() { return 'state-' + Math.random().toString(36).slice(2); }
  clientInformation() { return this.info; }
  saveClientInformation(i: any) { this.info = i; }
  tokens() { return this.keys; }
  saveTokens(t: any) { this.keys = t; }
  redirectToAuthorization(u: URL) { this.sentTo = u; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
  saveDiscoveryState(s: any) { this.discovery = s; }
  discoveryState() { return this.discovery; }
}

/** The person's browser: opens the sign-in page, types the username and password, and is sent back with a code. */
async function browser(url: URL, username: string, password: string): Promise<URL> {
  const page = await fetch(url);
  const html = await page.text();
  if (page.status !== 200) throw new Error('sign-in page answered ' + page.status + ': ' + html.slice(0, 200));
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) fields[m[1]] = m[2].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const r = await fetch(B + '/connector/authorize', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...fields, username, password, decision: 'allow' }).toString() });
  if (r.status !== 303) throw new Error('sign-in answered ' + r.status);
  return new URL(r.headers.get('location')!);
}

const answer = (res: any) => { const t = res.content && res.content[0] && res.content[0].text; try { return JSON.parse(t); } catch { return t; } };

for (const mode of ['legacy', 'auto', { pin: '2026-07-28' }] as const) {
  const label = typeof mode === 'string' ? mode : 'pinned ' + mode.pin;
  console.log('\nMCP client, version negotiation: ' + label);
  const store = new Memory();
  const make = () => ({
    client: new Client({ name: 'e2e-test', version: '1.0.0' }, { versionNegotiation: { mode } } as any),
    transport: new StreamableHTTPClientTransport(new URL(B + '/mcp'), { authProvider: store })
  });
  let c = make();
  let asked = false;
  try { await c.client.connect(c.transport); } catch (e) { asked = e instanceof UnauthorizedError || /nauthorized|authoriz/i.test(String(e)); if (!asked) console.log('     connect failed with:', String(e)); }
  ok('the first call is refused and the library is sent to the sign-in page', asked && !!store.sentTo && store.sentTo.origin === B && store.sentTo.pathname === '/connector/authorize', String(store.sentTo));
  ok('…having registered itself and asked with PKCE and the connector\'s address', !!store.info && /^lc_/.test(store.info.client_id) && store.sentTo!.searchParams.get('code_challenge_method') === 'S256' &&
    store.sentTo!.searchParams.get('resource') === B + '/mcp', store.sentTo && Object.fromEntries(store.sentTo.searchParams));
  const backAt = await browser(store.sentTo!, 'admin', 'test1234');
  ok('the person signs in on the app\'s page and is sent back with a one-time code and the issuer', backAt.origin + backAt.pathname === 'http://localhost:3118/callback' && !!backAt.searchParams.get('code') && backAt.searchParams.get('iss') === B, backAt.toString());
  await c.transport.finishAuth(backAt.searchParams);
  ok('the library swaps the code for keys (it never saw the password)', !!store.keys && /^lvc_a_/.test(store.keys.access_token) && !!store.keys.refresh_token && !JSON.stringify(store).includes('test1234'));
  c = make();
  await c.client.connect(c.transport);
  const version = (c.transport as any).protocolVersion || (c.client as any).getNegotiatedProtocolVersion?.();
  console.log('     connected; protocol version in use: ' + version);
  ok('the generation in use is the one this mode calls for', mode === 'legacy' ? /^2025-/.test(String(version)) : version === '2026-07-28', version);
  const info = c.client.getServerVersion?.();
  ok('the server names itself', !info || info.name === 'levanto', info);

  const tools = (await c.client.listTools()).tools;
  ok('listTools: eight tools, read ones marked read-only', tools.length === 8 && tools.filter((t: any) => t.annotations?.readOnlyHint).length === 5, tools.map((t: any) => t.name));
  const books = answer(await c.client.callTool({ name: 'list_workbooks', arguments: {} }));
  ok('callTool list_workbooks', Array.isArray(books.workbooks) && books.workbooks.some((b: any) => b.id === 'newbase'), books);
  const row = 2 + ['legacy', 'auto'].indexOf(String(mode)) + 1;          // a row of its own for each run: 3, 4, 2
  const found = answer(await c.client.callTool({ name: 'find_rows', arguments: { workbook: 'New Base', sheet: TAB, column: 'Slab Number', value: 'E-' + String(row).padStart(4, '0') } }));
  ok('find_rows', found.rows && found.rows.length === 1 && found.rows[0][0] === row, found);
  const p = answer(await c.client.callTool({ name: 'propose_changes', arguments: { workbook: 'New Base', sheet: TAB, changes: [{ row, column: 'Quality', value: 'B' }, { row, column: 'Remark', value: 'by ' + label }] } }));
  ok('propose_changes: a preview, nothing changed', !!p.proposal_id && p.cells_to_change === 2 && wb.tab(TAB)!.get(row, 3) === 'A', p);
  const a = answer(await c.client.callTool({ name: 'apply_proposal', arguments: { proposal_id: p.proposal_id } }));
  ok('apply_proposal: applied', a.applied === true && wb.tab(TAB)!.get(row, 3) === 'B' && wb.tab(TAB)!.get(row, 4) === 'by ' + label, a);
  const u = answer(await c.client.callTool({ name: 'undo_batch', arguments: { batch_id: a.batch_id } }));
  ok('undo_batch: put back', u.undone === true && wb.tab(TAB)!.get(row, 3) === 'A' && wb.tab(TAB)!.get(row, 4) === '', u);
  const refused: any = await c.client.callTool({ name: 'read_rows', arguments: { workbook: 'New Base', sheet: 'App Users' } });
  ok('a refusal reaches the client as a tool error in plain words', refused.isError === true && /accounts/.test(refused.content[0].text), refused);
  const log = (await pool.query(`SELECT count(*)::int n FROM audit_log WHERE detail->>'batch' = $1 AND actor = 'admin'`, [a.batch_id])).rows[0].n;
  ok('the change log has the two cells under the person\'s name', log === 2, log);

  /* An hour later: the key has run out. The library renews it by itself and carries on. */
  await pool.query(`UPDATE connector_sessions SET access_expires = now() - interval '1 second' WHERE client_id = $1`, [store.info.client_id]);
  const before = store.keys.access_token;
  let after: any = null, err = '';
  try { after = answer(await c.client.callTool({ name: 'list_workbooks', arguments: {} })); } catch (e) { err = String(e); }
  ok('when the key runs out the library renews it without the person', !!after && Array.isArray(after.workbooks) && store.keys.access_token !== before, err || after);
  await c.client.close();
}

/* Claude's own published descriptions of itself, fetched from claude.ai as the live server will fetch them.
   The sign-in is then walked by hand up to the point where the browser would go back to claude.ai. */
console.log('\nWith the client documents Claude really publishes');
{
  const crypto = await import('node:crypto');
  for (const [what, id, redirect] of [
    ['Claude (web, desktop, phone)', 'https://claude.ai/oauth/mcp-oauth-client-metadata', 'https://claude.ai/api/mcp/auth_callback'],
    ['Claude Code', 'https://claude.ai/oauth/claude-code-client-metadata', 'http://localhost:51234/callback']] as const) {
    let reachable = false;
    try { reachable = (await fetch(id, { signal: AbortSignal.timeout(8000) })).ok; } catch { /* no way out to claude.ai from here */ }
    if (!reachable) { console.log('skip ' + what + ': ' + id + ' cannot be reached from this machine'); continue; }
    const verifier = crypto.randomBytes(40).toString('base64url');
    const ask = { response_type: 'code', client_id: id, redirect_uri: redirect, state: 'abc', resource: B + '/mcp', scope: 'offline_access',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
    const page = await fetch(B + '/connector/authorize?' + new URLSearchParams(ask));
    const html = await page.text();
    ok(what + ': its published document is accepted and the page names claude.ai', page.status === 200 && html.includes('Asked for by <b>claude.ai ('), [page.status, html.slice(0, 150)]);
    const sent = await fetch(B + '/connector/authorize', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...ask, username: 'admin', password: 'test1234', decision: 'allow' }).toString() });
    const loc = new URL(sent.headers.get('location') || 'http://none/');
    ok(what + ': after the sign-in the browser is sent back to ' + redirect.replace(/:\d+/, ''), sent.status === 303 && loc.origin + loc.pathname === redirect && !!loc.searchParams.get('code') &&
      loc.searchParams.get('state') === 'abc' && loc.searchParams.get('iss') === B, loc.toString().slice(0, 120));
    const tok = await fetch(B + '/connector/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code') || '', client_id: id, redirect_uri: redirect, code_verifier: verifier, resource: B + '/mcp' }).toString() });
    const keys: any = tok.status === 200 ? await tok.json() : null;
    ok(what + ': the code becomes keys', !!keys && keys.token_type === 'Bearer' && !!keys.refresh_token && keys.expires_in === 3600, tok.status);
    await pool.query('DELETE FROM connector_sessions WHERE client_id = $1', [id]);
  }
}

await commit(() => { const t = wb.rawTab(TAB); if (t) wb.deleteTab(t); });
await setConnectorOn(wasOn);
await pool.query('DELETE FROM connector_batches WHERE tab = $1', [TAB]);
await pool.query(`DELETE FROM connector_sessions WHERE client_name = 'E2E client'`);
await pool.query(`DELETE FROM connector_clients WHERE name = 'E2E client'`);
await app.close();
await wb.flush();
await pool.end();
console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
