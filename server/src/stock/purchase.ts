/**
 * Buying: the store person's purchase list (a cart), the lists sent to the
 * purchase person, vendors, orders split out of a list, quotations and their
 * approval, and dispatch.
 */
import { type Db, type Who, StockError, need, one, all, qty, text, log, notify, peopleWith, must, may, nextCode, separate, flag, prodUsers, botToken } from './core.js';
import { itemById, itemQty, scanCode } from './stock.js';

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const money = (n: number) => '₹' + (Math.round(n * 100) / 100).toLocaleString('en-IN');

/* --------------------------------------------------------------- cart -- */

export async function cart(c: Db, who: Who): Promise<any[]> {
  must(who, 'store');
  return all(c,
    `SELECT k.item_id, k.qty::float8 AS qty, k.source, i.item_no, i.name, i.slang, i.unit, i.decimals, i.min_qty::float8 AS min_qty, i.max_qty::float8 AS max_qty,
            s.on_hand::float8 AS on_hand, (s.on_hand - s.reserved)::float8 AS available, ${ON_ORDER} AS on_order
       FROM st_cart_lines k JOIN st_items i ON i.id = k.item_id JOIN st_stock s ON s.item_id = i.id
      WHERE k.person_id = $1 ORDER BY k.added_at`, [who.id]);
}
/* What is already asked for and not yet in: on sent lists, less what came in or was called off. */
const ON_ORDER = `COALESCE((SELECT sum(l.qty - l.dropped)::float8 FROM st_purchase_list_lines l WHERE l.item_id = i.id AND l.status IN ('pending','ordered')), 0)`;

export async function cartPut(c: Db, who: Who, b: { item_id?: unknown; qty?: unknown; source?: unknown; add?: unknown }): Promise<void> {
  must(who, 'store');
  const it = await itemById(c, Number(b.item_id) || 0);
  need(it.active, it.name + ' is no longer in use.');
  const n = b.qty === undefined || b.qty === null || b.qty === '' ? null : itemQty(it, b.qty);
  const source = ['heart', 'recommended', 'scan', 'manual'].includes(String(b.source)) ? String(b.source) : 'manual';
  /* A quantity sent blank on purpose clears it; adding an item that is already there leaves its quantity alone. */
  const clear = n === null && 'qty' in b && b.source === undefined;
  /* `add`: the quantity is so many more, on top of what the list already holds for this item. */
  const more = b.add === true && n !== null;
  await c.query(`INSERT INTO st_cart_lines(person_id, item_id, qty, source) VALUES ($1,$2,$3,$4)
    ON CONFLICT (person_id, item_id) DO UPDATE SET qty = CASE WHEN $5 THEN NULL WHEN $6 THEN COALESCE(st_cart_lines.qty, 0) + EXCLUDED.qty
                                                         ELSE COALESCE(EXCLUDED.qty, st_cart_lines.qty) END`, [who.id, it.id, n, source, clear, more]);
}
export async function cartRemove(c: Db, who: Who, itemId: number): Promise<void> {
  must(who, 'store');
  await c.query('DELETE FROM st_cart_lines WHERE person_id = $1 AND item_id = $2', [who.id, itemId]);
}

/** A shelf or item label scanned while walking the store: what it holds goes on the list. Quantities are typed later. */
export async function cartScan(c: Db, who: Who, scanned: unknown): Promise<{ added: string[] }> {
  must(who, 'store');
  const hit = await scanCode(c, scanned);
  need(hit, 'That label is not a store shelf or item.', 404);
  const items = hit!.type === 'item' ? [hit!.item] : hit!.items;
  need(items.length > 0, 'No items are kept on that shelf yet.', 404);
  for (const it of items) if (it.active) await cartPut(c, who, { item_id: it.id, source: 'scan' });
  return { added: items.filter((i: any) => i.active).map((i: any) => i.name) };
}

/** Items below their minimum, and those used most. An item whose minimum is 0 is never recommended. */
export async function recommended(c: Db, who: Who): Promise<any[]> {
  must(who, 'store');
  return all(c,
    `WITH used AS (
       SELECT item_id, count(*)::int AS times, (-sum(qty))::float8 AS out FROM st_movements
        WHERE kind = 'issue' AND at > now() - interval '30 days' GROUP BY item_id)
     SELECT i.id AS item_id, i.item_no, i.name, i.slang, i.unit, i.decimals, i.min_qty::float8 AS min_qty, i.max_qty::float8 AS max_qty,
            s.on_hand::float8 AS on_hand, (s.on_hand - s.reserved)::float8 AS available, ${ON_ORDER} AS on_order,
            COALESCE(u.times, 0) AS times, COALESCE(u.out, 0) AS used_30,
            ((s.on_hand - s.reserved) < i.min_qty) AS low,
            GREATEST(CASE WHEN i.max_qty > 0 THEN i.max_qty ELSE i.min_qty END - s.on_hand, 0)::float8 AS suggest
       FROM st_items i JOIN st_stock s ON s.item_id = i.id LEFT JOIN used u ON u.item_id = i.id
      WHERE i.active AND i.min_qty > 0 AND ((s.on_hand - s.reserved) < i.min_qty OR COALESCE(u.times, 0) >= 3)
        AND NOT EXISTS (SELECT 1 FROM st_cart_lines k WHERE k.person_id = $1 AND k.item_id = i.id)
      ORDER BY ((s.on_hand - s.reserved) < i.min_qty) DESC, COALESCE(u.times, 0) DESC, i.name LIMIT 60`, [who.id]);
}

/** One button: the whole list goes to purchase under a number, and the cart is empty again. */
export async function sendCart(c: Db, who: Who, note: unknown): Promise<{ id: number; code: string }> {
  must(who, 'store');
  const lines = await all<any>(c,
    `SELECT k.item_id, k.qty::float8 AS qty, i.name FROM st_cart_lines k JOIN st_items i ON i.id = k.item_id WHERE k.person_id = $1 ORDER BY k.added_at FOR UPDATE OF k`, [who.id]);
  need(lines.length > 0, 'The purchase list is empty.');
  const blank = lines.find((l) => !(l.qty > 0));
  need(!blank, 'Type the quantity to buy for ' + (blank && blank.name) + '.');
  const code = await nextCode(c, 'PL');
  const list = await one<{ id: number }>(c, 'INSERT INTO st_purchase_lists(code, sent_by, note) VALUES ($1,$2,$3) RETURNING id', [code, who.id, text(note, 300)]);
  for (const l of lines) await c.query('INSERT INTO st_purchase_list_lines(list_id, item_id, qty) VALUES ($1,$2,$3)', [list!.id, l.item_id, l.qty]);
  await c.query('DELETE FROM st_cart_lines WHERE person_id = $1', [who.id]);
  await log(c, who, 'purchase_list.send', 'purchase_list', list!.id, code, undefined, { lines: lines.map((l) => ({ item_id: l.item_id, qty: l.qty })) });
  await notify(c, await peopleWith(c, 'purchase'), 'Purchase list ' + code + ' from ' + who.name, lines.length + ' item' + (lines.length > 1 ? 's' : '') + ' to buy', '#/lists/' + list!.id);
  return { id: list!.id, code };
}

export async function purchaseLists(c: Db, who: Who): Promise<any[]> {
  must(who, 'store', 'purchase', 'store_manager');
  /* A store person sees the lists they sent; purchase sees them all. */
  const own = !may(who, 'purchase') && !may(who, 'store_manager');
  return all(c,
    `SELECT pl.id, pl.code, pl.sent_at, pl.note, p.name AS sent_by,
            (SELECT count(*)::int FROM st_purchase_list_lines l WHERE l.list_id = pl.id) AS lines,
            (SELECT count(*)::int FROM st_purchase_list_lines l WHERE l.list_id = pl.id AND l.status = 'pending') AS pending,
            (SELECT count(*)::int FROM st_purchase_list_lines l WHERE l.list_id = pl.id AND l.status = 'received') AS received
       FROM st_purchase_lists pl JOIN st_people p ON p.id = pl.sent_by ${own ? 'WHERE pl.sent_by = $1' : ''} ORDER BY pl.id DESC LIMIT 300`, own ? [who.id] : []);
}

const LIST_LINES = `SELECT l.id, l.list_id, l.item_id, l.qty::float8 AS qty, l.ordered::float8 AS ordered, l.dropped::float8 AS dropped, l.status, l.cancel_reason,
    (l.qty - l.ordered - l.dropped)::float8 AS open_qty, i.item_no, i.name, i.slang, i.unit, i.decimals, i.needs_quotation, pl.code AS list_code,
    (SELECT json_agg(json_build_object('order_id', o.id, 'code', o.code, 'status', o.status, 'qty', ol.qty::float8, 'received', ol.received::float8, 'line_status', ol.status) ORDER BY o.id)
       FROM st_order_lines ol JOIN st_orders o ON o.id = ol.order_id WHERE ol.list_line_id = l.id AND o.status <> 'cancelled') AS orders
  FROM st_purchase_list_lines l JOIN st_items i ON i.id = l.item_id JOIN st_purchase_lists pl ON pl.id = l.list_id`;

export async function purchaseList(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'store', 'purchase', 'store_manager');
  const pl = await one<any>(c, `SELECT pl.id, pl.code, pl.sent_at, pl.note, pl.sent_by AS sent_by_id, p.name AS sent_by FROM st_purchase_lists pl JOIN st_people p ON p.id = pl.sent_by WHERE pl.id = $1`, [id]);
  need(pl, 'That purchase list does not exist.', 404);
  need(may(who, 'purchase') || may(who, 'store_manager') || pl.sent_by_id === who.id, 'You do not have access to this.', 403);
  pl.lines = await all(c, `${LIST_LINES} WHERE l.list_id = $1 ORDER BY l.id`, [id]);
  return pl;
}

/** Everything on sent lists that has not been put on an order yet, with what is known about buying it. */
export async function pendingLines(c: Db, who: Who): Promise<any[]> {
  must(who, 'purchase');
  const rows = await all<any>(c, `${LIST_LINES} WHERE l.status = 'pending' ORDER BY l.list_id, l.id`);
  for (const r of rows) {
    r.last = await one(c, `SELECT p.rate::float8 AS rate, v.name AS vendor, p.at FROM st_prices p JOIN st_vendors v ON v.id = p.vendor_id WHERE p.item_id = $1 ORDER BY p.id DESC LIMIT 1`, [r.item_id]);
    r.vendors = (await all<{ id: number }>(c, 'SELECT vendor_id AS id FROM st_vendor_items WHERE item_id = $1', [r.item_id])).map((v) => v.id);
  }
  return rows;
}

/** Where a list line stands, worked out from its orders. */
async function refreshListLine(c: Db, id: number): Promise<void> {
  const l = await one<any>(c, 'SELECT qty::float8 AS qty, ordered::float8 AS ordered, dropped::float8 AS dropped FROM st_purchase_list_lines WHERE id = $1 FOR UPDATE', [id]);
  if (!l) return;
  let status = 'ordered';
  if (l.ordered === 0 && l.dropped >= l.qty) status = 'cancelled';
  else if (r3(l.ordered + l.dropped) < l.qty) status = 'pending';
  else if (!(await one(c, `SELECT 1 FROM st_order_lines ol JOIN st_orders o ON o.id = ol.order_id
      WHERE ol.list_line_id = $1 AND ol.status = 'open' AND o.status <> 'cancelled' LIMIT 1`, [id]))) status = 'received';
  await c.query('UPDATE st_purchase_list_lines SET status = $2 WHERE id = $1', [id, status]);
}

/** The purchase person decides part of a list line will not be bought. The reason stays on the line. */
export async function dropListLine(c: Db, who: Who, lineId: number, reason: unknown): Promise<void> {
  must(who, 'purchase');
  const l = await one<any>(c, `SELECT l.*, pl.code, pl.sent_by, i.name FROM st_purchase_list_lines l JOIN st_purchase_lists pl ON pl.id = l.list_id JOIN st_items i ON i.id = l.item_id WHERE l.id = $1 FOR UPDATE OF l`, [lineId]);
  need(l, 'That line does not exist.', 404);
  const open = r3(Number(l.qty) - Number(l.ordered) - Number(l.dropped));
  need(open > 0, 'Nothing on this line is still waiting to be ordered.', 409);
  const why = text(reason, 300);
  need(why, 'Say why it will not be bought.');
  await c.query('UPDATE st_purchase_list_lines SET dropped = dropped + $2, cancelled_by = $3, cancel_reason = $4 WHERE id = $1', [lineId, open, who.id, why]);
  await refreshListLine(c, lineId);
  await log(c, who, 'purchase_list.drop', 'purchase_list_line', lineId, l.code, { open }, { open: 0 }, why);
  await notify(c, [l.sent_by], l.code + ': ' + open + ' ' + l.name + ' will not be bought', why, '#/lists/' + l.list_id, { telegram: false });
}

/* ------------------------------------------------------------ vendors -- */

export async function vendors(c: Db, who: Who, f: { all?: boolean } = {}): Promise<any[]> {
  must(who, 'purchase', 'guard', 'approver', 'store_manager');
  /* A guard picks the dealer from this list at the gate, and needs only the names. */
  const slim = !may(who, 'purchase') && !may(who, 'approver') && !may(who, 'store_manager');
  const rows = await all<any>(c,
    `SELECT v.id, v.name, v.location, v.gst, v.gst_no, v.active, v.cancel_reason, v.category_id, k.name AS category,
            (SELECT count(*)::int FROM st_vendor_items vi WHERE vi.vendor_id = v.id) AS items
       FROM st_vendors v LEFT JOIN st_vendor_categories k ON k.id = v.category_id ${f.all ? '' : 'WHERE v.active'} ORDER BY v.name`);
  return slim ? rows.map((v) => ({ id: v.id, name: v.name, location: v.location })) : rows;
}
export async function vendor(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'purchase', 'approver', 'store_manager');
  const v = await one<any>(c, `SELECT v.*, k.name AS category FROM st_vendors v LEFT JOIN st_vendor_categories k ON k.id = v.category_id WHERE v.id = $1`, [id]);
  need(v, 'That vendor does not exist.', 404);
  v.items = await all(c, `SELECT i.id, i.item_no, i.name, i.slang, i.unit FROM st_vendor_items vi JOIN st_items i ON i.id = vi.item_id WHERE vi.vendor_id = $1 ORDER BY i.name`, [id]);
  v.prices = await all(c, `SELECT p.rate::float8 AS rate, p.qty::float8 AS qty, p.at, i.name, i.item_no, o.code FROM st_prices p JOIN st_items i ON i.id = p.item_id JOIN st_orders o ON o.id = p.order_id
    WHERE p.vendor_id = $1 ORDER BY p.id DESC LIMIT 50`, [id]);
  return v;
}
export async function vendorCategories(c: Db): Promise<any[]> { return all(c, 'SELECT id, name FROM st_vendor_categories ORDER BY name'); }
export async function addVendorCategory(c: Db, who: Who, name: unknown): Promise<any> {
  must(who, 'purchase');
  const n = text(name, 60);
  need(n, 'Type the category.');
  const r = await one<{ id: number }>(c, `INSERT INTO st_vendor_categories(name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [n]);
  return { id: r!.id, name: n };
}

export async function saveVendor(c: Db, who: Who, b: any): Promise<{ id: number }> {
  must(who, 'purchase');
  const old = b.id ? await one<any>(c, 'SELECT * FROM st_vendors WHERE id = $1 FOR UPDATE', [Number(b.id)]) : null;
  need(!b.id || old, 'That vendor does not exist.', 404);
  const f = {
    name: b.name === undefined && old ? old.name : text(b.name, 120),
    location: b.location === undefined && old ? old.location : text(b.location, 120),
    gst: b.gst === undefined && old ? old.gst : !!b.gst,
    gst_no: b.gst_no === undefined && old ? old.gst_no : text(b.gst_no, 20).toUpperCase(),
    category_id: b.category_id === undefined && old ? old.category_id : (Number(b.category_id) || null),
    active: b.active === undefined ? (old ? old.active : true) : !!b.active,
    cancel_reason: b.active === false ? text(b.cancel_reason, 300) : null
  };
  need(f.name, 'Give the vendor a name.');
  if (!f.gst) f.gst_no = '';
  need(!f.gst || /^[0-9A-Z]{15}$/.test(f.gst_no), 'A GST number is 15 letters and digits.');
  need(f.active || f.cancel_reason, 'Say why this vendor is being taken out of use.');
  need(f.category_id, 'Choose a category.');
  /* One vendor, one name. A second vendor of the same name is refused, whatever its place, and whether or not the
     first is still in use; capitals and extra spaces do not make a name different. Checked when a vendor is added,
     renamed, or put back in use. */
  const same = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const renamed = !old || same(f.name) !== same(old.name), revived = !!old && !old.active && f.active;
  if (renamed || revived) {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['st_vendor_name:' + same(f.name)]);      // two people adding the same name at once
    const twin = await one<{ name: string; location: string; active: boolean }>(c,
      `SELECT name, location, active FROM st_vendors WHERE lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = $1 AND id <> $2 ORDER BY active DESC, id LIMIT 1`,
      [same(f.name), old ? old.id : 0]);
    if (twin && (renamed || twin.active)) {
      const where = twin.location ? ' (' + twin.location + ')' : '';
      throw new StockError(409, twin.active
        ? 'There is already a vendor named ' + twin.name + where + '. A vendor\'s name can be used only once, even for another place.'
        : 'There is already a vendor named ' + twin.name + where + ', taken out of use. Put that vendor back in use instead of adding the name again.');
    }
  }
  let id: number;
  if (old) {
    await c.query('UPDATE st_vendors SET name=$2, location=$3, gst=$4, gst_no=$5, category_id=$6, active=$7, cancel_reason=$8 WHERE id=$1',
      [old.id, f.name, f.location, f.gst, f.gst_no, f.category_id, f.active, f.cancel_reason]);
    id = old.id;
    await log(c, who, 'vendor.update', 'vendor', id, f.name,
      { name: old.name, location: old.location, gst: old.gst, gst_no: old.gst_no, category_id: old.category_id, active: old.active }, f);
  } else {
    const r = await one<{ id: number }>(c, 'INSERT INTO st_vendors(name, location, gst, gst_no, category_id, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [f.name, f.location, f.gst, f.gst_no, f.category_id, who.id]);
    id = r!.id;
    await log(c, who, 'vendor.create', 'vendor', id, f.name, undefined, f);
  }
  if (Array.isArray(b.items)) {
    const want = [...new Set(b.items.map(Number).filter((n: number) => n > 0))] as number[];
    const have = (await all<{ item_id: number }>(c, 'SELECT item_id FROM st_vendor_items WHERE vendor_id = $1', [id])).map((x) => x.item_id);
    const add = want.filter((x) => !have.includes(x)), drop = have.filter((x) => !want.includes(x));
    for (const x of add) await c.query('INSERT INTO st_vendor_items(vendor_id, item_id) VALUES ($1,$2)', [id, x]);
    if (drop.length) await c.query('DELETE FROM st_vendor_items WHERE vendor_id = $1 AND item_id = ANY($2::int[])', [id, drop]);
    if (add.length || drop.length) await log(c, who, 'vendor.items', 'vendor', id, f.name, have.sort((a, b2) => a - b2), want.sort((a, b2) => a - b2));
  }
  return { id };
}

/* ------------------------------------------------------------- orders -- */

const ORDER = `SELECT o.id, o.code, o.status, o.needs_approval, o.created_at, o.decided_at, o.sent_back_note, o.cancel_reason, o.vendor_id, o.quotation_id,
    o.created_by AS created_by_id, cp.name AS created_by, dp.name AS decided_by, v.name AS vendor, v.location AS vendor_location,
    (SELECT count(*)::int FROM st_order_lines l WHERE l.order_id = o.id) AS lines,
    (SELECT COALESCE(sum(l.rate * COALESCE(l.revised_qty, l.qty)), 0)::float8 FROM st_order_lines l WHERE l.order_id = o.id AND l.status <> 'cancelled') AS total,
    d.expected_on, d.hub, d.vehicle_no
  FROM st_orders o JOIN st_people cp ON cp.id = o.created_by LEFT JOIN st_people dp ON dp.id = o.decided_by
  LEFT JOIN st_vendors v ON v.id = o.vendor_id LEFT JOIN st_dispatches d ON d.order_id = o.id`;

export async function orders(c: Db, who: Who, f: { status?: string }): Promise<any[]> {
  must(who, 'purchase', 'approver', 'store', 'store_manager');
  const where: string[] = [], params: unknown[] = [];
  if (f.status) { params.push(f.status.split(',')); where.push('o.status = ANY($' + params.length + '::text[])'); }
  /* The store sees what is on its way; approvers what waits for them and what they decided. */
  if (!may(who, 'purchase') && !may(who, 'store_manager')) {
    if (may(who, 'approver')) where.push(`(o.needs_approval AND o.status <> 'draft')`);
    else where.push(`o.status IN ('dispatched','received')`);
  }
  const rows = await all<any>(c, `${ORDER} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.id DESC LIMIT 300`, params);
  /* What an order costs is for those who buy and approve, not for the store. */
  if (!may(who, 'purchase') && !may(who, 'approver') && !may(who, 'store_manager')) for (const r of rows) delete r.total;
  return rows;
}

export async function order(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'purchase', 'approver', 'store', 'store_manager');
  const o = await one<any>(c, `${ORDER} WHERE o.id = $1`, [id]);
  need(o, 'That order does not exist.', 404);
  const priced = may(who, 'purchase') || may(who, 'approver') || may(who, 'store_manager');
  need(priced || o.status === 'dispatched' || o.status === 'received', 'You do not have access to this.', 403);
  o.lines = await all<any>(c,
    `SELECT l.id, l.item_id, l.qty::float8 AS qty, l.rate::float8 AS rate, l.revised_qty::float8 AS revised_qty, l.received::float8 AS received, l.status, l.cancel_reason,
            i.item_no, i.name, i.slang, i.unit, i.decimals, i.needs_quotation, pl.code AS list_code,
            (SELECT p.rate::float8 FROM st_prices p WHERE p.item_id = l.item_id AND p.order_id <> l.order_id ORDER BY p.id DESC LIMIT 1) AS last_rate
       FROM st_order_lines l JOIN st_items i ON i.id = l.item_id JOIN st_purchase_list_lines ll ON ll.id = l.list_line_id JOIN st_purchase_lists pl ON pl.id = ll.list_id
      WHERE l.order_id = $1 ORDER BY l.id`, [id]);
  if (!priced) { delete o.total; for (const l of o.lines) { delete l.rate; delete l.last_rate; } return o; }
  o.quotations = await all<any>(c,
    `SELECT q.id, q.vendor_id, v.name AS vendor, v.location AS vendor_location, q.note, q.status, q.created_at, q.updated_at, p.name AS created_by,
            (SELECT json_object_agg(ql.order_line_id, ql.rate::float8) FROM st_quotation_lines ql WHERE ql.quotation_id = q.id) AS rates,
            (SELECT COALESCE(sum(ql.rate * ol.qty), 0)::float8 FROM st_quotation_lines ql JOIN st_order_lines ol ON ol.id = ql.order_line_id WHERE ql.quotation_id = q.id) AS total,
            (SELECT COALESCE(json_agg(json_build_object('id', f.id, 'name', f.name, 'mime', f.mime) ORDER BY f.created_at), '[]'::json) FROM st_files f WHERE f.entity = 'quotation' AND f.entity_id = q.id::text) AS files
       FROM st_quotations q JOIN st_vendors v ON v.id = q.vendor_id JOIN st_people p ON p.id = q.created_by
      WHERE q.order_id = $1 AND q.status <> 'withdrawn' ORDER BY q.id`, [id]);
  return o;
}

/** Start an order from ticked lines of sent lists. One list can become several orders; each line is carried along. */
export async function createOrder(c: Db, who: Who, b: any): Promise<{ id: number; code: string }> {
  must(who, 'purchase');
  const picks = Array.isArray(b.lines) ? b.lines : [];
  need(picks.length > 0, 'Tick the items for this order.');
  const code = await nextCode(c, 'PO');
  const o = await one<{ id: number }>(c, `INSERT INTO st_orders(code, created_by, needs_approval) VALUES ($1,$2,false) RETURNING id`, [code, who.id]);
  let approval = false;
  const saved: any[] = [];
  for (const p of picks) {
    const l = await one<any>(c,
      `SELECT l.*, i.name, i.decimals, i.needs_quotation FROM st_purchase_list_lines l JOIN st_items i ON i.id = l.item_id WHERE l.id = $1 FOR UPDATE OF l`, [Number(p.list_line_id) || 0]);
    need(l, 'One of the ticked lines no longer exists.', 404);
    const open = r3(Number(l.qty) - Number(l.ordered) - Number(l.dropped));
    need(open > 0, l.name + ' has already been ordered.', 409);
    const n = p.qty === undefined || p.qty === null || p.qty === '' ? open : itemQty(l, p.qty);
    need(n <= open, 'Only ' + open + ' of ' + l.name + ' is left to order on that list.', 409);
    await c.query('INSERT INTO st_order_lines(order_id, list_line_id, item_id, qty) VALUES ($1,$2,$3,$4)', [o!.id, l.id, l.item_id, n]);
    await c.query('UPDATE st_purchase_list_lines SET ordered = ordered + $2 WHERE id = $1', [l.id, n]);
    await refreshListLine(c, l.id);
    approval = approval || l.needs_quotation;
    saved.push({ list_line_id: l.id, item_id: l.item_id, qty: n });
  }
  await c.query('UPDATE st_orders SET needs_approval = $2 WHERE id = $1', [o!.id, approval]);
  await log(c, who, 'order.create', 'order', o!.id, code, undefined, { needs_approval: approval, lines: saved });
  return { id: o!.id, code };
}

async function lockOrder(c: Db, id: number): Promise<any> {
  const o = await one<any>(c, 'SELECT * FROM st_orders WHERE id = $1 FOR UPDATE', [id]);
  need(o, 'That order does not exist.', 404);
  return o;
}
async function activeVendor(c: Db, id: unknown): Promise<any> {
  const v = await one<any>(c, 'SELECT id, name, location FROM st_vendors WHERE id = $1 AND active', [Number(id) || 0]);
  need(v, 'Choose the vendor.');
  return v;
}
function rateMap(rates: unknown, lines: { id: number; name: string }[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const l of lines) {
    const v = rates && typeof rates === 'object' ? (rates as any)[l.id] : undefined;
    need(v !== undefined && v !== null && v !== '', 'Type the rate for ' + l.name + '.');
    const n = Number(v);
    need(isFinite(n) && n >= 0 && n < 1e10, 'The rate for ' + l.name + ' is not a number.');
    out.set(l.id, Math.round(n * 100) / 100);
  }
  return out;
}
const openLines = (c: Db, orderId: number) => all<any>(c,
  `SELECT l.id, l.item_id, l.qty::float8 AS qty, l.list_line_id, i.name, i.item_no, i.unit FROM st_order_lines l JOIN st_items i ON i.id = l.item_id
    WHERE l.order_id = $1 AND l.status <> 'cancelled' ORDER BY l.id`, [orderId]);

/** The purchase is made: its vendor and rates go into the price history, and a rate above the last one is raised. */
async function recordPrices(c: Db, o: { id: number; code: string }, vendor: { id: number; name: string }, by: string): Promise<void> {
  for (const l of await all<any>(c, `SELECT l.item_id, l.qty::float8 AS qty, l.rate::float8 AS rate, i.name, i.item_no, i.unit FROM st_order_lines l JOIN st_items i ON i.id = l.item_id
      WHERE l.order_id = $1 AND l.status <> 'cancelled'`, [o.id])) {
    const last = await one<any>(c, `SELECT p.rate::float8 AS rate, v.name AS vendor, p.at FROM st_prices p JOIN st_vendors v ON v.id = p.vendor_id WHERE p.item_id = $1 ORDER BY p.id DESC LIMIT 1`, [l.item_id]);
    await c.query('INSERT INTO st_prices(item_id, vendor_id, rate, qty, order_id) VALUES ($1,$2,$3,$4,$5)', [l.item_id, vendor.id, l.rate, l.qty, o.id]);
    if (last && l.rate > last.rate) {
      await flag(c, 'price_up', l.name + ' bought at ' + money(l.rate) + ', last time ' + money(last.rate) + ' (' + o.code + ')',
        { item: l.item_no, name: l.name, rate: l.rate, last_rate: last.rate, last_vendor: last.vendor, last_at: last.at, vendor: vendor.name, by }, 'order', o.id, o.code, 'price:' + o.id + ':' + l.item_id);
    }
  }
}

/** An order whose items need no quotation: vendor and rates are typed, and it goes straight on to dispatch. */
export async function placeOrder(c: Db, who: Who, id: number, b: { vendor_id?: unknown; rates?: unknown }): Promise<void> {
  must(who, 'purchase');
  const o = await lockOrder(c, id);
  need(o.status === 'draft', 'This order is no longer a draft.', 409);
  need(!o.needs_approval, 'This order has items that need an approved quotation.', 409);
  const v = await activeVendor(c, b.vendor_id);
  const lines = await openLines(c, id);
  const rates = rateMap(b.rates, lines);
  for (const l of lines) await c.query('UPDATE st_order_lines SET rate = $2 WHERE id = $1', [l.id, rates.get(l.id)]);
  await c.query(`UPDATE st_orders SET status = 'approved', vendor_id = $2, decided_at = now() WHERE id = $1`, [id, v.id]);
  await recordPrices(c, o, v, who.name);
  await log(c, who, 'order.place', 'order', id, o.code, { status: 'draft' }, { status: 'approved', vendor: v.name, rates: Object.fromEntries(rates) });
}

/** Add a quotation, or change one. Allowed until the order is approved; locked from then on. */
export async function saveQuotation(c: Db, who: Who, orderId: number, b: any): Promise<{ id: number }> {
  must(who, 'purchase');
  const o = await lockOrder(c, orderId);
  need(o.needs_approval, 'This order needs no quotation.', 409);
  need(['draft', 'awaiting', 'sent_back'].includes(o.status), 'This order is approved; its quotations are locked.', 409);
  const lines = await openLines(c, orderId);
  let id = Number(b.id) || 0;
  if (b.withdraw) {
    const q = await one<any>(c, `SELECT * FROM st_quotations WHERE id = $1 AND order_id = $2 AND status = 'open' FOR UPDATE`, [id, orderId]);
    need(q, 'That quotation does not exist.', 404);
    await c.query(`UPDATE st_quotations SET status = 'withdrawn', updated_at = now() WHERE id = $1`, [id]);
    await log(c, who, 'quotation.withdraw', 'quotation', id, o.code, undefined, undefined, text(b.reason, 300));
    return { id };
  }
  const v = await activeVendor(c, b.vendor_id);
  const rates = rateMap(b.rates, lines);
  const note = text(b.note, 400);
  if (id) {
    const q = await one<any>(c, `SELECT * FROM st_quotations WHERE id = $1 AND order_id = $2 AND status = 'open' FOR UPDATE`, [id, orderId]);
    need(q, 'That quotation does not exist.', 404);
    const before = { vendor_id: q.vendor_id, note: q.note, rates: Object.fromEntries((await all<any>(c, 'SELECT order_line_id, rate::float8 AS rate FROM st_quotation_lines WHERE quotation_id = $1', [id])).map((x) => [x.order_line_id, x.rate])) };
    await c.query('UPDATE st_quotations SET vendor_id = $2, note = $3, updated_at = now() WHERE id = $1', [id, v.id, note]);
    await c.query('DELETE FROM st_quotation_lines WHERE quotation_id = $1', [id]);
    await log(c, who, 'quotation.update', 'quotation', id, o.code, before, { vendor_id: v.id, note, rates: Object.fromEntries(rates) });
  } else {
    const q = await one<{ id: number }>(c, 'INSERT INTO st_quotations(order_id, vendor_id, note, created_by) VALUES ($1,$2,$3,$4) RETURNING id', [orderId, v.id, note, who.id]);
    id = q!.id;
    await log(c, who, 'quotation.add', 'quotation', id, o.code, undefined, { vendor: v.name, note, rates: Object.fromEntries(rates) });
  }
  for (const [lineId, rate] of rates) await c.query('INSERT INTO st_quotation_lines(quotation_id, order_line_id, rate) VALUES ($1,$2,$3)', [id, lineId, rate]);
  const files = (Array.isArray(b.files) ? b.files : []).map(String).slice(0, 10);
  if (files.length) await c.query(`UPDATE st_files SET entity = 'quotation', entity_id = $3 WHERE id = ANY($1::text[]) AND person_id = $2 AND entity = ''`, [files, who.id, String(id)]);
  /* Changed after it went out: the admins are shown the new figures. */
  if (o.status === 'awaiting') await announce(c, o.id, true);
  return { id };
}

/** Send the order's quotations for approval. */
export async function submitOrder(c: Db, who: Who, id: number): Promise<void> {
  must(who, 'purchase');
  const o = await lockOrder(c, id);
  need(o.needs_approval, 'This order needs no quotation.', 409);
  need(o.status === 'draft' || o.status === 'sent_back', 'This order was already sent for approval.', 409);
  need(await one(c, `SELECT 1 FROM st_quotations WHERE order_id = $1 AND status = 'open' LIMIT 1`, [id]), 'Add at least one quotation first.');
  await c.query(`UPDATE st_orders SET status = 'awaiting', sent_back_note = NULL WHERE id = $1`, [id]);
  await log(c, who, 'order.submit', 'order', id, o.code, { status: o.status }, { status: 'awaiting' });
  await announce(c, id, false);
}

/** The card the approving admins get: in the app, and on Telegram with buttons. */
export async function orderCard(c: Db, orderId: number): Promise<{ text: string; buttons: { text: string; callback_data: string }[][]; files: string[] }> {
  const o = await one<any>(c, `SELECT o.code, p.name AS by FROM st_orders o JOIN st_people p ON p.id = o.created_by WHERE o.id = $1`, [orderId]);
  const lines = await openLines(c, orderId);
  const qs = await all<any>(c, `SELECT q.id, v.name AS vendor, q.note FROM st_quotations q JOIN st_vendors v ON v.id = q.vendor_id WHERE q.order_id = $1 AND q.status = 'open' ORDER BY q.id`, [orderId]);
  const e = (s: string) => String(s).replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
  let body = '<b>Quotations for ' + o.code + '</b>\nFrom ' + e(o.by) + '\n\n' + lines.map((l) => '• ' + e(l.name) + ' × ' + l.qty + ' ' + e(l.unit)).join('\n') + '\n';
  const buttons: { text: string; callback_data: string }[][] = [], files: string[] = [];
  let n = 0;
  for (const q of qs) {
    n++;
    const rates = new Map((await all<any>(c, 'SELECT order_line_id, rate::float8 AS rate FROM st_quotation_lines WHERE quotation_id = $1', [q.id])).map((x) => [x.order_line_id, x.rate]));
    const total = lines.reduce((s, l) => s + (rates.get(l.id) || 0) * l.qty, 0);
    body += '\n<b>Q' + n + '. ' + e(q.vendor) + ': ' + money(total) + '</b>\n' + lines.map((l) => '   ' + e(l.name) + ' @ ' + money(rates.get(l.id) || 0)).join('\n') + (q.note ? '\n   ' + e(q.note) : '') + '\n';
    buttons.push([{ text: '✅ Approve Q' + n + ': ' + q.vendor.slice(0, 24) + ' ' + money(total), callback_data: 'ap:' + orderId + ':' + q.id }]);
    for (const f of await all<{ id: string }>(c, `SELECT id FROM st_files WHERE entity = 'quotation' AND entity_id = $1 AND mime LIKE 'image/%' ORDER BY created_at LIMIT 4`, [String(q.id)])) files.push(f.id + '|Q' + n + ' ' + q.vendor);
  }
  buttons.push([{ text: '↩️ Send back for revision', callback_data: 'sb:' + orderId }]);
  return { text: body, buttons, files };
}

async function announce(c: Db, orderId: number, changed: boolean): Promise<void> {
  const o = await one<any>(c, 'SELECT code, created_by FROM st_orders WHERE id = $1', [orderId]);
  const to = (await peopleWith(c, 'approver')).filter((id) => id !== o.created_by);
  await notify(c, to, (changed ? 'Quotations changed: ' : 'Quotations to approve: ') + o.code, '', '#/orders/' + orderId, { telegram: false });
  if (!botToken()) return;
  const card = await orderCard(c, orderId);
  const names = await all<{ id: number; username: string }>(c, 'SELECT id, username FROM st_people WHERE id = ANY($1::int[])', [to]);
  const users = new Map(prodUsers().map((u) => [u.username.toLowerCase(), u]));
  for (const n of names) {
    const u = users.get(n.username);
    if (!u || !u.chatId) continue;
    for (const f of card.files) {
      const [fileId, caption] = f.split('|');
      await c.query(`INSERT INTO st_outbox(chat_id, method, payload, note) VALUES ($1,'sendPhoto',$2,'photo')`, [u.chatId, JSON.stringify({ file: fileId, caption })]);
    }
    await c.query(`INSERT INTO st_outbox(chat_id, payload, note) VALUES ($1,$2,$3)`,
      [u.chatId, JSON.stringify({ text: (changed ? '✏️ <i>Changed</i>\n' : '') + card.text, parse_mode: 'HTML', reply_markup: { inline_keyboard: card.buttons } }), 'order:' + orderId + ':' + n.id]);
  }
}

/** Every Telegram message this order went out as now says how it ended, and loses its buttons. */
async function closeCards(c: Db, orderId: number, line: string): Promise<void> {
  if (!botToken()) return;
  const card = await orderCard(c, orderId).catch(() => null);
  for (const m of await all<any>(c, 'SELECT chat_id, message_id FROM st_tg_messages WHERE order_id = $1', [orderId])) {
    await c.query(`INSERT INTO st_outbox(chat_id, method, payload, note) VALUES ($1,'editMessageText',$2,'close')`,
      [m.chat_id, JSON.stringify({ message_id: Number(m.message_id), text: (card ? card.text + '\n' : '') + line, parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } })]);
  }
}

/**
 * An admin decides: approve one quotation, or send the order back. It can be
 * decided once: whoever comes second, in the app or on Telegram, is told it
 * is already done.
 */
export async function decideOrder(c: Db, who: Who, id: number, b: { action?: unknown; quotation_id?: unknown; note?: unknown }): Promise<{ status: string; line: string }> {
  must(who, 'approver');
  const o = await lockOrder(c, id);
  if (o.status !== 'awaiting') {
    const by = o.decided_by ? (await one<{ name: string }>(c, 'SELECT name FROM st_people WHERE id = $1', [o.decided_by]))!.name : 'someone';
    throw new StockError(409, o.status === 'sent_back' ? o.code + ' was already sent back by ' + by + '.' : o.code + ' was already decided by ' + by + '.');
  }
  await separate(c, who, o.created_by, 'You made this order, so someone else has to approve it.', o.code);
  const e = (s: string) => String(s).replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
  if (b.action === 'send_back') {
    const note = text(b.note, 400);
    need(note, 'Say what should be revised.');
    await closeCards(c, id, '↩️ <b>Sent back by ' + e(who.name) + '</b>: ' + e(note));
    await c.query(`UPDATE st_orders SET status = 'sent_back', decided_by = $2, decided_at = now(), sent_back_note = $3 WHERE id = $1`, [id, who.id, note]);
    await c.query('DELETE FROM st_tg_messages WHERE order_id = $1', [id]);
    await log(c, who, 'order.send_back', 'order', id, o.code, { status: 'awaiting' }, { status: 'sent_back' }, note);
    await notify(c, [o.created_by], o.code + ' sent back for revision', note, '#/orders/' + id);
    return { status: 'sent_back', line: o.code + ' sent back.' };
  }
  need(b.action === 'approve', 'Choose to approve or to send back.');
  const q = await one<any>(c, `SELECT q.*, v.name AS vendor FROM st_quotations q JOIN st_vendors v ON v.id = q.vendor_id WHERE q.id = $1 AND q.order_id = $2 AND q.status = 'open' FOR UPDATE OF q`, [Number(b.quotation_id) || 0, id]);
  need(q, 'Choose one of the quotations.');
  const lines = await openLines(c, id);
  const rates = new Map((await all<any>(c, 'SELECT order_line_id, rate::float8 AS rate FROM st_quotation_lines WHERE quotation_id = $1', [q.id])).map((x) => [x.order_line_id, x.rate]));
  need(lines.every((l) => rates.has(l.id)), 'That quotation has no rate for some items. Send it back for revision.', 409);
  await closeCards(c, id, '✅ <b>Approved by ' + e(who.name) + '</b>: ' + e(q.vendor));
  /* Quotations first: once the order is approved they can no longer be touched. */
  await c.query(`UPDATE st_quotations SET status = CASE WHEN id = $2 THEN 'selected' ELSE 'passed' END, updated_at = now() WHERE order_id = $1 AND status = 'open'`, [id, q.id]);
  for (const l of lines) await c.query('UPDATE st_order_lines SET rate = $2 WHERE id = $1', [l.id, rates.get(l.id)]);
  await c.query(`UPDATE st_orders SET status = 'approved', vendor_id = $2, quotation_id = $3, decided_by = $4, decided_at = now() WHERE id = $1`, [id, q.vendor_id, q.id, who.id]);
  await recordPrices(c, o, { id: q.vendor_id, name: q.vendor }, who.name);
  await log(c, who, 'order.approve', 'order', id, o.code, { status: 'awaiting' }, { status: 'approved', quotation_id: q.id, vendor: q.vendor, rates: Object.fromEntries(rates) });
  await notify(c, [o.created_by], o.code + ' approved: ' + q.vendor, 'By ' + who.name + '. Enter the dispatch details when it is sent.', '#/orders/' + id);
  return { status: 'approved', line: o.code + ' approved: ' + q.vendor + '.' };
}

/** The order is on its way: when, from where, on which vehicle, and how much of each item is actually being sent. */
export async function dispatchOrder(c: Db, who: Who, id: number, b: any): Promise<void> {
  must(who, 'purchase');
  const o = await lockOrder(c, id);
  need(o.status === 'approved', o.status === 'dispatched' ? 'Dispatch was already entered for this order.' : 'This order is not approved yet.', 409);
  const when = String(b.expected_on || '');
  need(/^\d{4}-\d{2}-\d{2}$/.test(when) && !isNaN(new Date(when + 'T00:00:00').getTime()), 'Give the expected delivery date.');
  need(b.hub === 'dealer' || b.hub === 'jaipur', 'Choose where it is sent from: direct from the dealer, or from Jaipur.');
  const vehicle = text(b.vehicle_no, 20).toUpperCase();
  need(vehicle, 'Type the vehicle number.');
  const lines = await openLines(c, id);
  const revised: Record<number, number> = {};
  for (const l of lines) {
    const v = b.revised && typeof b.revised === 'object' ? b.revised[l.id] : undefined;
    need(v !== undefined && v !== null && v !== '', 'Type the quantity being sent for ' + l.name + '.');
    const n = qty(v, 'Quantity for ' + l.name, true);
    need(n <= l.qty, 'Only ' + l.qty + ' ' + l.unit + ' of ' + l.name + ' was ordered. More than that needs a new order.', 409);
    revised[l.id] = n;
    await c.query(`UPDATE st_order_lines SET revised_qty = $2::numeric, status = CASE WHEN $2::numeric = 0 THEN 'cancelled' ELSE status END,
        cancelled_by = CASE WHEN $2::numeric = 0 THEN $3::int ELSE cancelled_by END,
        cancel_reason = CASE WHEN $2::numeric = 0 THEN 'Not sent by the vendor' ELSE cancel_reason END WHERE id = $1`, [l.id, n, who.id]);
    /* What the vendor is not sending is not lost: it goes back onto the purchase list, to be ordered again or called off. */
    if (n < l.qty) {
      await c.query('UPDATE st_purchase_list_lines SET ordered = ordered - $2 WHERE id = $1', [l.list_line_id, r3(l.qty - n)]);
    }
    await refreshListLine(c, l.list_line_id);
  }
  need(Object.values(revised).some((n) => n > 0), 'Nothing is being sent. Cancel the order instead.');
  await c.query('INSERT INTO st_dispatches(order_id, expected_on, hub, vehicle_no, created_by) VALUES ($1,$2,$3,$4,$5)', [id, when, b.hub, vehicle, who.id]);
  await c.query(`UPDATE st_orders SET status = 'dispatched' WHERE id = $1`, [id]);
  await log(c, who, 'order.dispatch', 'order', id, o.code, { status: 'approved' }, { status: 'dispatched', expected_on: when, hub: b.hub, vehicle_no: vehicle, revised });
  await notify(c, await peopleWith(c, 'store'), o.code + ' is on its way', 'Expected ' + when + ', vehicle ' + vehicle, '#/receive/' + id);
}

/** Call an order off before anything of it has arrived. Its lines go back onto the purchase list. */
export async function cancelOrder(c: Db, who: Who, id: number, reason: unknown): Promise<void> {
  must(who, 'purchase');
  const o = await lockOrder(c, id);
  need(!['received', 'cancelled'].includes(o.status), 'This order is already closed.', 409);
  need(!(await one(c, 'SELECT 1 FROM st_order_lines WHERE order_id = $1 AND received > 0 LIMIT 1', [id])), 'Part of this order has been received. Close the balance of each item instead.', 409);
  const why = text(reason, 300);
  need(why, 'Say why the order is being cancelled.');
  const lines = await all<any>(c, `SELECT id, list_line_id, COALESCE(revised_qty, qty)::float8 AS counted FROM st_order_lines WHERE order_id = $1 AND status <> 'cancelled'`, [id]);
  if (o.status === 'awaiting') await closeCards(c, id, '🚫 <b>Cancelled</b>');
  await c.query(`UPDATE st_orders SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, who.id, why]);
  for (const l of lines) {
    await c.query('UPDATE st_purchase_list_lines SET ordered = GREATEST(ordered - $2, 0) WHERE id = $1', [l.list_line_id, l.counted]);
    await refreshListLine(c, l.list_line_id);
  }
  await c.query('DELETE FROM st_tg_messages WHERE order_id = $1', [id]);
  await log(c, who, 'order.cancel', 'order', id, o.code, { status: o.status }, { status: 'cancelled' }, why);
}

/** Less came than was sent, and the rest will not come: the balance of that item is closed, with a reason. */
export async function closeBalance(c: Db, who: Who, lineId: number, reason: unknown): Promise<void> {
  must(who, 'purchase');
  const l = await one<any>(c, `SELECT l.*, o.code, o.status AS order_status, i.name FROM st_order_lines l JOIN st_orders o ON o.id = l.order_id JOIN st_items i ON i.id = l.item_id WHERE l.id = $1 FOR UPDATE OF l`, [lineId]);
  need(l, 'That line does not exist.', 404);
  need(l.order_status === 'dispatched' && l.status === 'open', 'There is no open balance on this line.', 409);
  const why = text(reason, 300);
  need(why, 'Say why the balance is being closed.');
  const balance = r3(Number(l.revised_qty) - Number(l.received));
  await c.query(`UPDATE st_order_lines SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [lineId, who.id, why]);
  await log(c, who, 'order.balance.close', 'order_line', lineId, l.code, { balance }, { balance: 0 }, why);
  await refreshListLine(c, l.list_line_id);
  await settleOrder(c, l.order_id);
}

/** An order with nothing left open is received. */
export async function settleOrder(c: Db, orderId: number): Promise<boolean> {
  if (await one(c, `SELECT 1 FROM st_order_lines WHERE order_id = $1 AND status = 'open' LIMIT 1`, [orderId])) return false;
  const r = await c.query(`UPDATE st_orders SET status = 'received' WHERE id = $1 AND status = 'dispatched'`, [orderId]);
  return (r.rowCount || 0) > 0;
}
export { refreshListLine };

export async function priceHistory(c: Db, who: Who, itemId: number): Promise<any[]> {
  must(who, 'purchase', 'approver', 'store_manager');
  return all(c, `SELECT p.rate::float8 AS rate, p.qty::float8 AS qty, p.at, v.name AS vendor, o.code FROM st_prices p JOIN st_vendors v ON v.id = p.vendor_id JOIN st_orders o ON o.id = p.order_id
    WHERE p.item_id = $1 ORDER BY p.id DESC LIMIT 100`, [itemId]);
}
