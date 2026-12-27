/**
 * The Dispatch app: its page (/dispatch) and the calls it makes.
 *
 * People sign in as they do for the forms; the screens each may open are
 * ticked in the admin panel (dispatch/access.ts) and checked here on every
 * call. A load is saved by the Dispatch form's own writer, a repolish scan by
 * the forms' own logic, so both apps always agree about a slab.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { commit, rt, run, wb } from '../app.js';
import { ssoSnippet } from './sso.js';
import { SCREENS, screensOf } from '../dispatch/access.js';
import { dispatchGrades, find, items, slabKey, type Item } from '../dispatch/model.js';
import * as stock from '../dispatch/stock.js';
import { Refusal } from '../dispatch/stock.js';
import * as queue from '../dispatch/labelqueue.js';
import { col, tabBy, toDate } from '../reports/data.js';

interface Me { username: string; display: string; role: string; screens: string[] }

/** Who is asking. Read from the person's own row each time: access taken away stops at the next tap. */
async function whoIs(req: FastifyRequest, need?: string): Promise<Me> {
  const h = String(req.headers.authorization || '');
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token) throw new Refusal('Sign in first.', 401);
  let sess: any;
  try { sess = await run('fRequireSession_', [token]); } catch (e: any) { throw new Refusal(String((e && e.message) || e), 401); }
  const u: any = rt.call('fFindUser_', [sess.username]);
  if (!u || !u.active) throw new Refusal('This account is switched off.', 401);
  const me = { username: String(u.username), display: String(u.display || u.username), role: String(u.role), screens: screensOf(wb, u.username, u.role) };
  if (!me.screens.length || (need && me.screens.indexOf(need) === -1)) throw new Refusal('This screen has not been given to you. Ask your administrator.', 403);
  return me;
}

const dmy = (d: Date | null) => (d ? String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear() : '');
const view = (it: Item) => ({ slab: it.slab, design: it.design, designName: it.designName, size: it.size, grade: it.grade });

/** Why this slab may not go on a load, or '' when it may. */
function refuse(raw: unknown): string {
  const k = slabKey(raw), it = find(k);
  if (!it) return k + ' is not in the records.';
  if (it.status === 'dispatched') return it.slab + ' has already been dispatched' + (it.container ? ' in ' + it.container : '') + (it.dispatchedAt ? ' on ' + dmy(it.dispatchedAt) : '') + '.';
  if (it.status === 'repolish') return it.slab + ' is marked Repolish Required. It can go once Q.C. has graded it again.';
  if (it.status === 'noqc') return it.slab + ' has not been through Q.C. yet.';
  return '';
}

/** The last loads, newest first: one line per container and moment of saving. */
function loads(limit: number) {
  const t = tabBy(/^dispatch form$/i);
  if (!t) return [];
  const cS = col(t, /^slab\s*(number|no\.?)$/i), cT = col(t, /^time\s*stamp$/i), cC = col(t, /^container/i);
  const cG = col(t, /^dispatched\s*grade$/i) || col(t, /^grade$/i), cW = col(t, /^(email address|email|username|entered by)$/i);
  const out: { container: string; at: Date | null; by: string; slabs: { slab: string; grade: string }[] }[] = [];
  let last = '';
  for (let r = t.lastRow(); r >= 2; r--) {
    const slab = String((cS && t.get(r, cS)) || '').trim();
    if (!slab) continue;
    const at = cT ? toDate(t.get(r, cT)) : null, container = String((cC && t.get(r, cC)) || '').trim(), by = String((cW && t.get(r, cW)) || '').trim().split('@')[0];
    const key = container + '|' + (at ? at.getTime() : '') + '|' + by;
    if (key !== last) { if (out.length >= limit) break; out.push({ container, at, by, slabs: [] }); last = key; }
    out[out.length - 1].slabs.unshift({ slab, grade: String((cG && t.get(r, cG)) || '').trim() });
  }
  return out;
}

/** A save the phone sent twice (the answer was lost on the way) is carried out once. */
const done = new Map<string, { at: number; body: unknown }>();
function once(id: string): unknown | undefined {
  for (const [k, v] of done) if (Date.now() - v.at > 6 * 3600_000) done.delete(k);
  return id ? done.get(id)?.body : undefined;
}

function checkView(c: stock.Check) {
  const all = stock.lines(c), found = all.filter((x) => x.found).length;
  const names: Record<string, string> = {};
  for (const it of items().values()) if (it.design && !names[it.design]) names[it.design] = it.designName;
  const recent = [...stock.scansOf(c.id).values()].slice(-25).reverse();
  return {
    check: { id: c.id, startedAt: c.startedAt, startedBy: c.startedBy, from: c.from, finishedAt: c.finishedAt, finishedBy: c.finishedBy },
    total: all.length, found, groups: stock.groups(all), names, recent, extras: stock.extras(c.id)
  };
}

export async function dispatchRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------------------------------- the page -- */
  const dist = path.join(config.root, 'public', 'dispatch');
  let html: string | null = null;
  const page = async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8');
    if (html === null || process.env.NODE_ENV !== 'production') {
      const index = path.join(dist, 'index.html');
      if (!fs.existsSync(index)) return '<!doctype html><meta charset="utf-8"><title>Dispatch</title><p style="font:16px system-ui;padding:24px">The Dispatch app has not been built on this server yet.</p>';
      html = fs.readFileSync(index, 'utf8').replace('<!--SIGNIN-->', () => ssoSnippet('forms'));
    }
    return html;
  };
  app.get('/dispatch', page);
  app.get('/dispatch/', page);
  app.get('/dispatch/assets/:file', async (req, reply) => {
    const name = String((req.params as any).file || ''), file = path.join(dist, 'assets', path.basename(name));
    if (!/^[\w.-]+$/.test(name) || !fs.existsSync(file)) return reply.status(404).send({ ok: false });
    const type = name.endsWith('.js') ? 'application/javascript; charset=utf-8' : name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream';
    return reply.header('Cache-Control', 'public, max-age=31536000, immutable').type(type).send(fs.readFileSync(file));
  });
  /* The label itself, shared by this app and the forms' Q.C. entry; and what tells the phone about it after that entry. */
  for (const f of ['slab-labels.js', 'qc-labels.js']) {
    app.get('/' + f, async (_req, reply) => reply.header('Cache-Control', 'no-cache').type('application/javascript; charset=utf-8').send(fs.readFileSync(path.join(config.root, 'extras', f))));
  }

  /* The page left open on the computer with the label printer. No sign-in: it has a key of its own. */
  app.get('/label-station', async (_req, reply) => reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(fs.readFileSync(path.join(config.root, 'extras', 'label-station.html'))));
  app.post('/api/label-station', async (req, reply) => {
    const b: any = req.body && typeof req.body === 'object' ? req.body : {};
    reply.header('Cache-Control', 'no-store');
    const done = (Array.isArray(b.done) ? b.done : []).slice(0, 500).map(String);
    return { ok: true, ...(await queue.next(String(b.key || ''), String(b.page || ''), b.opened === true, done, Math.max(0, Number(b.held) || 0), b.per === 3 ? 3 : 1, (f) => { reply.raw.on('close', f); })) };
  });

  /* ------------------------------------------------------- the calls -- */
  await app.register(async (s) => {
    s.setErrorHandler((err: any, req, reply) => {
      const status = err instanceof Refusal ? err.status : (err.statusCode && err.statusCode < 500 ? err.statusCode : 500);
      if (status >= 500) req.log.error(err);
      reply.status(status).header('Cache-Control', 'no-store').send({ ok: false, error: status >= 500 ? 'Something went wrong on the server.' : String(err.message) });
    });
    s.addHook('onSend', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); });
    const body = (req: FastifyRequest): any => (req.body && typeof req.body === 'object' ? req.body : {});

    s.get('/api/dispatch/me', async (req) => {
      const me = await whoIs(req);
      let waiting = 0;
      if (me.screens.indexOf('repolish') !== -1) for (const it of items().values()) if (it.status === 'repolish' && !it.ready) waiting++;
      return { ok: true, me: { name: me.display, username: me.username, role: me.role }, screens: SCREENS.filter((x) => me.screens.indexOf(x.key) !== -1).map((x) => x.key), waiting, verifying: !!stock.running(),
        unprinted: me.screens.indexOf('labels') !== -1 && !queue.printer().on ? queue.waiting().length : 0 };
    });

    /* dispatch */
    s.get('/api/dispatch/ready', async (req) => {
      await whoIs(req, 'dispatch');
      let ready = 0;
      for (const it of items().values()) if (it.status === 'stock') ready++;
      return { ok: true, ready, grades: dispatchGrades() };
    });
    s.get('/api/dispatch/history', async (req) => { await whoIs(req, 'dispatch'); return { ok: true, loads: loads(40) }; });
    s.post('/api/dispatch/check', async (req) => {
      await whoIs(req, 'dispatch');
      const no = refuse(body(req).slab);
      if (no) throw new Refusal(no);
      const it = find(body(req).slab)!;
      /* C# and Sample are Q.C. grades the Dispatch form does not have: the person picks one, as on that form. */
      return { ok: true, slab: view(it), grade: dispatchGrades().indexOf(it.grade) === -1 ? '' : it.grade };
    });
    s.post('/api/dispatch/submit', async (req) => {
      const me = await whoIs(req, 'dispatch'), b = body(req), id = String(b.id || '').slice(0, 80);
      const before = once(me.username + '|' + id);
      if (id && before) return before;
      const container = String(b.container || '').trim();
      if (!container) throw new Refusal('Type the container number.', 400);
      if (container.length > 100) throw new Refusal('That container number is too long.', 400);
      const list: any[] = Array.isArray(b.slabs) ? b.slabs : [];
      if (!list.length) throw new Refusal('Scan at least one slab.', 400);
      const seen = new Set<string>(), grades = dispatchGrades(), slabs: { slab: string; grade: string }[] = [];
      for (const x of list) {
        const k = slabKey(x && x.slab);
        if (seen.has(k)) throw new Refusal(k + ' is on this list twice.');
        seen.add(k);
        const no = refuse(k);
        if (no) throw new Refusal(no + ' Take it off the list and submit again.');
        const it = find(k)!;
        if (grades.indexOf(String(x.grade)) === -1) throw new Refusal('Choose a grade for ' + it.slab + '.', 400);
        slabs.push({ slab: it.slab, grade: String(x.grade) });
      }
      const r: any = await run('fScanDispatchSave_', [{ container, slabs }, me.username]);
      if (!r || !r.ok) throw new Refusal('Could not save: ' + ((r && r.error) || 'no reason given.'));
      const out = { ok: true, container, count: slabs.length, note: String(r.note || '') };
      if (id) done.set(me.username + '|' + id, { at: Date.now(), body: out });
      return out;
    });

    /* repolish */
    s.get('/api/dispatch/repolish', async (req) => {
      await whoIs(req, 'repolish');
      const list = [...items().values()].filter((it) => it.status === 'repolish')
        .sort((a, b) => (b.qcAt ? b.qcAt.getTime() : 0) - (a.qcAt ? a.qcAt.getTime() : 0))
        .map((it) => ({ ...view(it), at: it.qcAt, by: it.qcBy, defects: it.defects, remark: it.remark, times: it.qcRows, ready: it.ready }));
      return { ok: true, waiting: list.filter((x) => !x.ready), ready: list.filter((x) => x.ready) };
    });
    s.post('/api/dispatch/repolish', async (req) => {
      const me = await whoIs(req, 'repolish'), k = slabKey(body(req).slab), it = find(k);
      if (!it) throw new Refusal(k + ' is not in the records.');
      if (it.status !== 'repolish') {
        throw new Refusal(it.slab + (it.status === 'dispatched' ? ' has been dispatched.' : it.status === 'noqc' ? ' has not been through Q.C. yet.' : ' is graded ' + it.grade + ' and was not sent for repolish.'));
      }
      const r: any = await run('fRepolishScan_', [it.slab, me.username]);
      if (!r || !r.ok) throw new Refusal((r && r.error) || 'Could not save the scan.');
      return { ok: true, slab: view(it) };
    });

    /* stock verification */
    s.get('/api/dispatch/stock', async (req) => {
      await whoIs(req, 'stock');
      const from = String((req.query as any).from || '');
      const c = stock.running(), names: Record<string, string> = {}, now = stock.standing(from);
      for (const it of now) names[it.design] = it.designName;
      return { ok: true, running: c, stock: { total: now.length, repolish: now.filter((x) => x.status === 'repolish').length, groups: stock.groups(now), names }, past: stock.checks().filter((x) => x.finishedAt).slice(0, 30) };
    });
    s.post('/api/dispatch/stock/start', async (req) => {
      const me = await whoIs(req, 'stock');
      return { ok: true, check: await commit(() => stock.start(me.username, String(body(req).from || '').trim())) };
    });
    s.get('/api/dispatch/stock/:id', async (req) => { await whoIs(req, 'stock'); return { ok: true, ...checkView(stock.checkBy(String((req.params as any).id))) }; });
    /** The slabs themselves, still to be found or already found; one design and size, or all. */
    s.get('/api/dispatch/stock/:id/slabs', async (req) => {
      await whoIs(req, 'stock');
      const q = req.query as any, want = q.show === 'found';
      const list = stock.lines(stock.checkBy(String((req.params as any).id)))
        .filter((x) => x.found === want && (q.design === undefined || x.design === q.design) && (q.size === undefined || x.size === q.size))
        .map(({ found: _f, ...x }) => x).sort((a, b) => a.slab.localeCompare(b.slab, undefined, { numeric: true }));
      return { ok: true, slabs: list };
    });
    s.post('/api/dispatch/stock/:id/scan', async (req) => {
      const me = await whoIs(req, 'stock'), id = String((req.params as any).id);
      const scan = await commit(() => stock.scan(id, body(req).slab, me.username));
      return { ok: true, scan };
    });
    s.post('/api/dispatch/stock/:id/finish', async (req) => {
      const me = await whoIs(req, 'stock'), id = String((req.params as any).id);
      return { ok: true, check: await commit(() => stock.finish(id, me.username)) };
    });

    /* labels */
    s.get('/api/dispatch/labels', async (req) => {
      await whoIs(req, 'labels');
      const list = [...items().values()].filter((it) => it.qcRows && it.status !== 'dispatched')
        .sort((a, b) => b.qcRow - a.qcRow).slice(0, 40).map((it) => ({ ...view(it), at: it.qcAt, by: it.qcBy }));
      return { ok: true, latest: list, printer: queue.printer(), waiting: queue.waiting().map((j) => ({ slab: j.slab, copies: j.copies, by: j.by, at: new Date(j.at) })) };
    });
    s.post('/api/dispatch/labels/print', async (req) => {
      const me = await whoIs(req, 'labels'), b = body(req);
      const slabs = (Array.isArray(b.slabs) ? b.slabs : []).slice(0, 200).map((x: unknown) => { const it = find(x); if (!it) throw new Refusal(slabKey(x) + ' is not in the records.'); return it.slab; });
      await queue.add(slabs.map((slab: string) => ({ slab, copies: b.copies })), me.username);
      return { ok: true, printer: queue.printer() };
    });
    s.post('/api/dispatch/labels/clear', async (req) => { await whoIs(req, 'labels'); return { ok: true, count: await queue.clear() }; });
    /** This computer becomes the label printer; the one before it stops. */
    s.post('/api/dispatch/labels/station', async (req) => { const me = await whoIs(req, 'labels'); return { ok: true, key: await queue.setUp(me.username) }; });
    s.post('/api/dispatch/labels/station/off', async (req) => { await whoIs(req, 'labels'); await queue.turnOff(); return { ok: true }; });
    /** Slab numbers holding what has been typed so far: those that begin with it, then those that end with it, then the rest; newest first. */
    s.get('/api/dispatch/labels/like', async (req) => {
      await whoIs(req, 'labels');
      const q = slabKey(String((req.query as any).q || '').slice(0, 40)), hits: { it: Item; rank: number; n: number }[] = [];
      let n = 0;
      if (q) for (const [k, it] of items()) {
        n++;
        const at = k.indexOf(q);
        if (at !== -1) hits.push({ it, n, rank: at === 0 ? 0 : k.endsWith(q) ? 1 : 2 });
      }
      hits.sort((a, b) => a.rank - b.rank || b.n - a.n);
      return { ok: true, total: hits.length, slabs: hits.slice(0, 8).map((h) => view(h.it)) };
    });
    /** Look numbers up before their labels are made: a label with a mistyped number is worse than none. */
    s.post('/api/dispatch/labels', async (req) => {
      await whoIs(req, 'labels');
      const asked = String(body(req).text || '').split(/[\s,;]+/).map(slabKey).filter(Boolean).slice(0, 200);
      const found: ReturnType<typeof view>[] = [], unknown: string[] = [];
      for (const k of new Set(asked)) { const it = find(k); if (it) found.push(view(it)); else unknown.push(k); }
      return { ok: true, found, unknown };
    });
  });
}
