/**
 * Stickers, scanner stations, repolish and the stock check: their page and
 * the calls it makes. Everything here is new and stands beside the forms app;
 * none of the forms' own calls or tabs are changed by it.
 *
 * A person signs in exactly as for the forms (the same sign-in is used), and
 * sees only the screens an administrator has ticked for them (slabs/access.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { config } from '../config.js';
import { rt, wb, run, commit } from '../app.js';
import { ssoSnippet } from './sso.js';
import { SLAB_KEYS, usableKeys } from '../slabs/access.js';
import { slabs, dispatchGrades, qcGrades, qcDefects } from '../slabs/core.js';
import { statusOf, slabKey, STATUS_WORDS, TABS, type SlabInfo } from '../slabs/model.js';
import { addRow } from '../slabs/tabs.js';

export class Refused extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

export interface Me { username: string; display: string; role: string; keys: string[] }

/** Who is asking, from the forms sign-in they hold. `need`: a screen they must have been given. */
export async function whoIs(req: FastifyRequest, need?: string | string[]): Promise<Me> {
  const h = String(req.headers.authorization || '');
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!token) throw new Refused(401, 'Sign in first.');
  let s: any;
  try { s = await run('fRequireSession_', [token]); }
  catch (e: any) { throw new Refused(401, String((e && e.message) || e)); }
  /* Read from the person's row, not from the sign-in: access taken away stops at the next tap. */
  const u: any = rt.call('fFindUser_', [s.username]);
  if (!u || !u.active) throw new Refused(401, 'This account is switched off.');
  const me: Me = { username: u.username, display: u.display || u.username, role: u.role, keys: usableKeys(wb, u.username, u.role) };
  const wanted = need === undefined ? [] : Array.isArray(need) ? need : [need];
  if (wanted.length && !wanted.some((k) => me.keys.indexOf(k) !== -1)) {
    throw new Refused(403, 'This screen has not been given to you. Ask an administrator.');
  }
  return me;
}

/** A slab as the screens show it. */
export function view(s: SlabInfo | null, asked = '') {
  const st = statusOf(s);
  return {
    slab: s ? s.slab : slabKey(asked), status: st, statusText: STATUS_WORDS[st],
    design: s ? s.design : '', size: s ? s.size : '', thickness: s ? s.thickness : '',
    grade: s ? s.grade : '', gradeFrom: s ? s.gradeFrom : '', rounds: s ? s.rounds : 0,
    dispatched: s && s.dispatched ? { ref: s.dispatched.ref, at: s.dispatched.at, grade: s.dispatched.grade } : null,
    repolish: s && s.repolish ? { since: s.repolish.since, round: s.repolish.round } : null
  };
}

/** Record a print in the Sticker Prints tab. Call inside commit(). */
export function logPrint(me: Me, slab: string, grade: string, copies: number, source: string, note = ''): void {
  addRow(wb, TABS.prints, { Timestamp: new Date(), Username: me.username, 'Slab Number': slab, Grade: grade, Labels: copies, 'Printed From': source, Note: note });
}

const PRINT_SOURCES: Record<string, string> = {
  qc: 'After Q.C. entry', form: 'Print Stickers', repolish: 'After Repolish QC', stock: 'Assigned in stock check', test: 'Test page'
};

let pageText: string | null = null;

export async function slabRoutes(app: FastifyInstance): Promise<void> {
  const dir = path.join(config.root, 'extras', 'slabs');

  /* A refusal is an answer, not a crash: the page shows its words. */
  const guard = <T>(fn: (req: FastifyRequest, reply: FastifyReply) => Promise<T>) => async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    try { return await fn(req, reply); }
    catch (e: any) {
      if (e instanceof Refused) return reply.status(e.status).send({ ok: false, error: e.message, ...e.extra });
      req.log.error({ err: e }, 'slab call failed');
      return reply.status(500).send({ ok: false, error: 'Something went wrong on the server: ' + String((e && e.message) || e) });
    }
  };

  const page = async (_req: FastifyRequest, reply: FastifyReply) => {
    if (pageText === null || process.env.NODE_ENV !== 'production') {
      pageText = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace('<!--SIGNIN-->', () => ssoSnippet('forms'));
    }
    return reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(pageText);
  };
  app.get('/slabs', page);
  app.get('/slabs/', page);
  await app.register(fastifyStatic, {
    root: dir, prefix: '/slabs/assets/', index: false, decorateReply: false, dotfiles: 'ignore', cacheControl: false,
    setHeaders: (res) => { res.setHeader('Cache-Control', 'no-cache'); }
  });

  /* ------------------------------------------------------------- me -- */
  app.get('/api/slabs/me', guard(async (req) => {
    const me = await whoIs(req);
    return {
      ok: true, user: { username: me.username, display: me.display, role: me.role }, keys: me.keys,
      screens: SLAB_KEYS.filter((k) => me.keys.indexOf(k.key) !== -1).map((k) => ({ key: k.key, title: k.title, hint: k.hint })),
      grades: { qc: qcGrades(), dispatch: dispatchGrades() }, defects: qcDefects(),
      /* Shown on the page so a test copy is never mistaken for the real one. */
      testCopy: !config.telegram
    };
  }));

  /* ---------------------------------------------------------- slabs -- */
  app.get('/api/slabs/slab', guard(async (req) => {
    await whoIs(req, SLAB_KEYS.map((k) => k.key));
    const asked = slabKey((req.query as any).s);
    if (!asked) throw new Refused(400, 'No slab number given.');
    return { ok: true, slab: view(slabs().get(asked), asked) };
  }));

  /** Newest first; `q` is any part of the number. `only`: stock | repolish | all. */
  app.get('/api/slabs/search', guard(async (req) => {
    await whoIs(req, SLAB_KEYS.map((k) => k.key));
    const q = slabKey((req.query as any).q);
    const only = String((req.query as any).only || 'all');
    const limit = Math.min(Math.max(parseInt((req.query as any).limit, 10) || 40, 1), 200);
    const ix = slabs(), out: ReturnType<typeof view>[] = [];
    let more = false;
    for (let i = ix.order.length - 1; i >= 0; i--) {
      const s = ix.get(ix.order[i])!;
      if (!s.known || (q && s.slab.indexOf(q) === -1)) continue;
      if (only !== 'all' && statusOf(s) !== only) continue;
      if (out.length >= limit) { more = true; break; }
      out.push(view(s));
    }
    return { ok: true, slabs: out, more, total: ix.size };
  }));

  /* -------------------------------------------------------- stickers -- */
  /**
   * "I am about to print": checks the slab, records the print, and answers
   * with what goes on the label. The grade always comes from here, never from
   * the phone, so a label cannot carry a grade the sheet does not hold.
   */
  app.post('/api/slabs/print', guard(async (req) => {
    const me = await whoIs(req, 'stickers');
    const b = (req.body || {}) as any;
    const asked = slabKey(b.slab);
    const source = PRINT_SOURCES[String(b.source)] ? String(b.source) : 'form';
    const copies = Math.min(Math.max(parseInt(b.copies, 10) || 3, 1), 9);
    const s = slabs().get(asked);
    if (!asked) throw new Refused(400, 'Choose a slab number.');
    if (source === 'test') {
      /* The comparison page prints a made-up or real number; nothing is recorded as a real label. */
      return { ok: true, label: { slab: asked, grade: String(b.grade || (s ? s.grade : '') || 'A').slice(0, 8), copies: 1 }, slab: view(s, asked) };
    }
    if (!s || !s.known) throw new Refused(404, asked + ' is not a slab number in the system.');
    if (s.dispatched && !b.evenIfDispatched) {
      throw new Refused(409, asked + ' was already dispatched' + (s.dispatched.ref ? ' in ' + s.dispatched.ref : '') + '.', { needConfirm: 'dispatched', slab: view(s) });
    }
    await commit(() => logPrint(me, s.slab, s.grade, copies, PRINT_SOURCES[source], s.dispatched ? 'already dispatched' + (s.dispatched.ref ? ' (' + s.dispatched.ref + ')' : '') : ''));
    return { ok: true, label: { slab: s.slab, grade: s.grade, copies }, slab: view(s) };
  }));

  /** The latest prints, newest first. */
  app.get('/api/slabs/prints', guard(async (req) => {
    await whoIs(req, 'stickers');
    const t = wb.rawTab(TABS.prints);
    const out: any[] = [];
    if (t) {
      for (let r = t.lastRow(); r >= 2 && out.length < 30; r--) {
        const at = t.get(r, 1);
        out.push({ at: at instanceof Date ? at.getTime() : 0, user: String(t.get(r, 2) || ''), slab: String(t.get(r, 3) || ''),
          grade: String(t.get(r, 4) || ''), copies: Number(t.get(r, 5)) || 0, from: String(t.get(r, 6) || ''), note: String(t.get(r, 7) || '') });
      }
    }
    return { ok: true, prints: out };
  }));
}
