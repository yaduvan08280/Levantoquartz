/**
 * Items, stock and its movements.
 *
 * move() is the only way stock changes. It adds one row to st_movements; the
 * database moves the balance from that row and refuses a balance below zero
 * or below what is reserved, even when two people act in the same instant
 * (each waits for the item's row).
 */
import crypto from 'node:crypto';
import { type Db, type Who, StockError, need, one, all, qty, num, text, log, notify, controlIds, may, nextCode } from './core.js';

export type MoveKind = 'opening' | 'issue' | 'return' | 'receipt' | 'manual' | 'audit';
export interface Move {
  itemId: number; kind: MoveKind; qty: number; ref?: string; refType?: string; refId?: number | null; sectionId?: number | null; reason?: string;
}

const code = (prefix: string) => prefix + crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x').toUpperCase();

export interface Item {
  id: number; item_no: string; name: string; slang: string; unit: string; decimals: boolean; min_qty: number; max_qty: number; lead_days: number;
  needs_quotation: boolean; scrap_item_id: number | null; scrap_per: number; scrap_out: number; shelf_id: number | null; active: boolean; on_hand: number; reserved: number; available: number;
}
const ITEM_COLS = `i.id, i.item_no, i.name, i.slang, i.unit, i.decimals, i.min_qty::float8 AS min_qty, i.max_qty::float8 AS max_qty, i.lead_days,
  i.needs_quotation, i.scrap_item_id, i.scrap_per::float8 AS scrap_per, i.scrap_out::float8 AS scrap_out, i.shelf_id, i.active, s.on_hand::float8 AS on_hand, s.reserved::float8 AS reserved, (s.on_hand - s.reserved)::float8 AS available`;

export async function itemById(c: Db, id: number, lock = false): Promise<Item> {
  if (lock) await c.query('SELECT 1 FROM st_stock WHERE item_id = $1 FOR UPDATE', [id]);
  const it = await one<Item>(c, `SELECT ${ITEM_COLS} FROM st_items i JOIN st_stock s ON s.item_id = i.id WHERE i.id = $1`, [id]);
  need(it, 'That item does not exist.', 404);
  return it!;
}

/** Quantity for this item: whole numbers unless the item is measured in parts. */
export function itemQty(it: { decimals: boolean; name: string }, v: unknown, what = 'Quantity', allowZero = false): number {
  const n = qty(v, what, allowZero);
  need(it.decimals || Number.isInteger(n), it.name + ' is counted in whole numbers.');
  return n;
}

/** Record one movement of stock. Returns the movement's id and the balance after it. */
export async function move(c: Db, who: Who, m: Move): Promise<{ id: number; balance: number }> {
  need(m.qty !== 0, 'The quantity cannot be zero.');
  await c.query('SELECT 1 FROM st_stock WHERE item_id = $1 FOR UPDATE', [m.itemId]);
  /* A count that finds less than is reserved: the reservations give way first
     (newest first), and show as shortages again. */
  if (m.qty < 0 && (m.kind === 'manual' || m.kind === 'audit')) {
    const s = await one<{ on_hand: number; reserved: number }>(c, 'SELECT on_hand::float8 AS on_hand, reserved::float8 AS reserved FROM st_stock WHERE item_id = $1', [m.itemId]);
    let over = Math.round((s!.reserved - (s!.on_hand + m.qty)) * 1000) / 1000;
    if (over > 0 && s!.on_hand + m.qty >= 0) {
      for (const r of await all<{ line_id: number; qty: number }>(c, 'SELECT line_id, qty::float8 AS qty FROM st_reservations WHERE item_id = $1 ORDER BY at DESC', [m.itemId])) {
        if (over <= 0) break;
        const take = Math.min(over, r.qty);
        if (take >= r.qty) await c.query('DELETE FROM st_reservations WHERE line_id = $1', [r.line_id]);
        else await c.query('UPDATE st_reservations SET qty = qty - $2 WHERE line_id = $1', [r.line_id, take]);
        over = Math.round((over - take) * 1000) / 1000;
      }
    }
  }
  const r = await one<{ id: string; balance: number }>(c,
    `INSERT INTO st_movements(item_id, kind, qty, ref, ref_type, ref_id, section_id, person_id, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, balance::float8 AS balance`,
    [m.itemId, m.kind, m.qty, m.ref || '', m.refType || '', m.refId ?? null, m.sectionId ?? null, who.id, m.reason || null]);
  if (m.qty > 0) await fillShortages(c, m.itemId);
  return { id: Number(r!.id), balance: r!.balance };
}

/* ------------------------------------------------------- reservations -- */

/**
 * Bring one red-slip line's reservation to what it should be: as much of what
 * is still to be given as the unreserved stock allows. Returns what is short.
 */
export async function reserveLine(c: Db, lineId: number): Promise<number> {
  const l = await one<{ item_id: number | null; want: number; live: boolean }>(c,
    `SELECT l.item_id, GREATEST(l.qty - l.issued, 0)::float8 AS want,
            (i.slip = 'red' AND i.status = 'open' AND l.status = 'open' AND l.item_id IS NOT NULL) AS live
       FROM st_indent_lines l JOIN st_indents i ON i.id = l.indent_id WHERE l.id = $1`, [lineId]);
  if (!l) return 0;
  const cur = await one<{ item_id: number; qty: number }>(c, 'SELECT item_id, qty::float8 AS qty FROM st_reservations WHERE line_id = $1', [lineId]);
  if (cur && (!l.live || cur.item_id !== l.item_id || l.want <= 0)) await c.query('DELETE FROM st_reservations WHERE line_id = $1', [lineId]);
  if (!l.live || l.want <= 0) return 0;
  await c.query('SELECT 1 FROM st_stock WHERE item_id = $1 FOR UPDATE', [l.item_id]);
  const have = cur && cur.item_id === l.item_id ? cur.qty : 0;
  const s = await one<{ free: number }>(c, 'SELECT (on_hand - reserved)::float8 AS free FROM st_stock WHERE item_id = $1', [l.item_id]);
  const target = Math.round(Math.min(l.want, have + Math.max(s!.free, 0)) * 1000) / 1000;
  if (target <= 0) { if (have > 0) await c.query('DELETE FROM st_reservations WHERE line_id = $1', [lineId]); }
  else if (target !== have) {
    await c.query(`INSERT INTO st_reservations(line_id, item_id, qty) VALUES ($1,$2,$3)
      ON CONFLICT (line_id) DO UPDATE SET qty = EXCLUDED.qty, item_id = EXCLUDED.item_id`, [lineId, l.item_id, target]);
  }
  return Math.round((l.want - target) * 1000) / 1000;
}

/** New stock arrived: red slips still short of this item get it first, oldest first. */
export async function fillShortages(c: Db, itemId: number): Promise<void> {
  const lines = await all<{ id: number }>(c,
    `SELECT l.id FROM st_indent_lines l JOIN st_indents i ON i.id = l.indent_id
      WHERE l.item_id = $1 AND i.slip = 'red' AND i.status = 'open' AND l.status = 'open' AND l.qty > l.issued
      ORDER BY i.created_at, l.id`, [itemId]);
  for (const l of lines) await reserveLine(c, l.id);
}

/* -------------------------------------------------------------- items -- */

export function seesStock(who: Who): boolean {
  return may(who, 'store') || may(who, 'store_manager') || may(who, 'purchase') || may(who, 'maintenance') || may(who, 'indent');
}

/** Search by item number, name or slang name. Stock figures only for those who may see them. */
export async function searchItems(c: Db, who: Who, q: { q?: string; low?: boolean; all?: boolean; limit?: number }): Promise<any[]> {
  const words = text(q.q, 80).toLowerCase().split(' ').filter(Boolean);
  const where: string[] = [], params: unknown[] = [];
  if (!q.all) where.push('i.active');
  for (const w of words) { params.push('%' + w.replace(/[%_\\]/g, '\\$&') + '%'); where.push(`(lower(i.item_no) LIKE $${params.length} OR lower(i.name) LIKE $${params.length} OR lower(i.slang) LIKE $${params.length})`); }
  if (q.low) where.push('i.min_qty > 0 AND (s.on_hand - s.reserved) < i.min_qty');
  params.push(Math.min(Math.max(Number(q.limit) || 60, 1), 2000));
  const rows = await all<any>(c,
    `SELECT ${ITEM_COLS}, sh.code AS shelf, sc.name AS scrap_name, sc.unit AS scrap_unit FROM st_items i JOIN st_stock s ON s.item_id = i.id
       LEFT JOIN st_shelves sh ON sh.id = i.shelf_id LEFT JOIN st_scrap_items sc ON sc.id = i.scrap_item_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY i.name LIMIT $${params.length}`, params);
  if (!seesStock(who)) for (const r of rows) { delete r.on_hand; delete r.reserved; delete r.available; delete r.min_qty; delete r.max_qty; }
  return rows;
}

interface ItemInput {
  item_no?: unknown; name?: unknown; slang?: unknown; unit?: unknown; decimals?: unknown; min_qty?: unknown; max_qty?: unknown; lead_days?: unknown;
  needs_quotation?: unknown; scrap_item_id?: unknown; scrap_per?: unknown; scrap_out?: unknown; shelf_id?: unknown;
}
function itemFields(b: ItemInput, who: Who, creating: boolean): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  if (creating || b.item_no !== undefined) { f.item_no = text(b.item_no, 40); need(f.item_no, 'Give the item a number.'); }
  if (creating || b.name !== undefined) { f.name = text(b.name, 120); need(f.name, 'Give the item a name.'); }
  if (b.slang !== undefined) f.slang = text(b.slang, 120);
  if (b.unit !== undefined) f.unit = text(b.unit, 12) || 'pcs';
  if (b.decimals !== undefined) f.decimals = !!b.decimals;
  if (b.min_qty !== undefined) f.min_qty = qty(b.min_qty || 0, 'Minimum quantity', true);
  if (b.max_qty !== undefined) f.max_qty = qty(b.max_qty || 0, 'Maximum quantity', true);
  if (b.lead_days !== undefined) { const d = Math.round(num(b.lead_days)); need(d >= 0 && d <= 3650, 'Lead time is a number of days.'); f.lead_days = d; }
  if (b.shelf_id !== undefined) f.shelf_id = b.shelf_id ? Number(b.shelf_id) : null;
  /* Whether a purchase needs an approved quotation, and what scrap an item leaves: an administrator's call. */
  if (who.control || who.admin) {
    if (b.needs_quotation !== undefined) f.needs_quotation = !!b.needs_quotation;
    if (b.scrap_item_id !== undefined) f.scrap_item_id = b.scrap_item_id ? Number(b.scrap_item_id) : null;
    /* Its measure: every `scrap_per` of the item given out leaves `scrap_out` of the scrap. */
    if (b.scrap_per !== undefined) f.scrap_per = qty(b.scrap_per, 'How much of the item');
    if (b.scrap_out !== undefined) f.scrap_out = qty(b.scrap_out, 'How much scrap it leaves');
  }
  if (f.min_qty !== undefined && f.max_qty !== undefined && (f.max_qty as number) > 0) need((f.max_qty as number) >= (f.min_qty as number), 'The maximum cannot be below the minimum.');
  return f;
}

export async function createItem(c: Db, who: Who, b: ItemInput): Promise<Item> {
  const f = itemFields(b, who, true);
  need(!(await one(c, 'SELECT 1 FROM st_items WHERE lower(item_no) = lower($1)', [f.item_no])), 'Item number ' + f.item_no + ' is already in use.', 409);
  const keys = Object.keys(f);
  const r = await one<{ id: number }>(c,
    `INSERT INTO st_items(${keys.join(', ')}, barcode, created_by) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(', ')}, $${keys.length + 1}, $${keys.length + 2}) RETURNING id`,
    [...keys.map((k) => f[k]), code('LQI'), who.id]);
  await log(c, who, 'item.create', 'item', r!.id, String(f.item_no), undefined, f);
  return itemById(c, r!.id);
}

export async function updateItem(c: Db, who: Who, id: number, b: ItemInput): Promise<Item> {
  const before = await one<any>(c, 'SELECT * FROM st_items WHERE id = $1 FOR UPDATE', [id]);
  need(before, 'That item does not exist.', 404);
  const f = itemFields(b, who, false);
  if (f.item_no !== undefined && String(f.item_no).toLowerCase() !== String(before.item_no).toLowerCase()) {
    need(!(await one(c, 'SELECT 1 FROM st_items WHERE lower(item_no) = lower($1)', [f.item_no])), 'Item number ' + f.item_no + ' is already in use.', 409);
  }
  const min = f.min_qty !== undefined ? (f.min_qty as number) : num(before.min_qty), max = f.max_qty !== undefined ? (f.max_qty as number) : num(before.max_qty);
  need(!(max > 0) || max >= min, 'The maximum cannot be below the minimum.');
  const changed = Object.keys(f).filter((k) => String(f[k] ?? '') !== String((['min_qty', 'max_qty', 'scrap_per', 'scrap_out'].includes(k) ? num(before[k]) : before[k]) ?? ''));
  if (changed.length) {
    await c.query(`UPDATE st_items SET ${changed.map((k, i) => k + ' = $' + (i + 2)).join(', ')} WHERE id = $1`, [id, ...changed.map((k) => f[k])]);
    await log(c, who, 'item.update', 'item', id, before.item_no,
      Object.fromEntries(changed.map((k) => [k, before[k]])), Object.fromEntries(changed.map((k) => [k, f[k]])));
  }
  return itemById(c, id);
}

/** Take an item out of use. Never removed: it stays on every record that names it. */
export async function cancelItem(c: Db, who: Who, id: number, reason: unknown, restore = false): Promise<Item> {
  const it = await itemById(c, id, true);
  if (restore) {
    await c.query('UPDATE st_items SET active = true, cancel_reason = NULL WHERE id = $1', [id]);
    await log(c, who, 'item.restore', 'item', id, it.item_no);
    return itemById(c, id);
  }
  const why = text(reason, 300);
  need(why, 'Say why this item is being taken out of use.');
  need(it.on_hand === 0, 'This item still has stock. Bring it to zero first.', 409);
  await c.query('UPDATE st_items SET active = false, cancel_reason = $2 WHERE id = $1', [id, why]);
  await log(c, who, 'item.cancel', 'item', id, it.item_no, undefined, undefined, why);
  return itemById(c, id);
}

/** The stock an item starts with, once, before anything else has moved it. */
export async function openingStock(c: Db, who: Who, id: number, q: unknown): Promise<Item> {
  const it = await itemById(c, id, true);
  need(!(await one(c, 'SELECT 1 FROM st_movements WHERE item_id = $1 LIMIT 1', [id])), 'This item already has movements. Use an adjustment instead.', 409);
  const n = itemQty(it, q, 'Opening stock');
  const m = await move(c, who, { itemId: id, kind: 'opening', qty: n, ref: it.item_no, refType: 'item', refId: id });
  await log(c, who, 'stock.opening', 'item', id, it.item_no, { on_hand: 0 }, { on_hand: m.balance });
  return itemById(c, id);
}

/** A manual addition or subtraction, with its reason. The top level hears of it at once. */
export async function adjustStock(c: Db, who: Who, id: number, delta: unknown, reason: unknown): Promise<Item> {
  const it = await itemById(c, id, true);
  const d = Math.round(Number(delta) * 1000) / 1000;
  need(isFinite(d) && d !== 0, 'Type how much to add or take away.');
  need(it.decimals || Number.isInteger(d), it.name + ' is counted in whole numbers.');
  const why = text(reason, 300);
  need(why.length >= 3, 'A reason is needed for every adjustment.');
  need(it.on_hand + d >= 0, 'That would take ' + it.name + ' below zero (it has ' + it.on_hand + ').', 409);
  const ref = await nextCode(c, 'ADJ');
  const m = await move(c, who, { itemId: id, kind: 'manual', qty: d, ref, refType: 'adjust', reason: why });
  await log(c, who, 'stock.adjust', 'item', id, ref, { on_hand: it.on_hand }, { on_hand: m.balance }, why);
  const line = `${it.item_no} ${it.name}: ${d > 0 ? '+' : ''}${d} ${it.unit} (${it.on_hand} → ${m.balance}) by ${who.name}. Reason: ${why}`;
  await notify(c, (await controlIds(c)).filter((x) => x !== who.id), 'Manual stock adjustment ' + ref, line, '#/items/' + id);
  return itemById(c, id);
}

export async function ledger(c: Db, id: number, limit = 200): Promise<any[]> {
  return all(c,
    `SELECT m.id, m.kind, m.qty::float8 AS qty, m.balance::float8 AS balance, m.ref, m.reason, m.at, p.name AS by, sc.name AS section
       FROM st_movements m JOIN st_people p ON p.id = m.person_id LEFT JOIN st_sections sc ON sc.id = m.section_id
      WHERE m.item_id = $1 ORDER BY m.id DESC LIMIT $2`, [id, limit]);
}

/** Many items at once, from a list (pasted from a spreadsheet). Each row is checked; nothing is saved if one is wrong. */
export async function importItems(c: Db, who: Who, rows: unknown): Promise<{ created: number; opening: number }> {
  need(Array.isArray(rows) && rows.length > 0, 'There is nothing to import.');
  need((rows as any[]).length <= 5000, 'That is too many rows for one import.');
  let created = 0, opening = 0;
  const seen = new Set<string>();
  for (const [i, raw] of (rows as any[]).entries()) {
    const at = 'Row ' + (i + 1) + ': ';
    try {
      const key = text(raw.item_no, 40).toLowerCase();
      need(!seen.has(key), 'item number ' + raw.item_no + ' appears twice.');
      seen.add(key);
      const it = await createItem(c, who, raw);
      created++;
      if (raw.opening !== undefined && raw.opening !== '' && Number(raw.opening) > 0) { await openingStock(c, who, it.id, raw.opening); opening++; }
    } catch (e: any) {
      if (e instanceof StockError) throw new StockError(e.status, at + e.message);
      throw e;
    }
  }
  return { created, opening };
}

/* ------------------------------------------------- shelves, sections -- */

export async function saveShelf(c: Db, who: Who, b: { id?: unknown; code?: unknown; name?: unknown; active?: unknown }): Promise<any> {
  const codeText = text(b.code, 30), name = text(b.name, 80);
  if (b.id) {
    const old = await one<any>(c, 'SELECT * FROM st_shelves WHERE id = $1 FOR UPDATE', [Number(b.id)]);
    need(old, 'That shelf does not exist.', 404);
    const neu = { code: codeText || old.code, name: b.name === undefined ? old.name : name, active: b.active === undefined ? old.active : !!b.active };
    await c.query('UPDATE st_shelves SET code = $2, name = $3, active = $4 WHERE id = $1', [old.id, neu.code, neu.name, neu.active]);
    await log(c, who, 'shelf.update', 'shelf', old.id, neu.code, { code: old.code, name: old.name, active: old.active }, neu);
    return { id: old.id, ...neu };
  }
  need(codeText, 'Give the shelf a code, such as A-03.');
  const r = await one<{ id: number }>(c, 'INSERT INTO st_shelves(code, name, barcode) VALUES ($1,$2,$3) RETURNING id', [codeText, name, code('LQS')]);
  await log(c, who, 'shelf.create', 'shelf', r!.id, codeText, undefined, { code: codeText, name });
  return { id: r!.id, code: codeText, name, active: true };
}

export async function saveSection(c: Db, who: Who, b: { id?: unknown; name?: unknown; active?: unknown }): Promise<any> {
  const name = text(b.name, 60);
  if (b.id) {
    const old = await one<any>(c, 'SELECT * FROM st_sections WHERE id = $1 FOR UPDATE', [Number(b.id)]);
    need(old, 'That section does not exist.', 404);
    const neu = { name: name || old.name, active: b.active === undefined ? old.active : !!b.active };
    await c.query('UPDATE st_sections SET name = $2, active = $3 WHERE id = $1', [old.id, neu.name, neu.active]);
    await log(c, who, 'section.update', 'section', old.id, neu.name, { name: old.name, active: old.active }, neu);
    return { id: old.id, ...neu };
  }
  need(name, 'Give the section a name.');
  const r = await one<{ id: number }>(c, 'INSERT INTO st_sections(name) VALUES ($1) RETURNING id', [name]);
  await log(c, who, 'section.create', 'section', r!.id, name, undefined, { name });
  return { id: r!.id, name, active: true };
}

/** What a scanned code is: an item, or a shelf with the items kept on it. Null when it is neither. */
export async function scanCode(c: Db, scanned: unknown): Promise<{ type: 'item'; item: any } | { type: 'shelf'; shelf: any; items: any[] } | null> {
  const s = text(scanned, 80).toUpperCase();          // a scanner with Caps Lock on sends small letters
  if (!s) return null;
  const it = await one<{ id: number }>(c, 'SELECT id FROM st_items WHERE barcode = $1', [s]);
  if (it) return { type: 'item', item: await itemById(c, it.id) };
  const sh = await one<any>(c, 'SELECT id, code, name FROM st_shelves WHERE barcode = $1 AND active', [s]);
  if (!sh) return null;
  const items = await all(c, `SELECT ${ITEM_COLS} FROM st_items i JOIN st_stock s ON s.item_id = i.id WHERE i.shelf_id = $1 AND i.active ORDER BY i.name`, [sh.id]);
  return { type: 'shelf', shelf: sh, items };
}

/** What the labels print: only for those who print them. */
export async function labels(c: Db, kind: 'items' | 'shelves', ids: number[]): Promise<any[]> {
  if (kind === 'shelves') return all(c, 'SELECT id, code AS no, name, barcode FROM st_shelves WHERE active AND ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY code', [ids.length ? ids : null]);
  return all(c, 'SELECT id, item_no AS no, name, slang, barcode FROM st_items WHERE active AND ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY item_no', [ids.length ? ids : null]);
}
