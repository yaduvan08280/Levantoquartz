/**
 * The Store app: its page (/store) and its API (/api/store/...).
 *
 * Every call names its caller by their store sign-in, checks here on the
 * server what they may do, and runs as one database transaction. A save that
 * arrives twice (the phone shell repeats a call when the connection drops)
 * is carried out once: the second gets the first's answer.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { pool } from '../db.js';
import {
  type Db, type Who, StockError, need, tx, one, all, must, may, ROLES, ROLE_LABEL, CLASH, sessionWho, endSession, prodUsers, allRoles, setRoles, peopleWith
} from '../stock/core.js';
import * as S from '../stock/stock.js';
import * as I from '../stock/indents.js';
import * as M from '../stock/maint.js';
import * as P from '../stock/purchase.js';
import * as G from '../stock/gate.js';
import * as A from '../stock/audit.js';
import * as C from '../stock/control.js';
import * as T from '../stock/telegram.js';
import { saveFile, openFile } from '../stock/files.js';
import { isSuper } from '../super.js';

const CAPS = [...ROLES, 'control'] as const;

async function auth(req: FastifyRequest): Promise<Who> {
  const h = String(req.headers.authorization || '');
  const who = await sessionWho(h.startsWith('Bearer ') ? h.slice(7).trim() : '');
  if (!who) throw new StockError(401, 'Sign in first.');
  return who;
}

interface Ctx { who: Who; body: any; params: any; query: any; req: FastifyRequest }
type Handler = (x: Ctx) => Promise<Record<string, unknown> | void>;

export async function storeRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------------------------------- the page -- */
  const dist = path.join(config.root, 'public', 'store');
  const page = async (_req: any, reply: any) => {
    const index = path.join(dist, 'index.html');
    reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8');
    if (!fs.existsSync(index)) return '<!doctype html><meta charset="utf-8"><title>Store</title><p style="font:16px system-ui;padding:24px">The Store app has not been built on this server yet.</p>';
    return fs.readFileSync(index, 'utf8');
  };
  app.get('/store', page);
  app.get('/store/', page);
  app.get('/store/assets/:file', async (req, reply) => {
    const name = String((req.params as any).file || '');
    const file = path.join(dist, 'assets', path.basename(name));
    if (!/^[\w.-]+$/.test(name) || !fs.existsSync(file)) return reply.status(404).send({ ok: false });
    const type = name.endsWith('.js') ? 'application/javascript; charset=utf-8' : name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream';
    return reply.header('Cache-Control', 'public, max-age=31536000, immutable').type(type).send(fs.readFileSync(file));
  });

  await app.register(async (s) => {
    s.setErrorHandler((err: any, req, reply) => {
      const status = err instanceof StockError ? err.status : (err.statusCode && err.statusCode < 500 ? err.statusCode : 500);
      if (status >= 500) req.log.error(err);
      reply.status(status).header('Cache-Control', 'no-store').send({ ok: false, error: status >= 500 ? 'Something went wrong on the server.' : String(err.message) });
    });

    const get = (url: string, h: Handler) => s.get(url, async (req, reply) => {
      const who = await auth(req);
      reply.header('Cache-Control', 'no-store');
      return { ok: true, ...((await h({ who, body: {}, params: req.params || {}, query: req.query || {}, req })) || {}) };
    });
    /** A change. With an X-Request-Id it is carried out once, however often it arrives. */
    const post = (url: string, h: Handler) => s.post(url, async (req, reply) => {
      const who = await auth(req);
      reply.header('Cache-Control', 'no-store');
      const rid = String(req.headers['x-request-id'] || '').slice(0, 80);
      if (rid) {
        const first = await pool.query('INSERT INTO st_requests(id, person_id) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [rid, who.id]);
        if (!first.rowCount) {
          const prev = await one<any>(pool, `SELECT person_id, status, body, (at < now() - interval '30 seconds') AS stale FROM st_requests WHERE id = $1`, [rid]);
          if (prev && prev.person_id === who.id && prev.body) return reply.status(prev.status || 200).send(prev.body);
          /* The first try never finished (the server was restarted under it): its transaction
             was undone with it, so this one is carried out in its place. */
          const taken = prev && prev.person_id === who.id && prev.stale
            ? await pool.query(`UPDATE st_requests SET at = now() WHERE id = $1 AND body IS NULL AND at < now() - interval '30 seconds'`, [rid]) : null;
          if (!taken || !taken.rowCount) throw new StockError(409, 'That is still being saved. Give it a moment.');
        }
      }
      try {
        const out = { ok: true, ...((await h({ who, body: (req.body && typeof req.body === 'object' ? req.body : {}), params: req.params || {}, query: req.query || {}, req })) || {}) };
        if (rid) await pool.query('UPDATE st_requests SET status = 200, body = $2 WHERE id = $1', [rid, JSON.stringify(out)]);
        return out;
      } catch (e) {
        if (rid) await pool.query('DELETE FROM st_requests WHERE id = $1', [rid]).catch(() => undefined);
        throw e;
      }
    });
    const id = (x: Ctx, name = 'id') => { const n = Number(x.params[name]); need(Number.isInteger(n) && n > 0, 'That address is not right.', 404); return n; };
    const T_ = <R>(work: (c: Db) => Promise<R>) => tx(work);

    /* ---------------------------------------------------- who am I -- */
    get('/me', async ({ who }) => {
      const unread = await one<{ n: number }>(pool, 'SELECT count(*)::int AS n FROM st_notifications WHERE person_id = $1 AND read_at IS NULL', [who.id]);
      const waiting = await one<{ n: number }>(pool,
        `SELECT count(*)::int AS n FROM st_issues x JOIN st_indents i ON i.id = x.indent_id WHERE i.raised_by = $1 AND x.confirmed_at IS NULL`, [who.id]);
      const u = prodUsers().find((p) => p.username.toLowerCase() === who.username.toLowerCase());
      return {
        me: { id: who.id, name: who.name, username: who.username, caps: CAPS.filter((c) => may(who, c)) },
        unread: unread!.n, to_confirm: waiting!.n, telegram: { bot: T.botPublic().username, linked: !!(u && u.chatId) }
      };
    });
    post('/logout', async ({ req }) => { await endSession(String(req.headers.authorization || '').slice(7).trim()); });

    get('/notifications', async ({ who }) => ({
      notifications: await all(pool, 'SELECT id, title, body, link, created_at, read_at FROM st_notifications WHERE person_id = $1 ORDER BY id DESC LIMIT 100', [who.id])
    }));
    post('/notifications/read', async ({ who, body }) => {
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter((n: number) => n > 0) : null;
      await pool.query('UPDATE st_notifications SET read_at = now() WHERE person_id = $1 AND read_at IS NULL AND ($2::bigint[] IS NULL OR id = ANY($2::bigint[]))', [who.id, ids]);
    });

    get('/telegram', async ({ who }) => {
      const u = prodUsers().find((p) => p.username.toLowerCase() === who.username.toLowerCase());
      return { bot: T.botPublic().username, linked: !!(u && u.chatId) };
    });
    post('/telegram/link', async ({ who }) => {
      const l = await T.linkFor(who.username);
      need(l, 'Telegram is not set up for the Store app yet.', 409);
      return l!;
    });

    /* ------------------------------------------------------- files -- */
    s.post('/files', async (req, reply) => {
      const who = await auth(req);
      reply.header('Cache-Control', 'no-store');
      const kind = String((req.query as any).kind || 'other');
      const part = await (req as any).file();
      need(part, 'No file arrived.');
      const data: Buffer = await part.toBuffer();
      need(!part.file.truncated, 'That file is too large.');
      return { ok: true, file: await saveFile(who, kind, part.filename || 'file', part.mimetype, data) };
    });
    s.get('/files/:id', async (req, reply) => {
      const who = await auth(req);
      const f = await openFile(who, String((req.params as any).id));
      return reply.header('Cache-Control', 'private, max-age=3600').header('Content-Disposition', 'inline; filename="' + f.name.replace(/"/g, '') + '"')
        .header('Content-Security-Policy', "default-src 'none'; sandbox").type(f.mime).send(fs.createReadStream(f.path));
    });

    /* ----------------------------------- sections, shelves, items -- */
    get('/sections', async () => ({ sections: await all(pool, 'SELECT id, name, active FROM st_sections ORDER BY name') }));
    post('/sections', async ({ who, body }) => { must(who, 'control'); return { section: await T_((c) => S.saveSection(c, who, body)) }; });
    get('/shelves', async ({ who }) => { must(who, 'store', 'store_manager'); return { shelves: await all(pool, 'SELECT id, code, name, active, (SELECT count(*)::int FROM st_items i WHERE i.shelf_id = st_shelves.id AND i.active) AS items FROM st_shelves ORDER BY code') }; });
    post('/shelves', async ({ who, body }) => { must(who, 'store_manager'); return { shelf: await T_((c) => S.saveShelf(c, who, body)) }; });

    get('/items', async ({ who, query }) => ({ items: await T_((c) => S.searchItems(c, who, { q: query.q, low: query.low === '1', all: query.all === '1' && may(who, 'store_manager'), limit: query.limit })) }));
    get('/items/:id', async (x) => {
      const { who } = x;
      must(who, 'store', 'store_manager', 'purchase', 'approver');
      return T_(async (c) => {
        const item: any = await S.itemById(c, id(x));
        const extra = await one<any>(c, `SELECT i.cancel_reason, sh.code AS shelf, sc.name AS scrap_name FROM st_items i LEFT JOIN st_shelves sh ON sh.id = i.shelf_id LEFT JOIN st_scrap_items sc ON sc.id = i.scrap_item_id WHERE i.id = $1`, [item.id]);
        return { item: { ...item, ...extra }, ledger: await S.ledger(c, item.id), rule: await one(c, 'SELECT factor::float8 AS factor, min_above::float8 AS min_above FROM st_usage_rules WHERE item_id = $1', [item.id]) };
      });
    });
    post('/items', async ({ who, body }) => { must(who, 'store_manager'); return { item: await T_((c) => S.createItem(c, who, body)) }; });
    post('/items/import', async ({ who, body }) => { must(who, 'store_manager'); return T_((c) => S.importItems(c, who, body.rows)); });
    post('/items/:id', async (x) => { must(x.who, 'store_manager'); return { item: await T_((c) => S.updateItem(c, x.who, id(x), x.body)) }; });
    post('/items/:id/cancel', async (x) => { must(x.who, 'store_manager'); return { item: await T_((c) => S.cancelItem(c, x.who, id(x), x.body.reason, x.body.restore === true)) }; });
    post('/items/:id/opening', async (x) => { must(x.who, 'store_manager'); return { item: await T_((c) => S.openingStock(c, x.who, id(x), x.body.qty)) }; });
    /* Only the store manager adds or subtracts stock by hand. */
    post('/items/:id/adjust', async (x) => { must(x.who, 'store_manager'); return { item: await T_((c) => S.adjustStock(c, x.who, id(x), x.body.qty, x.body.reason)) }; });
    get('/items/:id/prices', async (x) => ({ prices: await T_((c) => P.priceHistory(c, x.who, id(x))) }));
    get('/items/:id/usage', async (x) => ({ usage: await T_((c) => C.usageOf(c, x.who, id(x))) }));
    post('/items/:id/usage-rule', async (x) => { await T_((c) => C.usageRule(c, x.who, id(x), x.body)); });
    /* What the labels hold is given only to those who print them: a store person gets a code by scanning it, never by asking. */
    get('/labels', async ({ who, query }) => {
      must(who, 'store_manager');
      const ids = String(query.ids || '').split(',').map(Number).filter((n) => n > 0);
      return { labels: await T_((c) => S.labels(c, query.kind === 'shelves' ? 'shelves' : 'items', ids)) };
    });

    /* ----------------------------------------------------- indents -- */
    get('/indents', async ({ who, query }) => ({
      indents: await T_((c) => I.listIndents(c, who, { mine: query.mine === '1', status: query.status, breakdown: Number(query.breakdown) || 0, maintenance: Number(query.maintenance) || 0 }))
    }));
    post('/indents', async ({ who, body }) => ({ indent: await T_((c) => I.createIndent(c, who, body)) }));
    get('/indents/:id', async (x) => ({ indent: await T_((c) => I.getIndent(c, x.who, id(x))) }));
    post('/indents/:id/scan', async (x) => ({ line: await T_((c) => I.scanForIssue(c, x.who, id(x), x.body.barcode)) }));
    post('/indents/:id/issue', async (x) => T_((c) => I.issue(c, x.who, id(x), x.body)));
    post('/indents/:id/finish', async (x) => { await T_((c) => I.finishIndent(c, x.who, id(x), x.body.remark)); });
    post('/indents/:id/return', async (x) => T_((c) => I.returnItems(c, x.who, id(x), x.body)));
    post('/indents/:id/cancel', async (x) => { await T_((c) => I.cancelIndent(c, x.who, id(x), x.body.reason)); });
    post('/indent-lines/:id', async (x) => { await T_((c) => I.editLine(c, x.who, id(x), x.body)); });
    post('/issues/:id/confirm', async (x) => { await T_((c) => I.confirmIssue(c, x.who, id(x), x.body)); });
    get('/confirmations', async ({ who }) => ({
      issues: await all(pool,
        `SELECT x.id, x.indent_id, i.code, x.qty::float8 AS qty, x.issued_at, it.name, it.unit, p.name AS issued_by
           FROM st_issues x JOIN st_indents i ON i.id = x.indent_id JOIN st_items it ON it.id = x.item_id JOIN st_people p ON p.id = x.issued_by
          WHERE i.raised_by = $1 AND x.confirmed_at IS NULL ORDER BY x.id`, [who.id])
    }));

    /* ------------------------------------- breakdowns, maintenance -- */
    get('/breakdowns', async ({ who, query }) => ({ breakdowns: await T_((c) => M.listBreakdowns(c, who, { open: query.open === '1' })) }));
    post('/breakdowns', async ({ who, body }) => ({ breakdown: await T_((c) => M.reportBreakdown(c, who, body)) }));
    get('/breakdowns/:id', async (x) => ({ breakdown: await T_((c) => M.getBreakdown(c, x.who, id(x))) }));
    post('/breakdowns/:id/attend', async (x) => { await T_((c) => M.attendBreakdown(c, x.who, id(x))); });
    post('/breakdowns/:id/resolve', async (x) => { await T_((c) => M.resolveBreakdown(c, x.who, id(x), x.body.note)); });
    post('/breakdowns/:id/cancel', async (x) => { await T_((c) => M.cancelBreakdown(c, x.who, id(x), x.body.reason)); });
    get('/maintenance', async ({ who, query }) => ({ maintenance: await T_((c) => M.listMaintenance(c, who, { open: query.open === '1' })) }));
    post('/maintenance', async ({ who, body }) => ({ maintenance: await T_((c) => M.logMaintenance(c, who, body)) }));
    get('/maintenance/:id', async (x) => ({ maintenance: await T_((c) => M.getMaintenance(c, x.who, id(x))) }));
    post('/maintenance/:id/close', async (x) => { await T_((c) => M.closeMaintenance(c, x.who, id(x), x.body)); });

    /* ----------------------------------------------- purchase list -- */
    get('/cart', async ({ who }) => ({ cart: await T_((c) => P.cart(c, who)) }));
    post('/cart', async ({ who, body }) => { await T_((c) => P.cartPut(c, who, body)); });
    post('/cart/remove', async ({ who, body }) => { await T_((c) => P.cartRemove(c, who, Number(body.item_id) || 0)); });
    post('/cart/scan', async ({ who, body }) => T_((c) => P.cartScan(c, who, body.barcode)));
    get('/cart/recommended', async ({ who }) => ({ items: await T_((c) => P.recommended(c, who)) }));
    post('/cart/send', async ({ who, body }) => ({ list: await T_((c) => P.sendCart(c, who, body.note)) }));
    get('/lists', async ({ who }) => ({ lists: await T_((c) => P.purchaseLists(c, who)) }));
    get('/lists/pending', async ({ who }) => ({ lines: await T_((c) => P.pendingLines(c, who)) }));
    get('/lists/:id', async (x) => ({ list: await T_((c) => P.purchaseList(c, x.who, id(x))) }));
    post('/list-lines/:id/drop', async (x) => { await T_((c) => P.dropListLine(c, x.who, id(x), x.body.reason)); });

    /* ----------------------------------------------------- vendors -- */
    get('/vendors', async ({ who, query }) => ({ vendors: await T_((c) => P.vendors(c, who, { all: query.all === '1' })) }));
    get('/vendor-categories', async ({ who }) => { must(who, 'purchase', 'store_manager', 'approver'); return { categories: await T_((c) => P.vendorCategories(c)) }; });
    post('/vendor-categories', async ({ who, body }) => ({ category: await T_((c) => P.addVendorCategory(c, who, body.name)) }));
    get('/vendors/:id', async (x) => ({ vendor: await T_((c) => P.vendor(c, x.who, id(x))) }));
    post('/vendors', async ({ who, body }) => ({ vendor: await T_((c) => P.saveVendor(c, who, body)) }));

    /* ------------------------------------------------------ orders -- */
    get('/orders', async ({ who, query }) => ({ orders: await T_((c) => P.orders(c, who, { status: query.status })) }));
    post('/orders', async ({ who, body }) => ({ order: await T_((c) => P.createOrder(c, who, body)) }));
    get('/orders/:id', async (x) => ({ order: await T_((c) => P.order(c, x.who, id(x))) }));
    post('/orders/:id/place', async (x) => { await T_((c) => P.placeOrder(c, x.who, id(x), x.body)); });
    post('/orders/:id/quotation', async (x) => ({ quotation: await T_((c) => P.saveQuotation(c, x.who, id(x), x.body)) }));
    post('/orders/:id/submit', async (x) => { await T_((c) => P.submitOrder(c, x.who, id(x))); });
    post('/orders/:id/decide', async (x) => T_((c) => P.decideOrder(c, x.who, id(x), x.body)));
    post('/orders/:id/dispatch', async (x) => { await T_((c) => P.dispatchOrder(c, x.who, id(x), x.body)); });
    post('/orders/:id/cancel', async (x) => { await T_((c) => P.cancelOrder(c, x.who, id(x), x.body.reason)); });
    post('/order-lines/:id/close', async (x) => { await T_((c) => P.closeBalance(c, x.who, id(x), x.body.reason)); });

    /* ------------------------------------------- gate and receiving -- */
    get('/gate', async ({ who }) => ({ entries: await T_((c) => G.gateMine(c, who)) }));
    post('/gate', async ({ who, body }) => ({ entry: await T_((c) => G.gateIn(c, who, body)) }));
    post('/gate/:id/invoice', async (x) => { await T_((c) => G.gateInvoice(c, x.who, id(x), x.body.invoice_no)); });
    get('/receivable', async ({ who }) => ({ orders: await T_((c) => G.receivable(c, who)), gate: await T_((c) => G.gateOpen(c, who)) }));
    post('/receive', async ({ who, body }) => ({ receipt: await T_((c) => G.receive(c, who, body)) }));
    get('/invoices', async ({ who }) => ({ receipts: await T_((c) => G.invoicesDue(c, who)) }));
    post('/receipts/:id/invoice', async (x) => { await T_((c) => G.attachInvoice(c, x.who, id(x), x.body.file)); });

    /* ------------------------------------------------------- scrap -- */
    get('/scrap', async ({ who }) => ({ scrap: await T_((c) => A.scrapItems(c, who)) }));
    post('/scrap', async ({ who, body }) => ({ scrap: await T_((c) => A.saveScrapItem(c, who, body)) }));
    post('/scrap/:id/opening', async (x) => { await T_((c) => A.scrapOpening(c, x.who, id(x), x.body.qty)); });
    post('/scrap/sale', async ({ who, body }) => {
      /* A refused sale still leaves its mark (a flag), so the refusal is said after the save. */
      const r = await T_((c) => A.scrapSale(c, who, body));
      if (r.blocked) throw new StockError(409, r.blocked);
      return { sale: r };
    });
    get('/scrap/sales', async ({ who }) => ({ sales: await T_((c) => A.scrapSales(c, who)) }));
    post('/scrap/check', async ({ who, body }) => ({ check: await T_((c) => A.scrapCheck(c, who, body)) }));

    /* ----------------------------------------- audit, spot checks -- */
    get('/audits', async ({ who }) => ({ audits: await T_((c) => A.audits(c, who)) }));
    get('/audits/:id', async (x) => ({ audit: await T_((c) => A.audit(c, x.who, id(x))) }));
    post('/audits/:id/count', async (x) => ({ line: await T_((c) => A.auditCount(c, x.who, id(x), x.body)) }));
    post('/audits/:id/final', async (x) => T_((c) => A.auditFinalise(c, x.who, id(x))));
    get('/spot', async ({ who }) => ({ checks: await T_((c) => A.spotChecks(c, who)) }));
    post('/spot/now', async ({ who }) => ({ check: await T_((c) => A.spotNow(c, who)) }));
    get('/spot/:id', async (x) => ({ check: await T_((c) => A.spotCheck(c, x.who, id(x))) }));
    post('/spot/:id/submit', async (x) => T_((c) => A.spotSubmit(c, x.who, id(x), x.body.counts)));

    /* ------------------------------------------------ the top level -- */
    get('/control/dashboard', async ({ who }) => ({ ...(await T_((c) => C.dashboard(c, who))), labels: C.FLAG_LABEL }));
    get('/control/flags', async ({ who, query }) => ({ flags: await T_((c) => C.flags(c, who, { open: query.open === '1', kind: query.kind })), labels: C.FLAG_LABEL }));
    get('/control/flags/:id', async (x) => ({ flag: await T_((c) => C.flagDetail(c, x.who, id(x))), labels: C.FLAG_LABEL }));
    post('/control/flags/:id/close', async (x) => { await T_((c) => C.closeFlag(c, x.who, id(x), x.body.note)); });
    get('/control/log', async ({ who, query }) => ({ log: await T_((c) => C.logLines(c, who, { ref: query.ref, before: Number(query.before) || 0 })) }));
    get('/control/gate', async ({ who }) => ({ entries: await T_((c) => G.gateRegister(c, who)) }));
    get('/control/settings', async ({ who }) => ({ ...(await T_((c) => C.getSettings(c, who))), health: await T_((c) => C.health(c, who)), bot: T.botPublic() }));
    post('/control/settings', async ({ who, body }) => { await T_((c) => C.saveSettings(c, who, body)); });
    post('/control/bot', async ({ who, body }) => {
      must(who, 'control');
      if (body.remove) await T.clearBot(); else await T.setBot(String(body.token || ''));
      await tx((c) => c.query(`INSERT INTO st_log(person_id, actor, action, entity, entity_id, ref) VALUES ($1,$2,$3,'bot','store','store bot')`, [who.id, who.name, body.remove ? 'bot.remove' : 'bot.set']));
      return { bot: T.botPublic() };
    });
    /* Who holds which store role. */
    get('/control/people', async ({ who }) => {
      must(who, 'control');
      const roles = await allRoles();
      return {
        people: prodUsers().filter((u) => u.active).map((u) => ({
          username: u.username, name: u.display, role: u.role, telegram: !!u.chatId, top: isSuper(u.username), roles: roles[u.username.toLowerCase()] || []
        })).sort((a, b) => a.name.localeCompare(b.name)),
        roles: ROLES.map((r) => ({ id: r, label: ROLE_LABEL[r] })), clash: CLASH
      };
    });
    post('/control/people/:username/roles', async ({ who, params, body }) => {
      must(who, 'control');
      return { changed: await setRoles(who.username, String(params.username || ''), body.roles) };
    });
    get('/control/approvers', async ({ who }) => {
      must(who, 'control');
      return { approvers: await all(pool, 'SELECT id, name, username FROM st_people WHERE id = ANY($1::int[]) ORDER BY name', [await peopleWith(pool, 'approver')]) };
    });
  }, { prefix: '/api/store' });
}
