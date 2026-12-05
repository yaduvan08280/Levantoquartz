/**
 * The production dashboard: its page at /dashboard and its data routes at
 * /exec, which is the address the page was written to talk to (the Apps
 * Script web-app URL). The dashboard's own router (doGet / doPost in
 * legacy-dashboard/Code.js) decides everything; this only carries requests
 * to it and its answers back.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { rt, run } from '../app.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { prepare, settle } from '../passwords.js';
import { dashKeyClaim, isRevoked } from '../revoke.js';
import { ssoSnippet, switcherSnippet } from './sso.js';
import { PHONE_CSS } from './phone.js';

/* Added to the page as it is served; the file itself is untouched. The style
   keeps the brand and the foot of the side menu in place and scrolls only the
   list of views between them, as the forms app and admin panel do. */
const HEAD_EXTRA = '<style>.side{overflow:hidden}.side>*{flex-shrink:0}' +
  '.side>.nav>*{flex-shrink:0}.side>.nav{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}' +
  '.side-foot .nav-item[data-lev-switch]{color:#C9C5B7;padding-left:0}' +
  /* The smallest phones (under 360px wide): a chart's canvas starts life 300px
     wide and its card could not shrink below that, so the page slid sideways. */
  '@media (max-width:359px){.card,.chart-box,.pie-grid>*,.halt-item,.halt-body{min-width:0;max-width:100%}' +
  '.chart-box canvas{max-width:100%!important}.pie-grid{grid-template-columns:minmax(0,1fr)}.main,.view{min-width:0;max-width:100vw}}</style>' + PHONE_CSS.dash + ssoSnippet('dash') + switcherSnippet('dash');

function send(reply: FastifyReply, out: any) {
  reply.header('Cache-Control', 'no-store');
  if (!out || typeof out._content !== 'string') return reply.type('application/json').send('{"ok":false,"error":"no answer"}');
  if (out._kind === 'html') return reply.type('text/html; charset=utf-8').send(out._content);
  return reply.type(out._kind === 'json' ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8').send(out._content);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A key issued before the person's password, role or access last changed is no longer good. */
export function dashKeyRevoked(key: unknown): boolean {
  if (!key) return false;
  const c = dashKeyClaim(String(key), Number((rt.global('DASH_AUTH') || {}).SESSION_HOURS) || 12);
  return !!c && isRevoked(c.username, c.issuedAt);
}
const SIGN_IN_AGAIN = { _kind: 'json', _content: JSON.stringify({ ok: false, auth: true, error: 'Please sign in again.' }) };

export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  if (!rt.has('doGet') || !rt.has('page_')) return;          // dashboard source not installed

  app.get('/dashboard', async (_req, reply) => {
    const out: any = await run('doGet', [{ parameter: {} }]);
    if (out && out._kind === 'html') out._content = out._content.replace(/<head([^>]*)>/i, (m: string) => m + HEAD_EXTRA);
    return send(reply, out);
  });

  app.get('/exec', async (req, reply) => {
    const q = (req.query || {}) as Record<string, string>;
    /* Links in Telegram alerts point here with ?app=forms. */
    if (q.app === 'forms') {
      const rest = new URLSearchParams(q); rest.delete('app');
      return reply.redirect('/?' + rest.toString());
    }
    if (!q.api) return reply.redirect('/dashboard');
    if (dashKeyRevoked(q.s)) return send(reply, SIGN_IN_AGAIN);
    return send(reply, await run('doGet', [{ parameter: q }]));
  });

  app.post('/exec', async (req, reply) => {
    const q = (req.query || {}) as Record<string, string>;
    const contents = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    let body: any = {};
    try { body = JSON.parse(contents) || {}; } catch { /* the dashboard's own router answers a bad request */ }
    if (body.action === 'login') {
      const attempt = new Attempt(req.ip, body.username);
      if (attempt.blocked) return send(reply, { _kind: 'json', _content: JSON.stringify({ ok: false, error: TOO_MANY }) });
      await sleep(250);                              // the pause the logic asks for on sign-in
      const pass = await prepare(body.username, body.password);       // see passwords.ts
      const sent = JSON.stringify({ ...body, password: pass });
      const out: any = await run('doPost', [{ parameter: q, postData: { contents: sent, type: 'text/plain' } }]);
      try { if (JSON.parse(out._content).ok) { attempt.succeeded(); await settle(body.username, body.password, pass); } } catch { /* not a sign-in answer */ }
      return send(reply, out);
    }
    if (dashKeyRevoked(body.s || q.s)) return send(reply, SIGN_IN_AGAIN);
    return send(reply, await run('doPost', [{ parameter: q, postData: { contents, type: 'text/plain' } }]));
  });
}
