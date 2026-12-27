/**
 * What the top level sees: flags and their history, the one-screen overview,
 * consumption alerts, the log, and the module's settings.
 */
import { type Db, type Who, need, one, all, text, log, must, may, flag, settings, putSetting, DEFAULTS } from './core.js';

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/* ------------------------------------------------- consumption alerts -- */

/**
 * Each item's use by each plant section over the last 7 days, against its
 * normal week (the average of the weeks before). Well above normal is raised,
 * once per item, section and day.
 */
export async function usageClock(c: Db): Promise<number> {
  const s = await settings(c);
  const rows = await all<any>(c,
    `WITH m AS (
       SELECT item_id, section_id, -qty AS used, at FROM st_movements WHERE kind IN ('issue','return') AND section_id IS NOT NULL AND at > now() - make_interval(days => $1)),
     cur AS (SELECT item_id, section_id, sum(used) AS used FROM m WHERE at > now() - interval '7 days' GROUP BY item_id, section_id),
     old AS (SELECT item_id, section_id, sum(used) AS used, min(at) AS first_at FROM m WHERE at <= now() - interval '7 days' GROUP BY item_id, section_id)
     SELECT cur.item_id, cur.section_id, cur.used::float8 AS used, COALESCE(old.used, 0)::float8 AS before, old.first_at,
            i.item_no, i.name, i.unit, sc.name AS section, r.factor::float8 AS factor, r.min_above::float8 AS min_above
       FROM cur JOIN old ON old.item_id = cur.item_id AND old.section_id = cur.section_id
       JOIN st_items i ON i.id = cur.item_id JOIN st_sections sc ON sc.id = cur.section_id LEFT JOIN st_usage_rules r ON r.item_id = cur.item_id
      WHERE cur.used > 0`, [7 * (s.usageWeeks + 1)]);
  let raised = 0;
  const day = new Date().toISOString().slice(0, 10);
  for (const r of rows) {
    /* "Normal" needs at least two full weeks of history behind it. */
    const weeks = Math.min(s.usageWeeks, Math.floor((Date.now() - 7 * 864e5 - new Date(r.first_at).getTime()) / (7 * 864e5)) + 1);
    if (weeks < 2) continue;
    const normal = r.before / weeks, factor = r.factor || s.usageFactor, above = r.factor ? r.min_above : s.usageMin;
    if (!(r.used > normal * factor && r.used - normal >= above)) continue;
    if (await flag(c, 'usage', r.section + ' used ' + r3(r.used) + ' ' + r.unit + ' of ' + r.name + ' this week; normally ' + r3(normal),
      { item: r.item_no, name: r.name, section: r.section, this_week: r3(r.used), normal_week: r3(normal), weeks, factor }, 'item', r.item_id, r.item_no,
      'usage:' + r.item_id + ':' + r.section_id + ':' + day)) raised++;
  }
  return raised;
}

export async function usageRule(c: Db, who: Who, itemId: number, b: { factor?: unknown; min_above?: unknown; clear?: unknown }): Promise<void> {
  must(who, 'control');
  const it = await one<any>(c, 'SELECT item_no FROM st_items WHERE id = $1', [itemId]);
  need(it, 'That item does not exist.', 404);
  const old = await one<any>(c, 'SELECT factor::float8 AS factor, min_above::float8 AS min_above FROM st_usage_rules WHERE item_id = $1', [itemId]);
  if (b.clear) {
    await c.query('DELETE FROM st_usage_rules WHERE item_id = $1', [itemId]);
    await log(c, who, 'usage_rule.clear', 'item', itemId, it.item_no, old || undefined);
    return;
  }
  const factor = Number(b.factor), above = Number(b.min_above) || 0;
  need(isFinite(factor) && factor > 1 && factor <= 100, 'The alert level is a number above 1, such as 2 for twice the normal use.');
  need(above >= 0, 'The smallest rise to alert on cannot be below zero.');
  await c.query(`INSERT INTO st_usage_rules(item_id, factor, min_above, updated_by) VALUES ($1,$2,$3,$4)
    ON CONFLICT (item_id) DO UPDATE SET factor = EXCLUDED.factor, min_above = EXCLUDED.min_above, updated_by = EXCLUDED.updated_by, updated_at = now()`, [itemId, factor, above, who.id]);
  await log(c, who, 'usage_rule.set', 'item', itemId, it.item_no, old || undefined, { factor, min_above: above });
}

/** Use by section for one item, week by week. */
export async function usageOf(c: Db, who: Who, itemId: number): Promise<any[]> {
  must(who, 'control', 'store_manager');
  return all(c,
    `SELECT u.week, sc.name AS section, u.used::float8 AS used FROM st_usage_weekly u JOIN st_sections sc ON sc.id = u.section_id
      WHERE u.item_id = $1 AND u.week > now() - interval '13 weeks' ORDER BY u.week DESC, sc.name`, [itemId]);
}

/* -------------------------------------------------------------- flags -- */

export const FLAG_LABEL: Record<string, string> = {
  gate_mismatch: 'Gate and store do not agree', gate_no_receipt: 'Gate entry never received', receipt_no_gate: 'Received with no gate entry',
  price_up: 'Bought above the last rate', usage: 'Unusual consumption', invoice_missing: 'Invoice missing', unconfirmed: 'Issue not confirmed',
  dispute: 'Received less than issued', scrap: 'Scrap', spot_check: 'Spot check difference', stock_check: 'Stock does not add up',
  override: 'Two steps by one person', log_chain: 'Log has been altered'
};

export async function flags(c: Db, who: Who, f: { open?: boolean; kind?: string }): Promise<any[]> {
  must(who, 'control');
  const where: string[] = [], params: unknown[] = [];
  if (f.open) where.push('f.closed_at IS NULL');
  if (f.kind) { params.push(f.kind); where.push('f.kind = $' + params.length); }
  return all(c, `SELECT f.id, f.kind, f.title, f.ref, f.entity, f.entity_id, f.created_at, f.closed_at, f.close_note, p.name AS closed_by
    FROM st_flags f LEFT JOIN st_people p ON p.id = f.closed_by ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY (f.closed_at IS NULL) DESC, f.id DESC LIMIT 400`, params);
}

/** A flag with everything that led up to it: every log line about the same record. */
export async function flagDetail(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'control');
  const f = await one<any>(c, `SELECT f.*, p.name AS closed_by_name FROM st_flags f LEFT JOIN st_people p ON p.id = f.closed_by WHERE f.id = $1`, [id]);
  need(f, 'That flag does not exist.', 404);
  const refs = new Set<string>([f.ref].filter(Boolean));
  if (f.detail && typeof f.detail.order === 'string') refs.add(f.detail.order);
  f.history = await history(c, [...refs], f.entity, f.entity_id);
  return f;
}

async function history(c: Db, refs: string[], entity = '', entityId = ''): Promise<any[]> {
  return all(c,
    `SELECT id, at, actor, action, entity, ref, old_val, new_val, note FROM st_log
      WHERE ref = ANY($1::text[]) OR ($2 <> '' AND entity = $2 AND entity_id = $3) ORDER BY id LIMIT 500`, [refs, entity, String(entityId)]);
}

export async function closeFlag(c: Db, who: Who, id: number, note: unknown): Promise<void> {
  must(who, 'control');
  const f = await one<any>(c, 'SELECT * FROM st_flags WHERE id = $1 FOR UPDATE', [id]);
  need(f, 'That flag does not exist.', 404);
  need(!f.closed_at, 'This flag is already closed.', 409);
  const why = text(note, 500);
  need(why, 'Say what was found, so the flag can be closed.');
  await c.query('UPDATE st_flags SET closed_at = now(), closed_by = $2, close_note = $3 WHERE id = $1', [id, who.id, why]);
  await log(c, who, 'flag.close', 'flag', id, f.ref, undefined, { kind: f.kind, title: f.title }, why);
}

/** The log, newest first, or everything about one number (GS-000012, PO-000003...). */
export async function logLines(c: Db, who: Who, f: { ref?: string; before?: number }): Promise<any[]> {
  must(who, 'control');
  const ref = text(f.ref, 60);
  if (ref) return history(c, [ref.toUpperCase(), ref]);
  return all(c, `SELECT id, at, actor, action, entity, ref, old_val, new_val, note FROM st_log WHERE ($1::bigint IS NULL OR id < $1) ORDER BY id DESC LIMIT 200`, [f.before || null]);
}

/* ----------------------------------------------------------- overview -- */

export async function dashboard(c: Db, who: Who): Promise<any> {
  must(who, 'control');
  const [flagCounts, openFlags, adjustments, approvals, breakdowns, low, auditList, unconfirmed, invoices, gates] = await Promise.all([
    all(c, `SELECT kind, count(*)::int AS n FROM st_flags WHERE closed_at IS NULL GROUP BY kind ORDER BY n DESC`),
    all(c, `SELECT id, kind, title, ref, created_at FROM st_flags WHERE closed_at IS NULL ORDER BY id DESC LIMIT 40`),
    all(c, `SELECT m.id, m.qty::float8 AS qty, m.balance::float8 AS balance, m.reason, m.at, m.ref, p.name AS by, i.id AS item_id, i.item_no, i.name, i.unit
              FROM st_movements m JOIN st_people p ON p.id = m.person_id JOIN st_items i ON i.id = m.item_id
             WHERE m.kind = 'manual' AND m.at > now() - interval '30 days' ORDER BY m.id DESC LIMIT 40`),
    all(c, `SELECT o.id, o.code, o.created_at, p.name AS by, (SELECT count(*)::int FROM st_quotations q WHERE q.order_id = o.id AND q.status = 'open') AS quotations
              FROM st_orders o JOIN st_people p ON p.id = o.created_by WHERE o.status = 'awaiting' ORDER BY o.id`),
    all(c, `SELECT b.id, b.code, b.status, b.reported_at, s.name AS section, p.name AS reported_by, ap.name AS attended_by
              FROM st_breakdowns b JOIN st_sections s ON s.id = b.section_id JOIN st_people p ON p.id = b.reported_by LEFT JOIN st_people ap ON ap.id = b.attended_by
             WHERE b.status IN ('open','attending') ORDER BY b.id`),
    all(c, `SELECT i.id, i.item_no, i.name, i.unit, i.min_qty::float8 AS min_qty, s.on_hand::float8 AS on_hand, (s.on_hand - s.reserved)::float8 AS available
              FROM st_items i JOIN st_stock s ON s.item_id = i.id WHERE i.active AND i.min_qty > 0 AND (s.on_hand - s.reserved) < i.min_qty ORDER BY (s.on_hand - s.reserved) / i.min_qty, i.name LIMIT 60`),
    all(c, `SELECT a.id, a.code, a.status, a.finalised_at, p.name AS finalised_by, (a.report->'totals'->>'differences')::int AS differences
              FROM st_audits a LEFT JOIN st_people p ON p.id = a.finalised_by ORDER BY a.id DESC LIMIT 12`),
    all(c, `SELECT x.id, x.indent_id, i.code, x.qty::float8 AS qty, x.issued_at, it.name, it.unit, rp.name AS raiser, ip.name AS issuer
              FROM st_issues x JOIN st_indents i ON i.id = x.indent_id JOIN st_items it ON it.id = x.item_id JOIN st_people rp ON rp.id = i.raised_by JOIN st_people ip ON ip.id = x.issued_by
             WHERE x.confirmed_at IS NULL ORDER BY x.id LIMIT 60`),
    all(c, `SELECT r.id, r.code, r.invoice_expected, o.code AS order_code, p.name AS received_by FROM st_receipts r JOIN st_orders o ON o.id = r.order_id JOIN st_people p ON p.id = r.received_by
             WHERE r.invoice_file_id IS NULL ORDER BY r.invoice_expected LIMIT 40`),
    all(c, `SELECT g.id, g.code, g.at, p.name AS guard FROM st_gate_entries g JOIN st_people p ON p.id = g.guard_id WHERE g.kind = 'store' AND g.receipt_id IS NULL ORDER BY g.id LIMIT 40`)
  ]);
  return { flagCounts, openFlags, adjustments, approvals, breakdowns, low, audits: auditList, unconfirmed, invoices, gates };
}

/* -------------------------------------------------- settings, health -- */

export async function getSettings(c: Db, who: Who): Promise<any> {
  must(who, 'control');
  return { values: await settings(c), defaults: DEFAULTS };
}
export async function saveSettings(c: Db, who: Who, b: Record<string, unknown>): Promise<void> {
  must(who, 'control');
  const limit: Record<string, [number, number]> = {
    confirmHours: [1, 720], returnDays: [0, 60], gateHours: [1, 720], usageFactor: [1.1, 100], usageWeeks: [2, 26], usageMin: [0, 1e6], spotItems: [1, 50], auditDay: [1, 28]
  };
  for (const k of Object.keys(limit)) {
    if (b[k] === undefined) continue;
    const n = Number(b[k]);
    need(isFinite(n) && n >= limit[k][0] && n <= limit[k][1], 'A setting is out of range.');
    await putSetting(c, who, k, k === 'usageFactor' || k === 'usageMin' ? n : Math.round(n));
  }
}

/** Nightly: is every balance the sum of its movements, and is the log's chain whole? */
export async function integrityClock(c: Db): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const drift = await all<any>(c, `SELECT d.item_id, d.on_hand::float8 AS on_hand, d.movements::float8 AS movements, i.item_no, i.name FROM st_stock_drift d JOIN st_items i ON i.id = d.item_id LIMIT 50`);
  if (drift.length) await flag(c, 'stock_check', drift.length + ' item' + (drift.length > 1 ? 's have' : ' has') + ' stock that is not the sum of its movements', { items: drift }, '', '', '', 'drift:' + day);
  const broken = await one<{ at: string | null }>(c, 'SELECT st_log_broken_at() AS at');
  if (broken && broken.at) await flag(c, 'log_chain', 'The log does not fit together from entry ' + broken.at + ' on', { first_bad_entry: broken.at }, 'log', broken.at, '', 'chain:' + broken.at);
}
export async function health(c: Db, who: Who): Promise<any> {
  must(who, 'control');
  const drift = await one<{ n: number }>(c, 'SELECT count(*)::int AS n FROM st_stock_drift');
  const broken = await one<{ at: string | null }>(c, 'SELECT st_log_broken_at() AS at');
  const entries = await one<{ n: number }>(c, 'SELECT count(*)::int AS n FROM st_log');
  return { stock_adds_up: drift!.n === 0, drifting_items: drift!.n, log_whole: !broken!.at, log_broken_at: broken!.at, log_entries: entries!.n };
}



/**
 * A copy of every store table, for the admin panel's full backup file.
 *
 * It is a copy to keep, not something the panel can put back: restoring a
 * backup file there never touches the store's records, or the log could be
 * rewritten by restoring an older one. Store data comes back only with the
 * whole database (deploy/BACKUP.md). Sign-ins and queues are left out.
 */
export async function archive(c: Db): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  const tables = await all<{ t: string }>(c,
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name LIKE 'st\\_%' ORDER BY table_name`);
  for (const { t } of tables) {
    if (t === 'st_sessions' || t === 'st_requests' || t === 'st_outbox' || t === 'st_tg_pending') continue;
    out[t] = await all(c, 'SELECT * FROM ' + t.replace(/[^a-z0-9_]/g, ''));
  }
  return out;
}

/* ------------------------------------------------- the first screen -- */

export interface Kpi { label: string; value: number; sub: string; href: string; bad?: boolean }

/**
 * How much is waiting on this person behind each entry of the menu, by the
 * entry's address (#/queue is "queue"). Only work that is theirs to do is
 * counted, and only for the roles they hold, so a number in the menu always
 * means "something here needs you". Nothing a role may not see is counted.
 */
export async function badges(c: Db, who: Who): Promise<Record<string, number>> {
  const n = async (sql: string, params: unknown[] = []) => Number((await one<{ n: number }>(c, sql, params))!.n) || 0;
  const out: Record<string, number> = {};
  const set = (key: string, v: number) => { if (v > 0) out[key] = (out[key] || 0) + v; };
  set('notifications', await n('SELECT count(*)::int AS n FROM st_notifications WHERE person_id = $1 AND read_at IS NULL', [who.id]));
  /* issued to me and not yet confirmed */
  set('mine', await n(`SELECT count(*)::int AS n FROM st_issues x JOIN st_indents i ON i.id = x.indent_id WHERE i.raised_by = $1 AND x.confirmed_at IS NULL`, [who.id]));
  if (may(who, 'maintenance')) {
    set('breakdowns', await n(`SELECT count(*)::int AS n FROM st_breakdowns WHERE status IN ('open','attending')`));
    /* maintenance whose time has come and is not marked done */
    set('maintenance', await n(`SELECT count(*)::int AS n FROM st_maintenance WHERE status = 'planned' AND planned_for <= now()`));
  }
  if (may(who, 'store')) {
    set('queue', await n(`SELECT count(*)::int AS n FROM st_indents WHERE status = 'open'`));
    set('cart', await n('SELECT count(*)::int AS n FROM st_cart_lines WHERE person_id = $1', [who.id]));
    /* deliveries standing at the gate, not yet taken into stock */
    set('receive', await n(`SELECT count(*)::int AS n FROM st_gate_entries WHERE kind = 'store' AND receipt_id IS NULL`));
    set('invoices', await n('SELECT count(*)::int AS n FROM st_receipts WHERE invoice_file_id IS NULL'));
  }
  if (may(who, 'guard')) {
    /* my recent entries that still have no invoice number written on them */
    set('gate', await n(`SELECT count(*)::int AS n FROM st_gate_entries g JOIN st_gate_figures f ON f.gate_id = g.id
                          WHERE g.guard_id = $1 AND f.invoice_no = '' AND g.at >= now() - interval '7 days'`, [who.id]));
  }
  if (may(who, 'purchase')) {
    set('buy', await n(`SELECT count(*)::int AS n FROM st_purchase_list_lines WHERE status = 'pending'`));
    /* orders to finish and send, to put right after being sent back, or approved and not yet dispatched */
    set('orders', await n(`SELECT count(*)::int AS n FROM st_orders WHERE status IN ('draft','sent_back','approved')`));
  }
  if (may(who, 'approver')) set('orders', await n(`SELECT count(*)::int AS n FROM st_orders WHERE status = 'awaiting' AND needs_approval`));
  if (may(who, 'store_manager')) {
    set('audit', await n(`SELECT count(*)::int AS n FROM st_audits WHERE status = 'open'`));
    set('spot', await n(`SELECT count(*)::int AS n FROM st_spot_checks WHERE status = 'open'`));
  }
  if (who.control) set('flags', await n('SELECT count(*)::int AS n FROM st_flags WHERE closed_at IS NULL'));
  return out;
}

/** The four figures a person sees first: what is waiting for someone in their role. */
export async function home(c: Db, who: Who): Promise<{ kpis: Kpi[] }> {
  const n = async (sql: string, params: unknown[] = []) => Number((await one<{ n: number }>(c, sql, params))!.n) || 0;
  const out: Kpi[] = [];
  const add = (k: Kpi) => { if (!out.some((x) => x.label === k.label)) out.push(k); };
  const low = () => n(`SELECT count(*)::int AS n FROM st_items i JOIN st_stock s ON s.item_id = i.id WHERE i.active AND i.min_qty > 0 AND (s.on_hand - s.reserved) < i.min_qty`);
  const awaiting = () => n(`SELECT count(*)::int AS n FROM st_orders WHERE status = 'awaiting'`);
  const breakdowns = () => n(`SELECT count(*)::int AS n FROM st_breakdowns WHERE status IN ('open','attending')`);
  const onWay = () => n(`SELECT count(*)::int AS n FROM st_orders WHERE status = 'dispatched'`);

  if (who.control) {
    const f = await n('SELECT count(*)::int AS n FROM st_flags WHERE closed_at IS NULL');
    add({ label: 'Open flags', value: f, sub: f ? 'Need looking into' : 'Nothing is flagged', href: '#/flags', bad: f > 0 });
    add({ label: 'Waiting for approval', value: await awaiting(), sub: 'Orders with quotations', href: '#/orders' });
    const b = await breakdowns();
    add({ label: 'Active breakdowns', value: b, sub: 'Open or being attended', href: '#/breakdowns', bad: b > 0 });
    add({ label: 'Low stock', value: await low(), sub: 'Items below their minimum', href: '#/items' });
  }
  if (may(who, 'store')) {
    const q = await n(`SELECT count(*)::int AS n FROM st_indents WHERE status = 'open'`);
    const red = await n(`SELECT count(*)::int AS n FROM st_indents WHERE status = 'open' AND slip = 'red'`);
    add({ label: 'Indents to issue', value: q, sub: red ? red + ' red slip' + (red > 1 ? 's' : '') + ' first' : 'No red slips', href: '#/queue', bad: red > 0 });
    add({ label: 'On the way', value: await onWay(), sub: 'Orders to receive', href: '#/receive' });
    const inv = await n('SELECT count(*)::int AS n FROM st_receipts WHERE invoice_file_id IS NULL');
    add({ label: 'Invoices due', value: inv, sub: 'Receipts with no invoice yet', href: '#/invoices' });
    add({ label: 'Low stock', value: await low(), sub: 'Items below their minimum', href: '#/items' });
  }
  if (may(who, 'purchase')) {
    add({ label: 'Items to order', value: await n(`SELECT count(*)::int AS n FROM st_purchase_list_lines WHERE status = 'pending'`), sub: 'On lists from the store', href: '#/buy' });
    add({ label: 'Waiting for approval', value: await awaiting(), sub: 'Orders with quotations', href: '#/orders' });
    add({ label: 'To dispatch', value: await n(`SELECT count(*)::int AS n FROM st_orders WHERE status = 'approved'`), sub: 'Approved orders', href: '#/orders' });
    add({ label: 'On the way', value: await onWay(), sub: 'Dispatched, not yet received', href: '#/orders' });
  }
  if (may(who, 'approver')) add({ label: 'Waiting for approval', value: await awaiting(), sub: 'Quotations to decide', href: '#/orders' });
  if (may(who, 'guard')) {
    add({ label: 'Gate entries today', value: await n(`SELECT count(*)::int AS n FROM st_gate_entries WHERE guard_id = $1 AND at >= date_trunc('day', now())`, [who.id]), sub: 'Made by you', href: '#/gate' });
    add({ label: 'Waiting for the store', value: await n(`SELECT count(*)::int AS n FROM st_gate_entries WHERE guard_id = $1 AND kind = 'store' AND receipt_id IS NULL`, [who.id]), sub: 'Your entries not received yet', href: '#/gate' });
    add({ label: 'Scrap sales today', value: await n(`SELECT count(*)::int AS n FROM st_scrap_sales WHERE guard_id = $1 AND at >= date_trunc('day', now())`, [who.id]), sub: 'Recorded by you', href: '#/scrap-sale' });
  }
  if (may(who, 'maintenance')) {
    const b = await breakdowns();
    add({ label: 'Active breakdowns', value: b, sub: 'Open or being attended', href: '#/breakdowns', bad: b > 0 });
    add({ label: 'Maintenance planned', value: await n(`SELECT count(*)::int AS n FROM st_maintenance WHERE status = 'planned'`), sub: 'Logged, not done yet', href: '#/maintenance' });
  }
  if (may(who, 'store_manager')) {
    add({ label: 'Low stock', value: await low(), sub: 'Items below their minimum', href: '#/items' });
    add({ label: 'Audit open', value: await n(`SELECT count(*)::int AS n FROM st_audits WHERE status = 'open'`), sub: 'Count and close it', href: '#/audit' });
    add({ label: 'Spot check open', value: await n(`SELECT count(*)::int AS n FROM st_spot_checks WHERE status = 'open'`), sub: 'A few items to count', href: '#/spot' });
  }
  if (may(who, 'indent') || may(who, 'maintenance')) {
    add({ label: 'My open indents', value: await n(`SELECT count(*)::int AS n FROM st_indents WHERE raised_by = $1 AND status = 'open'`, [who.id]), sub: 'Waiting at the store', href: '#/mine' });
    const tc = await n(`SELECT count(*)::int AS n FROM st_issues x JOIN st_indents i ON i.id = x.indent_id WHERE i.raised_by = $1 AND x.confirmed_at IS NULL`, [who.id]);
    add({ label: 'To confirm', value: tc, sub: 'Issued to you, not confirmed', href: '#/mine', bad: tc > 0 });
  }
  return { kpis: out.slice(0, 4) };
}
