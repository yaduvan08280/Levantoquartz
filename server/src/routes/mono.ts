/**
 * Mono Sheets, served as it is, with the server side of its protocol.
 *
 * /sheets/ is the Mono Sheets app (server/monosheets, an untouched copy of
 * the monosheets project's public folder). The /api routes below are the ones
 * that app calls; they are answered from the data store by mono/bridge.ts.
 * Super admins only (see super.ts), on the same accounts as everything else.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { config } from '../config.js';
import { pool } from '../db.js';
import { rt, run, commit, bridge, apps, runApp } from '../app.js';
import { BridgeError, MAIN_BOOK, type Change } from '../mono/bridge.js';
import { isSuper } from '../super.js';
import { Attempt, TOO_MANY } from '../throttle.js';
import { prepare, settle } from '../passwords.js';

const COOKIE = 'levanto_sheets';

function cookieOf(req: FastifyRequest): string {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
function setCookie(reply: FastifyReply, token: string): void {
  const secure = config.publicUrl.startsWith('https://') ? '; Secure' : '';
  reply.header('Set-Cookie', COOKIE + '=' + (token ? encodeURIComponent(token) : '') +
    '; Path=/; HttpOnly; SameSite=Lax' + secure + (token ? '; Max-Age=43200' : '; Max-Age=0'));
}
const csrfFor = (token: string) => crypto.createHash('sha256').update('sheets-csrf|' + token).digest('hex').slice(0, 40);

interface Who { username: string; token: string }

async function whoIs(token: string): Promise<Who | null> {
  if (!token) return null;
  try {
    const s: any = await run('fRequireSession_', [token]);
    const u: any = rt.call('fFindUser_', [s.username]);
    return u && isSuper(u.username) ? { username: u.username, token } : null;
  } catch { return null; }
}

/**
 * `mark` is set when the edit did not come from the sheet editor's own screen
 * (the Claude connector): it is kept with every entry, so the change log can
 * say where a change came from. Without it the entries are as they always were.
 */
async function audit(actor: string, changes: Change[], mark?: Record<string, unknown>): Promise<void> {
  if (!changes.length) return;
  if (changes.length > 500) {
    await pool.query(`INSERT INTO audit_log(actor, action, tab, detail) VALUES ($1,'data.bulk',$2,$3)`,
      [actor, changes[0].tab, JSON.stringify({ cells: changes.length, sample: changes.slice(0, 50), ...(mark || {}) })]);
    return;
  }
  for (const c of changes) {
    if (c.row === 0) {
      await pool.query(`INSERT INTO audit_log(actor, action, tab, detail) VALUES ($1,'data.rows',$2,$3)`,
        [actor, c.tab, JSON.stringify({ note: c.neu, ...(mark || {}) })]);
    } else {
      await pool.query(`INSERT INTO audit_log(actor, action, tab, row_no, col_no, old_val, new_val, detail) VALUES ($1,'data.edit',$2,$3,$4,$5,$6,$7)`,
        [actor, c.tab, c.row, c.col, c.old, c.neu, mark ? JSON.stringify(mark) : null]);
    }
  }
}

/** After the sheet editor changed data: the forms' cached lists and the dashboard must follow. */
async function afterEdit(changes: Change[]): Promise<void> {
  if (!changes.length) return;
  rt.cache.clearData();
  try {
    const whole = changes.some((c) => c.row === 0) || changes.length > 80;
    if (whole && rt.has('noteFullChange_')) await run('noteFullChange_', []);
    else if (rt.has('noteChange_')) {
      const seen = new Set<string>();
      for (const c of changes) {
        const k = c.tab + '|' + c.row;
        if (seen.has(k)) continue;
        seen.add(k);
        rt.call('noteChange_', [c.tab, c.row, 1]);
      }
      await commit(() => undefined);
    }
  } catch { /* the dashboard catches up on its next rebuild */ }
}

/**
 * The one way an edit from the sheet editor reaches the data: the bridge
 * applies it under the store's rules and commits, every change goes into the
 * change log under the person's name, and whatever keeps a copy of the data
 * (the forms' lists, the dashboard, another app's tables) is told to read it
 * again. The sheet editor's own saves come through here, and so does the
 * Claude connector, which is why neither can do what the other cannot.
 * Throws BridgeError where the bridge refuses.
 */
export async function applyEdit(actor: string, book: string, work: () => Change[], mark?: Record<string, unknown>): Promise<{ changes: Change[]; version: number }> {
  const changes = await commit(work);
  const version = bridge.version(book);
  await audit(actor, changes, mark);
  const owner = apps.find((a) => a.id === book && a.installed);
  if (owner) {
    /* That app caches its tables; a hand edit means it must read them again. */
    if (changes.length && owner.has('reloadAll_')) { try { await runApp(owner, 'reloadAll_', []); } catch { /* next sync */ } }
    /* And what the app works out from the cells that were edited must be worked out again
       (the Container Tracker's "Current Step"): for the rows edited, not for rows that only moved. */
    if (owner.has('restage_')) {
      const rows = [...new Set(changes.filter((c) => c.row > 1 && c.tab === 'Containers').map((c) => c.row))].slice(0, 2000);
      if (rows.length) { try { await runApp(owner, 'restage_', [rows]); } catch { /* it is written the next time the app saves that container */ } }
    }
  } else {
    await afterEdit(changes);
  }
  return { changes, version };
}

/* Mono Sheets opens in dashboard mode with an empty workspace on a new
   browser. This runs first and points it at the sheet and the data. */
const bootSnippet = (books: string[]) => `<script>
(function () {
  try {
    localStorage.setItem('mono.mode', 'sheet');
    var s = {}; try { s = JSON.parse(localStorage.getItem('mono.settings') || '{}') || {}; } catch (e) {}
    var ws = s.workspace && Array.isArray(s.workspace.order) ? s.workspace : { order: [], activeWorkbookId: null };
    var books = ${JSON.stringify(books)}, main = ${JSON.stringify(MAIN_BOOK)};
    ws.order = ws.order.filter(function (id) { return books.indexOf(id) >= 0; });
    /* The submission log is large and rarely wanted: it opens only when asked for. */
    books.forEach(function (id) { if (id !== 'applog' && ws.order.indexOf(id) < 0) ws.order.push(id); });
    if (!ws.activeWorkbookId || books.indexOf(ws.activeWorkbookId) < 0) ws.activeWorkbookId = main;
    s.workspace = ws; s.dataHome = 'server'; s.serverUrl = '';
    localStorage.setItem('mono.settings', JSON.stringify(s));
  } catch (e) {}
})();
</script>`;

/**
 * Mono Sheets' files keep their names from one version to the next, so a
 * cache between the server and the browser (the Cloudflare edge on the live
 * site, or the browser itself) can go on handing out the old ones after an
 * update: the page then runs the previous Mono Sheets on a server that has
 * the new one. So the page asks for every file under an address that names
 * this very start of the server, /sheets-<VER>/…, which no cache can hold
 * from before. The copy's own commit is in it too, to make it readable.
 *
 * It sits beside /sheets/, not inside it: some of Mono Sheets' modules reach
 * others by climbing out of the folder ("../../auth.js"), and that only
 * lands where it should if the folder is as deep as it always was.
 */
function monoVersion(): string {
  let commit = '';
  try { commit = fs.readFileSync(path.join(config.monoDir, '.source-commit'), 'utf8').trim().replace(/[^0-9a-f]/gi, '').slice(0, 10); } catch { /* an older copy: no note of its commit */ }
  return (commit || 'x') + '-' + Date.now().toString(36);
}

export async function monoRoutes(app: FastifyInstance): Promise<void> {
  if (!fs.existsSync(path.join(config.monoDir, 'index.html'))) return;      // Mono Sheets not installed
  const VER = monoVersion();
  const versioned = '/sheets-' + VER + '/';

  /* ------------------------------------------------------- the app -- */
  const page = async (_req: FastifyRequest, reply: FastifyReply) => {
    const html = fs.readFileSync(path.join(config.monoDir, 'index.html'), 'utf8')
      /* Its own files (theme.css, chat.js, shell.js — anything not on another site) from this version's address. */
      .replace(/(<(?:script|link)\b[^>]*?\b(?:src|href)=")(?![a-z][a-z0-9+.-]*:|\/|#)([^"]+")/gi, (_m, head, rest) => head + versioned + rest)
      .replace(/<head([^>]*)>/i, (m) => m + bootSnippet(bridge.books()));
    return reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(html);
  };
  app.get('/sheets', async (_req, reply) => reply.redirect('/sheets/'));
  app.get('/sheets/', page);
  app.get('/sheets/index.html', page);
  const fresh = (res: { setHeader(k: string, v: string): unknown }) => {
    res.setHeader('Cache-Control', 'no-cache');
    /* Said to the edge in its own words as well: these are not its to keep. */
    res.setHeader('CDN-Cache-Control', 'no-store');
    res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
  };
  await app.register(fastifyStatic, { root: config.monoDir, prefix: '/sheets/', decorateReply: false, index: false, cacheControl: false, setHeaders: fresh });
  /* The same files under this version's address: the one the page uses. */
  await app.register(fastifyStatic, { root: config.monoDir, prefix: versioned, decorateReply: false, index: false, cacheControl: false, setHeaders: fresh });
  /* A few of its modules are imported by paths that assume the app sits at
     the site root. Sending those to the real location keeps each one the
     same module instead of a second copy. */
  app.get('/mono/*', async (req, reply) => reply.header('Cache-Control', 'no-store').redirect(versioned + 'mono/' + (req.params as any)['*']));
  /* The same for any other file of its own it asks for at the root. */
  app.setNotFoundHandler((req, reply) => {
    const p = decodeURIComponent(req.url.split('?')[0]);
    /* A tab left open across an update still asks under the address it was
       opened with: it is sent to the same file at the present one. */
    const earlier = req.method === 'GET' && !p.includes('..') ? /^\/sheets-[0-9a-z-]+\/(.+)$/i.exec(p) : null;
    if (earlier && !p.startsWith(versioned)) return reply.header('Cache-Control', 'no-store').redirect(versioned + earlier[1]);
    if (req.method === 'GET' && !p.includes('..') && /^\/[\w./-]+\.(js|css|json|png|svg|ico|woff2?)$/.test(p) &&
        fs.existsSync(path.join(config.monoDir, p))) {
      return reply.header('Cache-Control', 'no-store').redirect(versioned.slice(0, -1) + p);
    }
    reply.status(404).send({ ok: false, error: 'not_found' });
  });

  /* ---------------------------------------------------------- auth -- */
  app.get('/api/auth/status', async () => ({ ok: true, usersExist: true }));

  app.get('/api/me', async (req, reply) => {
    const who = await whoIs(cookieOf(req));
    if (!who) return reply.status(401).send({ ok: false, error: 'auth_required' });
    /* `feed`: Mono Sheets keeps the person's dashboard-feed choices with the
       account. Always answered, so a browser never uploads its own over them. */
    return { ok: true, user: { userId: who.username, username: who.username, admin: true }, csrf: csrfFor(who.token), feed: bridge.feedOf(who.username) || {} };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const b = (req.body || {}) as any;
    const attempt = new Attempt(req.ip, b.username);
    if (attempt.blocked) return reply.status(429).send({ ok: false, error: TOO_MANY });
    await new Promise((r) => setTimeout(r, 250));
    const pass = await prepare(b.username, b.password);
    const res: any = await run('api_login', [String(b.username || ''), pass]);
    if (!res || !res.ok) return reply.status(401).send({ ok: false, error: (res && res.error) || 'Could not sign in.' });
    attempt.succeeded();
    await settle(b.username, b.password, pass);
    if (!isSuper(res.user.username)) {
      await run('api_logout', [res.token]);
      return reply.status(403).send({ ok: false, error: 'You do not have access to this.' });
    }
    setCookie(reply, res.token);
    return { ok: true, user: { userId: res.user.username, username: res.user.username, admin: true }, csrf: csrfFor(res.token) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = cookieOf(req);
    /* Ends the sign-in itself, not just this browser's copy of it. */
    if (token && req.headers['x-mono-csrf'] === csrfFor(token)) { try { await run('api_logout', [token]); } catch { /* already ended */ } }
    setCookie(reply, '');
    return { ok: true };
  });
  app.post('/api/auth/register', async (_req, reply) => reply.status(403).send({ ok: false, error: 'Accounts are created in the admin panel, under Users.' }));

  /* The admin panel is already signed in; this gives the sheet editor the same sign-in. */
  app.post('/api/admin/sheets-session', async (req, reply) => {
    const h = String(req.headers.authorization || '');
    const who = await whoIs(h.startsWith('Bearer ') ? h.slice(7).trim() : '');
    if (!who) return reply.status(401).send({ ok: false, error: 'Sign in first.' });
    setCookie(reply, who.token);
    return { ok: true };
  });

  /* Everything below needs the sign-in, and a write needs the anti-forgery header. */
  const guard = async (req: FastifyRequest, reply: FastifyReply): Promise<Who | null> => {
    const who = await whoIs(cookieOf(req));
    if (!who) { reply.status(401).send({ ok: false, error: 'auth_required' }); return null; }
    if (req.method !== 'GET' && req.headers['x-mono-csrf'] !== csrfFor(who.token)) {
      reply.status(403).send({ ok: false, error: 'csrf' });
      return null;
    }
    return who;
  };

  app.put('/api/me/feed', async (req, reply) => {
    const who = await guard(req, reply);
    if (!who) return;
    await commit(() => bridge.setFeed(who.username, ((req.body || {}) as any).feed));
    return { ok: true };
  });

  /* Mono Scripts can also run on a Mono server (runs on a clock, web apps,
     mail, Google and GitHub sign-ins). None of that exists here: scripts run
     in the browser only. Say so plainly instead of "not found". */
  const notHere = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!(await guard(req, reply))) return;
    return reply.status(501).send({ ok: false, error: 'This part of Mono Scripts needs a Mono server and is not available here.' });
  };
  for (const p of ['/api/scripts/*', '/api/google/*', '/api/github/*']) app.all(p, notHere);

  app.get('/api/users/check', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    return { ok: true, exists: false, username: null };
  });

  /* ----------------------------------------------------- workbooks -- */
  app.get('/api/workbooks', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    return {
      ok: true,
      workbooks: bridge.books().map((id) => ({ id, name: bridge.bookName(id), role: 'owner', sharedCount: 0, ownerName: 'Levanto', version: bridge.version(id) }))
    };
  });

  app.get('/api/workbook/:id', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const id = String((req.params as any).id);
    if (!bridge.hasBook(id)) return reply.status(404).send({ ok: false, error: 'not_found' });
    await commit(() => undefined);                 // new tabs get their ids before they are named in the answer
    return {
      ok: true, workbook: bridge.workbookJson(id), version: bridge.version(id), role: 'owner',
      meta: { name: bridge.bookName(id), ownerName: 'Levanto', sharedCount: 0 }
    };
  });

  /* Mono Sheets gzips a large save; the server's compression plugin inflates
     it — but only after the sign-in has been checked, so a stranger cannot
     make the server unpack and read a huge body. */
  const big = {
    bodyLimit: 150 * 1024 * 1024,
    decompress: {},
    onRequest: async (req: FastifyRequest, reply: FastifyReply) => { if (!(await guard(req, reply))) return reply; }
  } as any;

  const write = (full: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const who = await guard(req, reply);
    if (!who) return;
    const id = String((req.params as any).id);
    if (!bridge.hasBook(id)) {
      return full ? reply.status(403).send({ ok: false, error: 'forbidden', detail: 'New workbooks are not kept here. The data lives in "New Base".' })
                  : reply.status(409).send({ ok: false, error: 'unpatchable', detail: 'nothing stored yet' });
    }
    const body = (req.body || {}) as any;
    const client = String(req.headers['x-mono-client'] || '');
    const base = body.baseVersion === undefined || body.baseVersion === null ? null : Number(body.baseVersion);
    let version = 0;
    try {
      version = (await applyEdit(who.username, id, () => full ? bridge.applyFull(id, body.workbook ?? body, base, client)
                                                               : bridge.applyPatch(id, body.patch || {}, base, client))).version;
    } catch (e) {
      if (e instanceof BridgeError) {
        if (e.code === 'conflict') return reply.status(409).send({ ok: false, error: 'conflict', version: bridge.version(id) });
        if (e.code === 'sheet_delete_forbidden') {
          return reply.status(403).send({ ok: false, error: 'sheet_delete_forbidden', detail: 'A data sheet cannot be deleted from here.' });
        }
        return reply.status(422).send({ ok: false, error: 'unpatchable', detail: e.message });
      }
      throw e;
    }
    return { ok: true, version };
  };
  app.patch('/api/workbook/:id', big, write(false));
  app.put('/api/workbook/:id', big, write(true));

  app.delete('/api/workbook/:id', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    return reply.status(403).send({ ok: false, error: 'forbidden', detail: 'The data workbooks cannot be deleted.' });
  });

  /* ------------------------------------------------- live updates -- */
  app.get('/api/live', async (req, reply) => {
    const who = await whoIs(cookieOf(req));
    if (!who) return reply.status(401).send({ ok: false, error: 'auth_required' });
    const ids = String((req.query as any).ids || '').split(',').filter((id) => bridge.hasBook(id)).slice(0, 10);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    for (const id of ids) {
      bridge.watch(id, res);
      res.write('data: ' + JSON.stringify({ id, v: bridge.version(id), hello: true }) + '\n\n');
    }
    const beat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch { /* closed */ } }, 25000);
    req.raw.on('close', () => { clearInterval(beat); bridge.unwatch(res); });
  });
}
