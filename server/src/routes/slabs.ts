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
import { slabs, sessions, dispatchGrades, qcGrades, qcDefects } from '../slabs/core.js';
import { Refusal, KIND_KEY, KIND_WORDS, shortList, type Kind, type Session, type Via } from '../slabs/sessions.js';
import { statusOf, slabKey, findCol, STATUS_WORDS, TABS, HEADERS, type SlabInfo } from '../slabs/model.js';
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
      if (e instanceof Refusal) return reply.status(409).send({ ok: false, error: e.message });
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
    const b = (req.body || {}) as any;
    /* New labels after Repolish QC belong to that screen, whoever holds Print Stickers. */
    const me = await whoIs(req, b.source === 'repolish' ? ['repolishQc', 'stickers'] : 'stickers');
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
    if (source === 'repolish' && me.keys.indexOf('stickers') === -1 && s.gradeFrom !== 'repolish') {
      throw new Refused(403, 'Labels can be printed from here only for a slab graded after repolish.');
    }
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

  /* ====================================================== scanner stations == */
  /* How long a waiting screen is held before it is told "nothing new". Short
     of the 30 seconds after which proxies start cutting quiet connections. */
  const HOLD_MS = 22000;
  const since = (req: FastifyRequest) => Number((req.query as any).since) || 0;

  function stationState(name: string) {
    const s = sessions.forStation(name);
    return {
      tick: sessions.version, station: name,
      session: s ? {
        id: s.id, kind: s.kind, kindWord: KIND_WORDS[s.kind], ref: s.ref, refType: s.refType, startedBy: s.startedBy, count: s.scans.length,
        stock: s.stock || null,
        last: s.scans.slice(-6).reverse().map((x) => ({ slab: x.slab, grade: x.grade || x.wasGrade, design: x.design, result: x.result || '' }))
      } : null
    };
  }

  app.post('/api/slabs/station/hello', guard(async (req) => {
    const me = await whoIs(req, 'scanner');
    const b = (req.body || {}) as any;
    const st = sessions.hello(String(b.name || ''), String(b.device || ''), me.username);
    return { ok: true, ...stationState(st.name) };
  }));

  app.get('/api/slabs/station/poll', guard(async (req) => {
    const me = await whoIs(req, 'scanner');
    const q = req.query as any;
    const st = sessions.hello(String(q.name || ''), String(q.device || ''), me.username);
    await sessions.wait(since(req), HOLD_MS);
    sessions.hello(st.name, String(q.device || ''), me.username);       // still here
    return { ok: true, ...stationState(st.name) };
  }));

  app.post('/api/slabs/station/scan', guard(async (req) => {
    await whoIs(req, 'scanner');
    const b = (req.body || {}) as any;
    const via: Via = b.via === 'camera' ? 'camera' : b.via === 'typed' ? 'typed' : 'scanner';
    const reply = await commit(() => sessions.scan(String(b.name || ''), String(b.device || ''), String(b.code || '').slice(0, 80), via));
    return { ok: true, reply, ...stationState(String(b.name || '')) };
  }));

  app.post('/api/slabs/station/bye', guard(async (req) => {
    await whoIs(req, 'scanner');
    const b = (req.body || {}) as any;
    sessions.bye(String(b.name || ''), String(b.device || ''));
    return { ok: true };
  }));

  /* ============================================================ sessions == */
  const kindOf = (v: unknown): Kind => {
    const k = String(v || '');
    if (k !== 'dispatch' && k !== 'repolish' && k !== 'stock') throw new Refused(400, 'Unknown kind of session.');
    return k;
  };
  const summary = (s: Session) => ({
    id: s.id, kind: s.kind, kindWord: KIND_WORDS[s.kind], ref: s.ref, refType: s.refType, stations: s.stations,
    startedBy: s.startedBy, startedAt: s.startedAt, count: s.scans.length, stock: s.stock || null
  });
  function full(s: Session) {
    const ix = slabs();
    return {
      ...summary(s),
      blockers: sessions.blockers(s.id),
      scans: s.scans.slice().reverse().map((x) => {
        const now = statusOf(ix.get(x.slab));
        return { slab: x.slab, at: x.at, station: x.station, via: x.via, grade: x.grade, wasGrade: x.wasGrade, design: x.design, size: x.size,
          thickness: x.thickness, result: x.result || '', why: x.why || '', now: s.kind === 'stock' || now === 'stock' ? '' : STATUS_WORDS[now] };
      })
    };
  }
  /** The session, for someone who holds the screen for its kind. */
  async function mine(req: FastifyRequest): Promise<{ me: Me; s: Session }> {
    const s = sessions.get(String((req.params as any).id || ''));
    if (!s) { await whoIs(req, Object.values(KIND_KEY)); throw new Refused(404, 'That session is no longer open. It was finished or cancelled.', { gone: true }); }
    return { me: await whoIs(req, KIND_KEY[s.kind]), s };
  }

  /** Open sessions of one kind and the stations that are waiting. Held until something changes. */
  app.get('/api/slabs/sessions', guard(async (req) => {
    const kind = kindOf((req.query as any).kind);
    await whoIs(req, KIND_KEY[kind]);
    await sessions.wait(since(req), HOLD_MS);
    return { ok: true, tick: sessions.version, sessions: sessions.list(kind).map(summary), stations: sessions.online() };
  }));

  app.post('/api/slabs/sessions', guard(async (req) => {
    const b = (req.body || {}) as any;
    const kind = kindOf(b.kind);
    const me = await whoIs(req, KIND_KEY[kind]);
    const s = await commit(() => sessions.start({
      kind, stations: Array.isArray(b.stations) ? b.stations.map(String) : [], by: me.username, refType: String(b.refType || ''), ref: String(b.ref || ''),
      stock: kind === 'stock' ? stockSetup(b.stock) : undefined
    }));
    return { ok: true, session: full(s) };
  }));

  app.get('/api/slabs/sessions/:id', guard(async (req) => {
    const first = await mine(req);
    await sessions.wait(since(req), HOLD_MS);
    const s = sessions.get(first.s.id);
    if (!s) throw new Refused(404, 'That session is no longer open. It was finished or cancelled.', { gone: true });
    return { ok: true, tick: sessions.version, session: full(s), stations: sessions.online() };
  }));

  app.post('/api/slabs/sessions/:id/grade', guard(async (req) => {
    const { s } = await mine(req);
    const b = (req.body || {}) as any;
    await commit(() => sessions.setGrade(s.id, String(b.slab || ''), String(b.grade || '')));
    return { ok: true, tick: sessions.version, session: full(s) };
  }));

  app.post('/api/slabs/sessions/:id/remove', guard(async (req) => {
    const { s } = await mine(req);
    await commit(() => sessions.remove(s.id, String(((req.body || {}) as any).slab || '')));
    return { ok: true, tick: sessions.version, session: full(s) };
  }));

  /** Add a slab without a scanner: picked from a list or typed by the supervisor. */
  app.post('/api/slabs/sessions/:id/add', guard(async (req) => {
    const { s } = await mine(req);
    const b = (req.body || {}) as any;
    if (s.kind === 'dispatch') throw new Refused(400, 'A dispatch load is scanned. For a load without labels, use the Dispatch form.');
    const reply = await commit(() => sessions.addByHand(s.id, String(b.slab || ''), b.via === 'typed' ? 'typed' : 'list'));
    return { ok: true, reply, tick: sessions.version, session: full(s) };
  }));

  app.post('/api/slabs/sessions/:id/stations', guard(async (req) => {
    const { s } = await mine(req);
    const b = (req.body || {}) as any;
    await commit(() => sessions.setStations(s.id, Array.isArray(b.stations) ? b.stations.map(String) : []));
    return { ok: true, tick: sessions.version, session: full(s) };
  }));

  /** Cancel: nothing is saved, the scanner goes back to waiting. The cancellation itself is on record. */
  app.post('/api/slabs/sessions/:id/cancel', guard(async (req) => {
    const { me, s } = await mine(req);
    await commit(() => {
      logSession(s, me, 'Cancelled', s.scans.length + ' scanned, none saved');
      sessions.close(s.id);
    });
    return { ok: true, cancelled: true };
  }));

  /** Done: save what was scanned, then lock the scanner. */
  app.post('/api/slabs/sessions/:id/done', guard(async (req) => {
    const { me, s } = await mine(req);
    const stop = sessions.blockers(s.id);
    if (stop.length) throw new Refused(409, stop.join(' '));
    if (s.kind === 'dispatch') return finishDispatch(s, me);
    const done = FINISH[s.kind];
    if (!done) throw new Refused(400, 'This kind of session cannot be saved yet.');
    return done(s, me);
  }));

  /* -------------------------------------------------------- dispatch -- */
  async function finishDispatch(s: Session, me: Me) {
    const rows = s.scans.map((x) => ({ slab: x.slab, grade: x.grade }));
    /* The Dispatch form's own writer (legacy/FormsScan.gs): the same rows, the
       same grade-change record, the same refusal of a slab already gone. */
    const res: any = await run('fScanDispatchSave_', [{ container: s.ref, slabs: rows }, me.username]);
    if (!res || !res.ok) throw new Refused(409, 'Could not save: ' + ((res && res.error) || 'the Dispatch form refused the load') + ' Nothing was saved; the session is still open.');
    await commit(() => {
      markDispatchRows(s);
      logSession(s, me, 'Saved', String(res.note || ''));
      sessions.close(s.id);
    });
    rt.cache.clearData();
    return { ok: true, saved: Number(res.rows) || rows.length, changed: Number(res.changed) || 0, note: String(res.note || ''), ref: s.ref, refType: s.refType };
  }

  /**
   * What the manual form does not record, in columns added AFTER its own:
   * container or domestic, the reference on its own, the session and the
   * scanner. The form's columns are written by the form's code and not here.
   */
  function markDispatchRows(s: Session): void {
    const t = wb.rawTab(TABS.dispatch);
    if (!t) return;
    const cSlab = findCol(t, HEADERS.slab);
    if (cSlab === -1) return;
    const col = (name: string) => {
      let c = findCol(t, [name]);
      if (c === -1) { c = Math.max(t.lastCol(), 0); t.set(1, c + 1, name); }
      return c + 1;
    };
    const cType = col('Dispatch Type'), cRef = col('Reference'), cSess = col('Scan Session'), cScanner = col('Scanner');
    const want = new Map(s.scans.map((x) => [x.slab, x] as const));
    for (let r = t.lastRow(); r >= 2 && want.size; r--) {
      const slab = slabKey(t.get(r, cSlab + 1));
      const scan = want.get(slab);
      if (!scan) continue;
      want.delete(slab);
      if (String(t.get(r, cSess) || '')) continue;                   // an older row for the same number: not ours
      t.set(r, cType, s.refType === 'domestic' ? 'Domestic' : 'Container');
      t.set(r, cRef, s.ref);
      t.set(r, cSess, s.id);
      t.set(r, cScanner, scan.station || s.stations.join(', '));
    }
  }

  function logSession(s: Session, me: Me, result: string, note: string): void {
    addRow(wb, TABS.sessions, {
      Session: s.id, Type: KIND_WORDS[s.kind], 'Reference Type': s.refType === 'domestic' ? 'Domestic' : s.refType === 'container' ? 'Container' : '',
      Reference: s.ref, Scanners: s.stations.join(', '), 'Started By': s.startedBy, 'Started At': new Date(s.startedAt),
      'Ended By': me.username, 'Ended At': new Date(), Result: result, Slabs: s.scans.length, Note: note
    });
  }

  /* ---------------------------------------------------------- repolish -- */
  const HOW: Record<string, string> = { scanner: 'Scanned', camera: 'Scanned (camera)', list: 'Picked from list', typed: 'Typed' };

  /** Repolish In, Done: each slab is marked as in repolish from now. */
  async function finishRepolish(s: Session, me: Me) {
    const now = new Date();
    await commit(() => {
      for (const x of s.scans) {
        addRow(wb, TABS.repolishIn, { Timestamp: now, Username: me.username, 'Slab Number': x.slab, Session: s.id, How: HOW[x.via] || x.via, Scanner: x.station, 'Grade Before': x.wasGrade });
      }
      logSession(s, me, 'Saved', '');
      sessions.close(s.id);
    });
    rt.cache.clearData();                              // the Dispatch form's list no longer offers them
    return { ok: true, saved: s.scans.length, changed: 0, note: 'They are no longer offered for dispatch until Repolish QC grades them again.', ref: '', refType: '' };
  }

  /** Slabs waiting for their grading after repolish, longest wait first. */
  app.get('/api/slabs/repolish/waiting', guard(async (req) => {
    await whoIs(req, ['repolishQc', 'repolishIn']);
    const out = slabs().all().filter((x) => statusOf(x) === 'repolish').sort((a, b) => a.repolish!.since - b.repolish!.since).map((x) => view(x));
    return { ok: true, slabs: out };
  }));

  /**
   * Repolish QC: the same questions as Q.C. Final, for a slab that is waiting
   * after repolish. Saved to its own tab — the first grading stays where it is.
   */
  app.post('/api/slabs/repolish/qc', guard(async (req) => {
    const me = await whoIs(req, 'repolishQc');
    const b = (req.body || {}) as any;
    const slab = slabKey(b.slab);
    const s = slabs().get(slab);
    if (!slab) throw new Refused(400, 'Choose a slab.');
    const quality = String(b.quality || '');
    const grade = String(b.grade || '');
    const defects: string[] = (Array.isArray(b.defects) ? b.defects.map(String) : []).filter((d: string) => qcDefects().indexOf(d) !== -1);
    if (quality !== 'Perfect' && quality !== 'Defect') throw new Refused(400, 'Choose Perfect or Defect.');
    if (qcGrades().indexOf(grade) === -1) throw new Refused(400, 'Choose the grade.');
    if (!s || statusOf(s) !== 'repolish') {
      /* The same save arriving twice (a second tap, a retry on bad signal) is not an error. */
      if (s && s.gradeFrom === 'repolish' && s.grade === grade && Date.now() - s.gradeAt < 120000) {
        return { ok: true, duplicate: true, slab: view(s), round: s.rounds };
      }
      throw new Refused(409, slab + ' is not waiting after repolish' + (s ? ' (' + STATUS_WORDS[statusOf(s)].toLowerCase() + ')' : '') + '.');
    }
    const round = s.repolish!.round;
    await commit(() => {
      addRow(wb, TABS.repolishQc, {
        'Slab Number': slab, Timestamp: new Date(), 'Email address': me.username, Quality: quality, 'Material Final Grade': grade,
        Defects: quality === 'Defect' ? defects.join(', ') : '', Remark: String(b.remark || '').trim().slice(0, 500), Round: round, 'Grade Before': s.grade
      });
    });
    rt.cache.clearData();                              // it is a dispatch candidate again, with the new grade
    sessions.poke();
    return { ok: true, slab: view(slabs().get(slab)), round };
  }));

  const FINISH: Partial<Record<Kind, (s: Session, me: Me) => Promise<unknown>>> = { repolish: finishRepolish };
  const stockSetup = (_raw: unknown) => ({ mode: 'open' as const });
  void shortList;
}

