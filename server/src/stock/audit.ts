/**
 * Counting: the monthly audit (15th to 15th), the weekly surprise count of a
 * few items, and scrap (what should be in the yard, and what the guard sells).
 */
import { type Db, type Who, need, one, all, qty, text, log, notify, peopleWith, controlIds, must, may, nextCode, separate, flag, settings, getSetting, putSetting } from './core.js';
import { itemById, itemQty, move } from './stock.js';

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const pad = (n: number) => String(n).padStart(2, '0');

/* -------------------------------------------------------------- scrap -- */

export async function scrapItems(c: Db, who: Who): Promise<any[]> {
  must(who, 'store_manager', 'guard', 'store', 'purchase');
  const rows = await all<any>(c,
    `SELECT s.id, s.name, s.unit, s.active, s.opened_at, e.expected::float8 AS expected,
            (SELECT COALESCE(json_agg(json_build_object('id', i.id, 'name', i.name, 'item_no', i.item_no, 'unit', i.unit, 'per', i.scrap_per::float8, 'out', i.scrap_out::float8) ORDER BY i.name), '[]'::json) FROM st_items i WHERE i.scrap_item_id = s.id) AS items
       FROM st_scrap_items s JOIN st_scrap_expected e ON e.scrap_item_id = s.id ORDER BY s.name`);
  /* The guard sells scrap and is not told how much there should be. */
  if (!may(who, 'store_manager')) for (const r of rows) { delete r.expected; delete r.items; }
  return rows.filter((r) => r.active || may(who, 'store_manager'));
}

export async function saveScrapItem(c: Db, who: Who, b: any): Promise<{ id: number }> {
  must(who, 'store_manager');
  const name = text(b.name, 80), unit = text(b.unit, 12) || 'pcs';
  if (b.id) {
    const old = await one<any>(c, 'SELECT * FROM st_scrap_items WHERE id = $1 FOR UPDATE', [Number(b.id)]);
    need(old, 'That scrap item does not exist.', 404);
    const neu = { name: name || old.name, unit: b.unit === undefined ? old.unit : unit, active: b.active === undefined ? old.active : !!b.active };
    await c.query('UPDATE st_scrap_items SET name = $2, unit = $3, active = $4 WHERE id = $1', [old.id, neu.name, neu.unit, neu.active]);
    await log(c, who, 'scrap_item.update', 'scrap_item', old.id, neu.name, { name: old.name, unit: old.unit, active: old.active }, neu);
    return { id: old.id };
  }
  need(name, 'Give the scrap item a name, such as "Empty can".');
  const r = await one<{ id: number }>(c, 'INSERT INTO st_scrap_items(name, unit) VALUES ($1,$2) RETURNING id', [name, unit]);
  await log(c, who, 'scrap_item.create', 'scrap_item', r!.id, name, undefined, { name, unit });
  if (b.opening !== undefined && b.opening !== '' && Number(b.opening) > 0) await scrapOpening(c, who, r!.id, b.opening);
  return { id: r!.id };
}

/** What is in the yard when counting starts. Set once. */
export async function scrapOpening(c: Db, who: Who, id: number, opening: unknown): Promise<void> {
  must(who, 'store_manager');
  const s = await one<any>(c, 'SELECT * FROM st_scrap_items WHERE id = $1 FOR UPDATE', [id]);
  need(s, 'That scrap item does not exist.', 404);
  need(!(await one(c, 'SELECT 1 FROM st_scrap_moves WHERE scrap_item_id = $1 LIMIT 1', [id])), 'The opening quantity is already set. Differences are corrected by a count.', 409);
  const n = qty(opening, 'Opening quantity');
  await c.query(`INSERT INTO st_scrap_moves(scrap_item_id, kind, qty, ref, person_id) VALUES ($1,'opening',$2,$3,$4)`, [id, n, s.name, who.id]);
  await log(c, who, 'scrap.opening', 'scrap_item', id, s.name, { expected: 0 }, { expected: n });
}

/**
 * The guard sells scrap: buyer, quantity, rate; the total is worked out. More
 * than should be in the yard is refused and raised. Returns { blocked } so the
 * refusal itself is kept on record.
 */
export async function scrapSale(c: Db, who: Who, b: any): Promise<{ id?: number; code?: string; total?: number; blocked?: string }> {
  must(who, 'guard');
  const s = await one<any>(c, 'SELECT * FROM st_scrap_items WHERE id = $1 AND active FOR UPDATE', [Number(b.scrap_item_id) || 0]);
  need(s, 'Choose the scrap item.');
  const buyer = text(b.buyer, 120);
  need(buyer, 'Type the buyer\'s name.');
  const n = qty(b.qty), rate = Math.round(Number(b.rate) * 100) / 100;
  need(isFinite(rate) && rate >= 0, 'Type the rate per ' + s.unit + '.');
  const e = await one<{ expected: number }>(c, 'SELECT expected::float8 AS expected FROM st_scrap_expected WHERE scrap_item_id = $1', [s.id]);
  if (n > e!.expected) {
    await flag(c, 'scrap', who.name + ' tried to sell ' + n + ' ' + s.unit + ' of ' + s.name + '; only ' + r3(e!.expected) + ' should be in the yard',
      { scrap: s.name, tried: n, expected: r3(e!.expected), buyer, rate, guard: who.name }, 'scrap_item', s.id, s.name);
    await log(c, who, 'scrap.sale.blocked', 'scrap_item', s.id, s.name, undefined, { tried: n, buyer, rate });
    return { blocked: 'That is more ' + s.name + ' than there should be in the yard. The sale is not saved.' };
  }
  const code = await nextCode(c, 'SS');
  const m = await one<{ id: string }>(c, `INSERT INTO st_scrap_moves(scrap_item_id, kind, qty, ref, person_id) VALUES ($1,'sale',$2,$3,$4) RETURNING id`, [s.id, -n, code, who.id]);
  const sale = await one<{ id: number; total: number }>(c,
    `INSERT INTO st_scrap_sales(code, scrap_item_id, buyer, qty, rate, guard_id, move_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, total::float8 AS total`,
    [code, s.id, buyer, n, rate, who.id, m!.id]);
  await log(c, who, 'scrap.sale', 'scrap_sale', sale!.id, code, undefined, { scrap: s.name, buyer, qty: n, rate, total: sale!.total });
  return { id: sale!.id, code, total: sale!.total };
}

export async function scrapSales(c: Db, who: Who): Promise<any[]> {
  must(who, 'guard', 'store_manager');
  const own = !may(who, 'store_manager');
  return all(c,
    `SELECT x.id, x.code, x.buyer, x.qty::float8 AS qty, x.rate::float8 AS rate, x.total::float8 AS total, x.at, s.name, s.unit, p.name AS guard
       FROM st_scrap_sales x JOIN st_scrap_items s ON s.id = x.scrap_item_id JOIN st_people p ON p.id = x.guard_id
      ${own ? 'WHERE x.guard_id = $1' : ''} ORDER BY x.id DESC LIMIT 200`, own ? [who.id] : []);
}

/** A count of the yard at any time. A difference is raised; it is put right at the audit. */
export async function scrapCheck(c: Db, who: Who, b: any): Promise<{ expected: number; counted: number; diff: number }> {
  must(who, 'store_manager');
  need(!who.roles.has('guard') || who.control, 'The guard sells the scrap, so someone else counts it.', 403);
  const s = await one<any>(c, 'SELECT * FROM st_scrap_items WHERE id = $1', [Number(b.scrap_item_id) || 0]);
  need(s, 'Choose the scrap item.');
  const counted = qty(b.counted, 'Count', true);
  const e = await one<{ expected: number }>(c, 'SELECT expected::float8 AS expected FROM st_scrap_expected WHERE scrap_item_id = $1', [s.id]);
  const diff = r3(counted - e!.expected);
  await log(c, who, 'scrap.check', 'scrap_item', s.id, s.name, { expected: r3(e!.expected) }, { counted, diff });
  if (diff !== 0) {
    await flag(c, 'scrap', s.name + ': ' + counted + ' ' + s.unit + ' counted in the yard, ' + r3(e!.expected) + ' expected',
      { scrap: s.name, expected: r3(e!.expected), counted, diff, counted_by: who.name }, 'scrap_item', s.id, s.name);
  }
  return { expected: r3(e!.expected), counted, diff };
}

/* -------------------------------------------------------------- audit -- */

/** On the audit day of each month the audit for the month before opens by itself. */
export async function auditClock(c: Db, now = new Date()): Promise<string | null> {
  const s = await settings(c);
  if (now.getDate() < s.auditDay) return null;
  const code = 'AU-' + now.getFullYear() + '-' + pad(now.getMonth() + 1);
  const to = new Date(now.getFullYear(), now.getMonth(), s.auditDay), from = new Date(now.getFullYear(), now.getMonth() - 1, s.auditDay);
  /* Nothing moved before this period ended (the store only just started): there is nothing to audit yet. */
  if (!(await one(c, 'SELECT 1 FROM st_movements WHERE at < $1 LIMIT 1', [to]))) return null;
  const r = await c.query('INSERT INTO st_audits(code, period_from, period_to) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING RETURNING id', [code, from, to]);
  if (!r.rowCount) return null;
  await log(c, null, 'audit.open', 'audit', r.rows[0].id, code, undefined, { period_from: from, period_to: to });
  await notify(c, await peopleWith(c, 'store_manager'), 'Monthly audit ' + code + ' is open', 'Count every item and the scrap, then close the audit.', '#/audit/' + r.rows[0].id);
  return code;
}

export async function audits(c: Db, who: Who): Promise<any[]> {
  must(who, 'store_manager');
  return all(c,
    `SELECT a.id, a.code, a.period_from, a.period_to, a.status, a.finalised_at, p.name AS finalised_by,
            (SELECT count(*)::int FROM st_audit_lines l WHERE l.audit_id = a.id) AS counted,
            (SELECT count(*)::int FROM st_audit_lines l WHERE l.audit_id = a.id AND l.diff <> 0) AS differences
       FROM st_audits a LEFT JOIN st_people p ON p.id = a.finalised_by ORDER BY a.id DESC LIMIT 60`);
}

/** Everything the audit covers: every item in use (and any with stock), and every scrap item. */
async function auditScope(c: Db, auditId: number): Promise<any[]> {
  const items = await all<any>(c,
    `SELECT 'item' AS kind, i.id AS ref_id, i.item_no AS no, i.name, i.slang, i.unit, i.decimals, sh.code AS shelf, s.on_hand::float8 AS app_now,
            l.app_qty::float8 AS app_qty, l.counted::float8 AS counted, l.diff::float8 AS diff, l.counted_at
       FROM st_items i JOIN st_stock s ON s.item_id = i.id LEFT JOIN st_shelves sh ON sh.id = i.shelf_id
       LEFT JOIN st_audit_lines l ON l.audit_id = $1 AND l.kind = 'item' AND l.ref_id = i.id
      WHERE i.active OR s.on_hand > 0 ORDER BY sh.code NULLS LAST, i.name`, [auditId]);
  const scrap = await all<any>(c,
    `SELECT 'scrap' AS kind, s.id AS ref_id, '' AS no, s.name, '' AS slang, s.unit, true AS decimals, 'Scrap yard' AS shelf, e.expected::float8 AS app_now,
            l.app_qty::float8 AS app_qty, l.counted::float8 AS counted, l.diff::float8 AS diff, l.counted_at
       FROM st_scrap_items s JOIN st_scrap_expected e ON e.scrap_item_id = s.id
       LEFT JOIN st_audit_lines l ON l.audit_id = $1 AND l.kind = 'scrap' AND l.ref_id = s.id WHERE s.active ORDER BY s.name`, [auditId]);
  return items.concat(scrap);
}

export async function audit(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'store_manager');
  const a = await one<any>(c, `SELECT a.id, a.code, a.period_from, a.period_to, a.status, a.finalised_at, a.report, p.name AS finalised_by FROM st_audits a LEFT JOIN st_people p ON p.id = a.finalised_by WHERE a.id = $1`, [id]);
  need(a, 'That audit does not exist.', 404);
  if (a.status === 'open') { delete a.report; a.lines = await auditScope(c, id); }
  return a;
}

/** One count typed in. The app's figure at that moment is kept beside it: the difference is between those two. */
export async function auditCount(c: Db, who: Who, id: number, b: { kind?: unknown; ref_id?: unknown; counted?: unknown }): Promise<{ app_qty: number; counted: number; diff: number }> {
  must(who, 'store_manager');
  const a = await one<any>(c, 'SELECT * FROM st_audits WHERE id = $1 FOR UPDATE', [id]);
  need(a, 'That audit does not exist.', 404);
  need(a.status === 'open', 'This audit is closed.', 409);
  const kind = b.kind === 'scrap' ? 'scrap' : 'item', ref = Number(b.ref_id) || 0;
  let app: number, counted: number;
  if (kind === 'item') {
    const it = await itemById(c, ref, true);
    counted = itemQty(it, b.counted, 'Count', true); app = it.on_hand;
  } else {
    const e = await one<{ expected: number }>(c, 'SELECT expected::float8 AS expected FROM st_scrap_expected WHERE scrap_item_id = $1', [ref]);
    need(e, 'That scrap item does not exist.', 404);
    counted = qty(b.counted, 'Count', true); app = r3(e!.expected);
  }
  await c.query(`INSERT INTO st_audit_lines(audit_id, kind, ref_id, app_qty, counted, counted_by) VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (audit_id, kind, ref_id) DO UPDATE SET app_qty = EXCLUDED.app_qty, counted = EXCLUDED.counted, counted_by = EXCLUDED.counted_by, counted_at = now()`,
    [id, kind, ref, app, counted, who.id]);
  return { app_qty: app, counted, diff: r3(counted - app) };
}

/**
 * One click: every difference is adjusted, and the report is saved for good.
 * The report names, item by item, who handled its movements in the period.
 */
export async function auditFinalise(c: Db, who: Who, id: number): Promise<{ code: string; adjusted: number }> {
  must(who, 'store_manager');
  const a = await one<any>(c, 'SELECT * FROM st_audits WHERE id = $1 FOR UPDATE', [id]);
  need(a, 'That audit does not exist.', 404);
  need(a.status === 'open', 'This audit is already closed.', 409);
  /* Whoever issued or received stock in the period cannot be the one who audits it. */
  const handled = await one(c, `SELECT 1 FROM st_movements WHERE person_id = $1 AND kind IN ('issue','return','receipt') AND at >= $2 LIMIT 1`, [who.id, a.period_from]);
  if (handled) await separate(c, who, who.id, 'You issued or received stock in this period, so someone else has to close its audit.', a.code);
  const scope = await auditScope(c, id);
  const missing = scope.filter((l) => l.counted === null);
  if (missing.length) need(false, missing.length + ' item' + (missing.length > 1 ? 's are' : ' is') + ' not counted yet, starting with ' + missing[0].name + '.', 409);

  const until = new Date();
  const moves = await all<any>(c,
    `SELECT m.item_id, p.name, m.kind, count(*)::int AS times, sum(m.qty)::float8 AS qty, min(m.at) AS first_at, max(m.at) AS last_at
       FROM st_movements m JOIN st_people p ON p.id = m.person_id WHERE m.at >= $1 AND m.at <= $2 AND m.kind IN ('issue','return','receipt','manual')
      GROUP BY m.item_id, p.name, m.kind ORDER BY p.name, m.kind`, [a.period_from, until]);
  const byItem = new Map<number, any[]>();
  for (const m of moves) { if (!byItem.has(m.item_id)) byItem.set(m.item_id, []); byItem.get(m.item_id)!.push({ by: m.name, kind: m.kind, times: m.times, qty: m.qty, first_at: m.first_at, last_at: m.last_at }); }
  const storePeople = await all<any>(c,
    `SELECT p.name, count(*)::int AS movements, min(m.at) AS first_at, max(m.at) AS last_at FROM st_movements m JOIN st_people p ON p.id = m.person_id
      WHERE m.at >= $1 AND m.at <= $2 AND m.kind IN ('issue','return','receipt') GROUP BY p.name ORDER BY p.name`, [a.period_from, until]);

  let adjusted = 0;
  const lines: any[] = [];
  for (const l of scope) {
    const diff = r3(l.diff);
    if (diff !== 0) {
      adjusted++;
      if (l.kind === 'item') {
        try { await move(c, who, { itemId: l.ref_id, kind: 'audit', qty: diff, ref: a.code, refType: 'audit', refId: id, reason: 'Audit ' + a.code }); }
        catch (e: any) {
          if (e && (e.code === '23514' || e.status === 409)) need(false, l.name + ' was given out after it was counted and cannot be brought to the count. Count it again.', 409);
          throw e;
        }
      } else {
        await c.query(`INSERT INTO st_scrap_moves(scrap_item_id, kind, qty, ref, person_id, reason) VALUES ($1,'audit',$2,$3,$4,$5)`, [l.ref_id, diff, a.code, who.id, 'Audit ' + a.code]);
      }
    }
    lines.push({ kind: l.kind, no: l.no, name: l.name, unit: l.unit, shelf: l.shelf, app: l.app_qty, actual: l.counted, diff, counted_at: l.counted_at, handled: l.kind === 'item' ? (byItem.get(l.ref_id) || []) : [] });
  }
  const report = { code: a.code, period_from: a.period_from, period_to: a.period_to, closed_at: until, closed_by: who.name, store_people: storePeople, lines,
    totals: { items: lines.length, differences: adjusted, short: lines.filter((l) => l.diff < 0).length, over: lines.filter((l) => l.diff > 0).length } };
  await c.query(`UPDATE st_audits SET status = 'final', finalised_by = $2, finalised_at = $3, report = $4 WHERE id = $1`, [id, who.id, until, JSON.stringify(report)]);
  await log(c, who, 'audit.final', 'audit', id, a.code, { status: 'open' }, { status: 'final', differences: adjusted });
  await notify(c, (await controlIds(c)).filter((x) => x !== who.id), 'Audit ' + a.code + ' closed: ' + adjusted + ' difference' + (adjusted === 1 ? '' : 's'), 'By ' + who.name, '#/audit/' + id);
  return { code: a.code, adjusted };
}

/* --------------------------------------------------------- spot checks -- */

/**
 * About once a week, at a time nobody can guess, a few items are picked for a
 * count by someone other than the store person, who is not told which.
 */
export async function spotClock(c: Db, now = new Date()): Promise<string | null> {
  const next = await getSetting<number>(c, 'spot.next', 0);
  const draw = () => {
    const d = new Date(now.getTime() + (5 + Math.random() * 4) * 864e5);
    d.setHours(9 + Math.floor(Math.random() * 8), Math.floor(Math.random() * 60), 0, 0);
    return d.getTime();
  };
  if (!next) { await putSetting(c, null, 'spot.next', draw()); return null; }
  if (now.getTime() < next) return null;
  if (await one(c, `SELECT 1 FROM st_spot_checks WHERE status = 'open' LIMIT 1`)) return null;
  const s = await settings(c);
  const items = await all<{ id: number }>(c,
    `SELECT i.id FROM st_items i JOIN st_stock st ON st.item_id = i.id WHERE i.active ORDER BY (st.on_hand > 0) DESC, random() LIMIT $1`, [s.spotItems]);
  await putSetting(c, null, 'spot.next', draw());
  if (!items.length) return null;
  return (await newSpotCheck(c, items.map((i) => i.id))).code;
}

async function newSpotCheck(c: Db, itemIds: number[]): Promise<{ id: number; code: string }> {
  const code = await nextCode(c, 'SC');
  const r = await one<{ id: number }>(c, 'INSERT INTO st_spot_checks(code) VALUES ($1) RETURNING id', [code]);
  for (const id of itemIds) await c.query('INSERT INTO st_spot_check_lines(check_id, item_id) VALUES ($1,$2)', [r!.id, id]);
  await log(c, null, 'spot.open', 'spot_check', r!.id, code, undefined, { items: itemIds.length });
  /* Counted by the store manager (never a store person); the top level is told as well. */
  const counters = (await peopleWith(c, 'store_manager')).concat(await controlIds(c));
  await notify(c, counters, 'Spot check ' + code + ': count ' + itemIds.length + ' items', 'Open it when you are at the store. The store person is not told which items.', '#/spot/' + r!.id);
  return { id: r!.id, code };
}

/** A spot check started by hand, now. */
export async function spotNow(c: Db, who: Who): Promise<{ id: number; code: string }> {
  must(who, 'control');
  need(!(await one(c, `SELECT 1 FROM st_spot_checks WHERE status = 'open' LIMIT 1`)), 'A spot check is already open.', 409);
  const s = await settings(c);
  const items = await all<{ id: number }>(c, `SELECT i.id FROM st_items i JOIN st_stock st ON st.item_id = i.id WHERE i.active ORDER BY (st.on_hand > 0) DESC, random() LIMIT $1`, [s.spotItems]);
  need(items.length > 0, 'There are no items to count yet.');
  return newSpotCheck(c, items.map((i) => i.id));
}

function counter(who: Who): void {
  must(who, 'store_manager');
  need(who.control || !who.roles.has('store'), 'A spot check is counted by someone other than the store person.', 403);
}

export async function spotChecks(c: Db, who: Who): Promise<any[]> {
  counter(who);
  return all(c,
    `SELECT k.id, k.code, k.picked_at, k.status, k.done_at, p.name AS done_by,
            (SELECT count(*)::int FROM st_spot_check_lines l WHERE l.check_id = k.id) AS items,
            (SELECT count(*)::int FROM st_spot_check_lines l WHERE l.check_id = k.id AND l.counted IS NOT NULL AND l.counted <> l.app_qty) AS differences
       FROM st_spot_checks k LEFT JOIN st_people p ON p.id = k.done_by ORDER BY k.id DESC LIMIT 60`);
}

export async function spotCheck(c: Db, who: Who, id: number): Promise<any> {
  counter(who);
  const k = await one<any>(c, `SELECT k.id, k.code, k.picked_at, k.status, k.done_at, p.name AS done_by FROM st_spot_checks k LEFT JOIN st_people p ON p.id = k.done_by WHERE k.id = $1`, [id]);
  need(k, 'That spot check does not exist.', 404);
  /* Until it is counted, the app's own figure is not shown: the count has to come from the shelf. */
  k.lines = await all(c,
    `SELECT l.item_id, i.item_no, i.name, i.slang, i.unit, i.decimals, sh.code AS shelf,
            ${k.status === 'done' ? 'l.app_qty::float8 AS app_qty, l.counted::float8 AS counted, (l.counted - l.app_qty)::float8 AS diff' : 'NULL AS app_qty, NULL AS counted, NULL AS diff'}
       FROM st_spot_check_lines l JOIN st_items i ON i.id = l.item_id LEFT JOIN st_shelves sh ON sh.id = i.shelf_id WHERE l.check_id = $1 ORDER BY sh.code NULLS LAST, i.name`, [id]);
  return k;
}

export async function spotSubmit(c: Db, who: Who, id: number, counts: unknown): Promise<{ differences: number }> {
  counter(who);
  const k = await one<any>(c, 'SELECT * FROM st_spot_checks WHERE id = $1 FOR UPDATE', [id]);
  need(k, 'That spot check does not exist.', 404);
  need(k.status === 'open', 'This spot check was already counted.', 409);
  const lines = await all<{ item_id: number }>(c, 'SELECT item_id FROM st_spot_check_lines WHERE check_id = $1 FOR UPDATE', [id]);
  const diffs: any[] = [];
  for (const l of lines) {
    const it = await itemById(c, l.item_id, true);
    const v = counts && typeof counts === 'object' ? (counts as any)[l.item_id] : undefined;
    need(v !== undefined && v !== null && v !== '', 'Type the count for ' + it.name + '.');
    const n = itemQty(it, v, 'Count for ' + it.name, true);
    await c.query('UPDATE st_spot_check_lines SET app_qty = $3, counted = $4 WHERE check_id = $1 AND item_id = $2', [id, l.item_id, it.on_hand, n]);
    if (n !== it.on_hand) diffs.push({ item: it.item_no, name: it.name, unit: it.unit, app: it.on_hand, counted: n, diff: r3(n - it.on_hand) });
  }
  await c.query(`UPDATE st_spot_checks SET status = 'done', done_by = $2, done_at = now() WHERE id = $1`, [id, who.id]);
  await log(c, who, 'spot.done', 'spot_check', id, k.code, undefined, { differences: diffs });
  if (diffs.length) {
    const handlers = await all(c,
      `SELECT DISTINCT p.name FROM st_movements m JOIN st_people p ON p.id = m.person_id
        WHERE m.item_id = ANY($1::int[]) AND m.kind IN ('issue','return','receipt') AND m.at > now() - interval '45 days'`, [lines.map((l) => l.item_id)]);
    await flag(c, 'spot_check', 'Spot check ' + k.code + ': ' + diffs.length + ' of ' + lines.length + ' items differ', { differences: diffs, counted_by: who.name, handled_by: handlers.map((h: any) => h.name) }, 'spot_check', id, k.code, 'spot:' + id);
  }
  return { differences: diffs.length };
}
