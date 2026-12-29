/**
 * Corrections: putting right an entry that was already made.
 *
 * The Store never let a recorded movement, issue, return, receipt, price or
 * scrap sale be changed. The top administrators may now correct one from the
 * Store workbook in Raw data (sheets.ts). A correction is one edit in one
 * place, and everything that hangs on the figure follows in the same
 * transaction:
 *
 *   a quantity   the movement, the stock, the running balance of every later
 *                movement of that item, the scrap it left, and the record it
 *                belongs to (the issue and its indent line, the return, the
 *                receipt line and its order line)
 *   a rate       the order line and the price history
 *   a scrap sale its quantity in the yard
 *
 * What still holds: nothing is removed; stock may not go below zero at any
 * point of its history, nor below what is held for breakdowns; and every
 * correction is written to the log (which cannot be corrected) with who made
 * it and what the figure was before.
 */
import { type Db, type Who, StockError, need, one, all, text, log } from './core.js';
import { reserveLine, fillShortages } from './stock.js';
import { settleOrder } from './purchase.js';

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const WHY = 'Corrected in Raw data (the Store workbook)';

async function begin(c: Db, who: Who): Promise<void> {
  need(who.control, 'This account may not correct entries.', 403);
  /* For this transaction only, the database lets the corrected rows be updated (migration 015). */
  await c.query(`SET LOCAL st.correcting = 'on'`);
}

/** A movement's quantity, as it is kept: below zero for what went out. */
async function setQty(c: Db, who: Who, movementId: number, to: number): Promise<void> {
  await begin(c, who);
  const m = await one<any>(c,
    `SELECT m.id, m.item_id, m.kind, m.qty::float8 AS qty, m.ref, i.name, i.item_no, i.unit, i.decimals
       FROM st_movements m JOIN st_items i ON i.id = m.item_id WHERE m.id = $1 FOR UPDATE OF m`, [movementId]);
  need(m, 'That entry does not exist.', 404);
  const n = r3(to);
  need(isFinite(n) && n !== 0, 'The quantity must be a number other than zero.');
  need(m.decimals || Number.isInteger(n), m.name + ' is counted in whole ' + m.unit + '.');
  need(m.kind !== 'issue' || n < 0, 'An issue takes stock out: its quantity is below zero.');
  need(!['return', 'receipt', 'opening'].includes(m.kind) || n > 0, 'This entry brings stock in: its quantity is above zero.');
  if (n === m.qty) return;
  const d = r3(n - m.qty);
  const st = (await one<{ on_hand: number; reserved: number }>(c, 'SELECT on_hand::float8 AS on_hand, reserved::float8 AS reserved FROM st_stock WHERE item_id = $1 FOR UPDATE', [m.item_id]))!;
  need(st.on_hand + d >= 0, 'That would take ' + m.name + ' below zero (it has ' + st.on_hand + ').', 409);
  need(st.on_hand + d >= st.reserved || d > 0, 'That would leave less ' + m.name + ' than is held for breakdowns (' + st.reserved + ').', 409);

  /* The record the movement belongs to follows it. */
  if (m.kind === 'issue') {
    const x = await one<any>(c, 'SELECT * FROM st_issues WHERE movement_id = $1 FOR UPDATE', [m.id]);
    if (x) {
      const l = (await one<any>(c, 'SELECT l.*, i.status AS indent_status FROM st_indent_lines l JOIN st_indents i ON i.id = l.indent_id WHERE l.id = $1 FOR UPDATE OF l', [x.line_id]))!;
      const given = r3(-n), issued = r3(Number(l.issued) - Number(x.qty) + given);
      need(issued >= Number(l.returned), 'That is less than was already returned on this line (' + Number(l.returned) + ').', 409);
      /* What reached the raiser was confirmed against the old figure: a full confirmation follows the new one. */
      await c.query(`UPDATE st_issues SET qty = $2::numeric, got_qty = CASE WHEN confirmed_at IS NULL THEN got_qty WHEN got_qty >= qty THEN $2::numeric ELSE LEAST(got_qty, $2::numeric) END WHERE id = $1`, [x.id, given]);
      /* The line: more given than it asked raises what it asks; on an indent no longer open, it asks what was given. */
      const open = l.indent_status === 'open';
      const qty = issued > Number(l.qty) || !open ? issued : Number(l.qty);
      await c.query(`UPDATE st_indent_lines SET issued = $2, qty = $3, status = $4 WHERE id = $1`, [l.id, issued, qty, issued >= qty ? 'done' : 'open']);
      if (open) await reserveLine(c, l.id);
    }
  } else if (m.kind === 'return') {
    const x = await one<any>(c, 'SELECT * FROM st_returns WHERE movement_id = $1 FOR UPDATE', [m.id]);
    if (x) {
      const l = (await one<any>(c, 'SELECT * FROM st_indent_lines WHERE id = $1 FOR UPDATE', [x.line_id]))!;
      const returned = r3(Number(l.returned) - Number(x.qty) + n);
      need(returned <= Number(l.issued), 'That is more than was given on this line (' + Number(l.issued) + ').', 409);
      await c.query('UPDATE st_returns SET qty = $2 WHERE id = $1', [x.id, n]);
      await c.query('UPDATE st_indent_lines SET returned = $2 WHERE id = $1', [l.id, returned]);
    }
  } else if (m.kind === 'receipt') {
    const x = await one<any>(c, 'SELECT * FROM st_receipt_lines WHERE movement_id = $1 FOR UPDATE', [m.id]);
    if (x) {
      const ol = (await one<any>(c, 'SELECT * FROM st_order_lines WHERE id = $1 FOR UPDATE', [x.order_line_id]))!;
      const received = r3(Number(ol.received) - Number(x.qty) + n), sent = Number(ol.revised_qty) || 0;
      need(received <= sent, 'That is more than was sent on the order (' + sent + ').', 409);
      await c.query('UPDATE st_receipt_lines SET qty = $2 WHERE id = $1', [x.id, n]);
      await c.query(`UPDATE st_order_lines SET received = $2::numeric, status = CASE WHEN status = 'cancelled' THEN status WHEN $2::numeric >= $3::numeric THEN 'received' ELSE 'open' END WHERE id = $1`, [ol.id, received, sent]);
      const o = (await one<{ status: string }>(c, 'SELECT status FROM st_orders WHERE id = $1 FOR UPDATE', [ol.order_id]))!;
      if (received < sent && o.status === 'received') await c.query(`UPDATE st_orders SET status = 'dispatched' WHERE id = $1`, [ol.order_id]);
      else await settleOrder(c, ol.order_id);
    }
  }

  /* The movement itself: the stock moves with it (the database does that), and the scrap it left keeps its measure. */
  await c.query(`UPDATE st_movements SET qty = $2::numeric, scrap_qty = CASE WHEN scrap_qty IS NULL THEN NULL ELSE round(scrap_qty * $2::numeric / qty, 3) END WHERE id = $1`, [m.id, n]);
  /* No point of the item's history may show less than nothing; then every later balance is written afresh. */
  const low = await one<any>(c,
    `SELECT x.run::float8 AS run, x.at FROM (SELECT id, at, sum(qty) OVER (ORDER BY id) AS run FROM st_movements WHERE item_id = $1) x WHERE x.run < 0 ORDER BY x.id LIMIT 1`, [m.item_id]);
  if (low) throw new StockError(409, 'That would have left ' + m.name + ' at ' + low.run + ' on ' + new Date(low.at).toLocaleDateString('en-GB') + ': stock cannot have been below zero.');
  await c.query(
    `UPDATE st_movements m SET balance = x.run FROM (SELECT id, sum(qty) OVER (ORDER BY id) AS run FROM st_movements WHERE item_id = $1) x
      WHERE m.id = x.id AND m.balance IS DISTINCT FROM x.run`, [m.item_id]);
  await log(c, who, 'correction.quantity', 'movement', m.id, m.ref || m.item_no, { kind: m.kind, item: m.item_no, qty: m.qty }, { qty: n }, WHY);
  /* More stock than before may be what a waiting breakdown needed. */
  if (d > 0) await fillShortages(c, m.item_id);
}

/** A stock movement: its quantity, as it is kept (below zero for what went out), and its reason. */
export async function correctMovement(c: Db, who: Who, id: number, p: { qty?: number; reason?: string }): Promise<void> {
  if (p.qty !== undefined) await setQty(c, who, id, p.qty);
  if (p.reason !== undefined) {
    await begin(c, who);
    const m = await one<any>(c, 'SELECT id, kind, ref, reason FROM st_movements WHERE id = $1 FOR UPDATE', [id]);
    need(m, 'That entry does not exist.', 404);
    const reason = text(p.reason, 300);
    need(reason || !['manual', 'return'].includes(m.kind), 'This entry needs a reason.');
    if (reason !== (m.reason || '')) {
      await c.query('UPDATE st_movements SET reason = $2 WHERE id = $1', [id, reason || null]);
      await log(c, who, 'correction.reason', 'movement', id, m.ref || '', { reason: m.reason }, { reason }, WHY);
    }
  }
}
const movementOf = async (c: Db, table: string, id: number): Promise<number> => {
  const x = await one<{ movement_id: number }>(c, `SELECT movement_id FROM ${table} WHERE id = $1`, [id]);
  need(x, 'That entry does not exist.', 404);
  return Number(x!.movement_id);
};
/** What was given on an issue. */
export async function correctIssue(c: Db, who: Who, id: number, qty: number): Promise<void> {
  need(qty > 0, 'The quantity given must be more than zero.');
  await setQty(c, who, await movementOf(c, 'st_issues', id), -qty);
}
/** What was taken back on a return. */
export async function correctReturn(c: Db, who: Who, id: number, qty: number): Promise<void> {
  need(qty > 0, 'The quantity returned must be more than zero.');
  await setQty(c, who, await movementOf(c, 'st_returns', id), qty);
}
/** What was received on one line of a receipt. */
export async function correctReceiptLine(c: Db, who: Who, id: number, qty: number): Promise<void> {
  need(qty > 0, 'The quantity received must be more than zero.');
  await setQty(c, who, await movementOf(c, 'st_receipt_lines', id), qty);
}

/** The rate an order's item was bought at: the order line and the price history. */
export async function correctRate(c: Db, who: Who, orderLineId: number, rate: number): Promise<void> {
  await begin(c, who);
  need(isFinite(rate) && rate >= 0 && rate < 1e10, 'The rate is not a number.');
  const l = await one<any>(c,
    `SELECT l.id, l.item_id, l.order_id, l.rate::float8 AS rate, o.code, o.status FROM st_order_lines l JOIN st_orders o ON o.id = l.order_id WHERE l.id = $1 FOR UPDATE OF l`, [orderLineId]);
  need(l, 'That order line does not exist.', 404);
  need(['approved', 'dispatched', 'received'].includes(l.status), 'This order has no rate yet: it is set when the order is approved.', 409);
  const to = Math.round(rate * 100) / 100;
  if (to === l.rate) return;
  await c.query('UPDATE st_order_lines SET rate = $2 WHERE id = $1', [l.id, to]);
  await c.query('UPDATE st_prices SET rate = $3 WHERE order_id = $1 AND item_id = $2', [l.order_id, l.item_id, to]);
  await log(c, who, 'correction.rate', 'order', l.order_id, l.code, { rate: l.rate }, { rate: to }, WHY);
}

/** A scrap sale: who bought, how much, at what rate. The yard follows the quantity. */
export async function correctScrapSale(c: Db, who: Who, id: number, p: { buyer?: string; qty?: number; rate?: number }): Promise<void> {
  await begin(c, who);
  const s = await one<any>(c,
    `SELECT x.id, x.code, x.scrap_item_id, x.buyer, x.qty::float8 AS qty, x.rate::float8 AS rate, x.move_id, i.name, i.unit FROM st_scrap_sales x JOIN st_scrap_items i ON i.id = x.scrap_item_id WHERE x.id = $1 FOR UPDATE OF x`, [id]);
  need(s, 'That sale does not exist.', 404);
  const to = { buyer: p.buyer === undefined ? s.buyer : text(p.buyer, 120), qty: p.qty === undefined ? s.qty : r3(p.qty), rate: p.rate === undefined ? s.rate : Math.round(p.rate * 100) / 100 };
  need(to.buyer, 'Type the buyer\'s name.');
  need(isFinite(to.qty) && to.qty > 0, 'The quantity sold must be more than zero.');
  need(isFinite(to.rate) && to.rate >= 0, 'The rate is not a number.');
  if (to.buyer === s.buyer && to.qty === s.qty && to.rate === s.rate) return;
  if (to.qty !== s.qty) {
    const e = (await one<{ expected: number }>(c, 'SELECT expected::float8 AS expected FROM st_scrap_expected WHERE scrap_item_id = $1', [s.scrap_item_id]))!;
    need(e.expected + s.qty - to.qty >= 0, 'That is more ' + s.name + ' than there was to sell (' + r3(e.expected + s.qty) + ' ' + s.unit + ').', 409);
    await c.query('UPDATE st_scrap_moves SET qty = $2 WHERE id = $1', [s.move_id, -to.qty]);
  }
  await c.query('UPDATE st_scrap_sales SET buyer = $2, qty = $3, rate = $4 WHERE id = $1', [id, to.buyer, to.qty, to.rate]);
  await log(c, who, 'correction.scrap_sale', 'scrap_sale', id, s.code, { buyer: s.buyer, qty: s.qty, rate: s.rate }, to, WHY);
}

/** What the guard wrote on a gate entry: the invoice number and the vehicle. */
export async function correctGate(c: Db, who: Who, gateId: number, p: { invoice_no?: string; vehicle_no?: string }): Promise<void> {
  await begin(c, who);
  const g = await one<any>(c, 'SELECT f.gate_id, f.invoice_no, f.vehicle_no, e.code FROM st_gate_figures f JOIN st_gate_entries e ON e.id = f.gate_id WHERE f.gate_id = $1 FOR UPDATE OF f', [gateId]);
  need(g, 'That gate entry does not exist.', 404);
  const to = { invoice_no: p.invoice_no === undefined ? g.invoice_no : text(p.invoice_no, 60), vehicle_no: p.vehicle_no === undefined ? g.vehicle_no : text(p.vehicle_no, 30).toUpperCase() };
  if (to.invoice_no === g.invoice_no && to.vehicle_no === g.vehicle_no) return;
  await c.query('UPDATE st_gate_figures SET invoice_no = $2, vehicle_no = $3 WHERE gate_id = $1', [gateId, to.invoice_no, to.vehicle_no]);
  if (to.invoice_no) await c.query('UPDATE st_gate_entries SET no_invoice = false WHERE id = $1 AND no_invoice', [gateId]);
  await log(c, who, 'correction.gate', 'gate', gateId, g.code, { invoice_no: g.invoice_no, vehicle_no: g.vehicle_no }, to, WHY);
}
void all;
