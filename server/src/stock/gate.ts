/**
 * The guard's gate register, and the store's receiving against it.
 *
 * A blind check: the guard writes down dealer, material and quantity as the
 * delivery comes in. The store person later receives the same delivery
 * against its gate pass number without ever seeing those figures: nothing in
 * this file that a store person can reach returns them. The two are compared
 * here, and any difference is raised.
 */
import { type Db, type Who, need, one, all, qty, text, log, notify, peopleWith, must, nextCode, separate, flag, settings } from './core.js';
import { itemById, itemQty, move } from './stock.js';
import { refreshListLine, settleOrder } from './purchase.js';

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/* -------------------------------------------------------------- guard -- */

export async function gateIn(c: Db, who: Who, b: any): Promise<{ id: number; code: string }> {
  must(who, 'guard');
  const kind = b.kind === 'other' ? 'other' : 'store';
  const note = text(b.note, 300);
  need(kind === 'store' || note, 'Say what came in.');
  const invoice = text(b.invoice_no, 40);
  const noInvoice = !!b.no_invoice;
  need(!(noInvoice && invoice), 'Either type the invoice number, or mark that it came without an invoice.');
  let vendorId: number | null = null, dealer = '';
  if (b.vendor_id) {
    const v = await one<{ id: number }>(c, 'SELECT id FROM st_vendors WHERE id = $1', [Number(b.vendor_id)]);
    need(v, 'Choose the dealer from the list, or type the name.');
    vendorId = v!.id;
  } else {
    dealer = text(b.dealer, 120);
    need(dealer, 'Choose the dealer, or type the name.');
  }
  const lines = Array.isArray(b.lines) ? b.lines : [];
  need(lines.length > 0, 'Add the material that came in.');
  need(lines.length <= 60, 'That is too many lines for one delivery.');
  const code = await nextCode(c, 'GP');
  const g = await one<{ id: number }>(c, 'INSERT INTO st_gate_entries(code, guard_id, kind, note, no_invoice) VALUES ($1,$2,$3,$4,$5) RETURNING id', [code, who.id, kind, note, noInvoice]);
  await c.query('INSERT INTO st_gate_figures(gate_id, invoice_no, vendor_id, dealer_text, vehicle_no) VALUES ($1,$2,$3,$4,$5)', [g!.id, invoice, vendorId, dealer, text(b.vehicle_no, 20).toUpperCase()]);
  for (const l of lines) {
    if (l.item_id) {
      const it = await itemById(c, Number(l.item_id));
      await c.query('INSERT INTO st_gate_lines(gate_id, item_id, qty) VALUES ($1,$2,$3)', [g!.id, it.id, itemQty(it, l.qty)]);
    } else {
      const m = text(l.material, 160);
      need(m, 'Pick the material, or type what it is.');
      await c.query('INSERT INTO st_gate_lines(gate_id, material_text, qty) VALUES ($1,$2,$3)', [g!.id, m, qty(l.qty)]);
    }
  }
  /* The log says that an entry was made, not what was in it: the log is read by more people than the figures are. */
  await log(c, who, 'gate.in', 'gate', g!.id, code, undefined, { kind, no_invoice: noInvoice, lines: lines.length });
  if (kind === 'store') {
    await notify(c, await peopleWith(c, 'store'), 'Delivery at the gate: ' + code, noInvoice ? 'It came without an invoice. Collect the invoice.' : 'Receive it against this gate pass.', '#/receive');
  }
  return { id: g!.id, code };
}

/** The invoice number, filled in later by the guard who made the entry. */
export async function gateInvoice(c: Db, who: Who, id: number, invoiceNo: unknown): Promise<void> {
  must(who, 'guard');
  const g = await one<any>(c, 'SELECT * FROM st_gate_entries WHERE id = $1 FOR UPDATE', [id]);
  need(g, 'That gate entry does not exist.', 404);
  need(g.guard_id === who.id || who.control, 'Only the guard who made the entry can add its invoice number.', 403);
  const n = text(invoiceNo, 40);
  need(n, 'Type the invoice number.');
  const f = await one<{ invoice_no: string }>(c, 'SELECT invoice_no FROM st_gate_figures WHERE gate_id = $1 FOR UPDATE', [id]);
  need(!f!.invoice_no, 'The invoice number is already filled in.', 409);
  await c.query('UPDATE st_gate_figures SET invoice_no = $2 WHERE gate_id = $1', [id, n]);
  await c.query('UPDATE st_gate_entries SET no_invoice = false WHERE id = $1', [id]);
  await log(c, who, 'gate.invoice', 'gate', id, g.code);
  await settleGate(c, id);
}

/** A gate entry is done when it has been received against and its invoice is in. */
async function settleGate(c: Db, id: number): Promise<void> {
  await c.query(
    `UPDATE st_gate_entries g SET closed_at = now()
      WHERE g.id = $1 AND g.closed_at IS NULL AND (
        g.kind = 'other' OR (g.receipt_id IS NOT NULL AND (
          (SELECT f.invoice_no <> '' FROM st_gate_figures f WHERE f.gate_id = g.id)
          OR EXISTS (SELECT 1 FROM st_receipts r WHERE r.id = g.receipt_id AND r.invoice_file_id IS NOT NULL))))`, [id]);
}

/** The guard's own entries, with what they wrote. */
export async function gateMine(c: Db, who: Who): Promise<any[]> {
  must(who, 'guard');
  const rows = await all<any>(c,
    `SELECT g.id, g.code, g.at, g.kind, g.note, g.no_invoice, g.closed_at, (g.receipt_id IS NOT NULL) AS received,
            f.invoice_no, f.dealer_text, f.vehicle_no, v.name AS vendor
       FROM st_gate_entries g JOIN st_gate_figures f ON f.gate_id = g.id LEFT JOIN st_vendors v ON v.id = f.vendor_id
      WHERE ($1 OR g.guard_id = $2) ORDER BY g.id DESC LIMIT 100`, [who.control, who.id]);
  for (const g of rows) {
    g.lines = await all(c, `SELECT l.qty::float8 AS qty, l.material_text, i.name, i.unit FROM st_gate_lines l LEFT JOIN st_items i ON i.id = l.item_id WHERE l.gate_id = $1 ORDER BY l.id`, [g.id]);
  }
  return rows;
}

/* -------------------------------------------------------------- store -- */

/** Gate passes waiting to be received against: the number and the time, nothing else. */
export async function gateOpen(c: Db, who: Who): Promise<{ id: number; code: string; at: Date; no_invoice: boolean }[]> {
  must(who, 'store');
  return all(c, `SELECT id, code, at, no_invoice FROM st_gate_entries WHERE kind = 'store' AND receipt_id IS NULL ORDER BY id DESC LIMIT 60`);
}

/** Orders on their way, with what is still to come of each item. */
export async function receivable(c: Db, who: Who): Promise<any[]> {
  must(who, 'store');
  const rows = await all<any>(c,
    `SELECT o.id, o.code, v.name AS vendor, d.expected_on, d.hub, d.vehicle_no
       FROM st_orders o JOIN st_vendors v ON v.id = o.vendor_id JOIN st_dispatches d ON d.order_id = o.id WHERE o.status = 'dispatched' ORDER BY d.expected_on, o.id`);
  for (const o of rows) {
    o.lines = await all(c,
      `SELECT l.id, l.item_id, l.revised_qty::float8 AS revised_qty, l.received::float8 AS received, (l.revised_qty - l.received)::float8 AS balance,
              i.item_no, i.name, i.slang, i.unit, i.decimals
         FROM st_order_lines l JOIN st_items i ON i.id = l.item_id WHERE l.order_id = $1 AND l.status = 'open' ORDER BY l.id`, [o.id]);
  }
  return rows;
}

/**
 * Receive a delivery: each item ticked with the quantity that came (never
 * more than was sent), against a gate pass, with the invoice photo or the
 * date it is expected. What is received is what goes into stock.
 */
export async function receive(c: Db, who: Who, b: any): Promise<{ id: number; code: string; order_received: boolean }> {
  must(who, 'store');
  const o = await one<any>(c, 'SELECT * FROM st_orders WHERE id = $1 FOR UPDATE', [Number(b.order_id) || 0]);
  need(o, 'That order does not exist.', 404);
  need(o.status === 'dispatched', 'This order is not on its way.', 409);
  await separate(c, who, o.created_by, 'You placed this order, so someone else has to receive it.', o.code);

  let gate: any = null;
  if (b.gate_id) {
    gate = await one<any>(c, `SELECT * FROM st_gate_entries WHERE id = $1 AND kind = 'store' FOR UPDATE`, [Number(b.gate_id)]);
    need(gate, 'That gate pass does not exist.', 404);
    need(!gate.receipt_id, 'Gate pass ' + gate.code + ' was already received against.', 409);
  } else need(b.no_gate === true, 'Choose the gate pass this delivery came in on.');

  let fileId: string | null = null, expected: string | null = null;
  if (b.invoice_file) {
    const f = await one<{ id: string }>(c, `SELECT id FROM st_files WHERE id = $1 AND person_id = $2 AND kind = 'invoice' AND entity = ''`, [String(b.invoice_file), who.id]);
    need(f, 'The invoice photo did not upload. Take it again.');
    fileId = f!.id;
  } else {
    expected = String(b.invoice_expected || '');
    need(/^\d{4}-\d{2}-\d{2}$/.test(expected) && !isNaN(new Date(expected + 'T00:00:00').getTime()), 'Attach the invoice photo, or give the date the invoice is expected.');
  }

  const picks = (Array.isArray(b.lines) ? b.lines : []).filter((l: any) => l && l.qty !== '' && l.qty !== null && l.qty !== undefined && Number(l.qty) !== 0);
  need(picks.length > 0, 'Tick what came, and type how much.');
  const code = await nextCode(c, 'RC');
  const rc = await one<{ id: number }>(c,
    `INSERT INTO st_receipts(code, order_id, gate_id, received_by, invoice_file_id, invoice_expected, invoice_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [code, o.id, gate ? gate.id : null, who.id, fileId, expected, fileId ? new Date() : null]);
  if (fileId) await c.query(`UPDATE st_files SET entity = 'receipt', entity_id = $2 WHERE id = $1`, [fileId, String(rc!.id)]);
  const got: { item_id: number; name: string; unit: string; qty: number }[] = [];
  for (const p of picks) {
    const l = await one<any>(c, `SELECT * FROM st_order_lines WHERE id = $1 AND order_id = $2 FOR UPDATE`, [Number(p.order_line_id) || 0, o.id]);
    need(l && l.status === 'open', 'One of the ticked items is not open on this order.', 409);
    const it = await itemById(c, l.item_id, true);
    const n = itemQty(it, p.qty);
    const balance = r3(Number(l.revised_qty) - Number(l.received));
    need(n <= balance, 'Only ' + balance + ' ' + it.unit + ' of ' + it.name + ' was sent and is still to come.', 409);
    const m = await move(c, who, { itemId: it.id, kind: 'receipt', qty: n, ref: code, refType: 'receipt', refId: rc!.id });
    await c.query('INSERT INTO st_receipt_lines(receipt_id, order_line_id, item_id, qty, movement_id) VALUES ($1,$2,$3,$4,$5)', [rc!.id, l.id, it.id, n, m.id]);
    await c.query(`UPDATE st_order_lines SET received = received + $2, status = CASE WHEN received + $2 >= revised_qty THEN 'received' ELSE status END WHERE id = $1`, [l.id, n]);
    await refreshListLine(c, l.list_line_id);
    got.push({ item_id: it.id, name: it.name, unit: it.unit, qty: n });
  }
  const done = await settleOrder(c, o.id);
  await log(c, who, 'receipt', 'receipt', rc!.id, code, undefined,
    { order: o.code, gate_pass: gate ? gate.code : null, lines: got.map((g) => ({ item_id: g.item_id, qty: g.qty })), invoice: fileId ? 'attached' : 'expected ' + expected });

  if (gate) {
    await c.query('UPDATE st_gate_entries SET receipt_id = $2 WHERE id = $1', [gate.id, rc!.id]);
    await settleGate(c, gate.id);
    await compare(c, { id: rc!.id, code }, gate, o, got, who.name);
  } else {
    await flag(c, 'receipt_no_gate', code + ' (' + o.code + ') was received by ' + who.name + ' with no gate entry',
      { received: got, received_by: who.name }, 'receipt', rc!.id, code, 'nogate:' + rc!.id);
  }
  await notify(c, [o.created_by], o.code + ': delivery received (' + code + ')', done ? 'The order is complete.' : 'Part of it is still to come.', '#/orders/' + o.id, { telegram: false });
  return { id: rc!.id, code, order_received: done };
}

/** Guard against store: dealer, material, quantity. Any difference is raised with both sides. */
async function compare(c: Db, rc: { id: number; code: string }, gate: any, o: any, got: { item_id: number; name: string; unit: string; qty: number }[], receiver: string): Promise<void> {
  const f = await one<any>(c, `SELECT f.vendor_id, f.dealer_text, f.invoice_no, v.name AS vendor FROM st_gate_figures f LEFT JOIN st_vendors v ON v.id = f.vendor_id WHERE f.gate_id = $1`, [gate.id]);
  const ov = await one<{ name: string }>(c, 'SELECT name FROM st_vendors WHERE id = $1', [o.vendor_id]);
  const lines = await all<any>(c, `SELECT l.item_id, l.material_text, l.qty::float8 AS qty, i.name, i.unit FROM st_gate_lines l LEFT JOIN st_items i ON i.id = l.item_id WHERE l.gate_id = $1`, [gate.id]);
  const diffs: string[] = [];
  if (f.vendor_id) { if (f.vendor_id !== o.vendor_id) diffs.push('Dealer: guard wrote ' + f.vendor + ', the order is with ' + ov!.name); }
  else diffs.push('Dealer typed by the guard as "' + f.dealer_text + '" (order is with ' + ov!.name + '): check by eye');
  const atGate = new Map<number, number>(), inStore = new Map<number, number>(), names = new Map<number, string>();
  for (const l of lines) {
    if (l.item_id) { atGate.set(l.item_id, r3((atGate.get(l.item_id) || 0) + l.qty)); names.set(l.item_id, l.name + ' (' + l.unit + ')'); }
    else diffs.push('Material typed by the guard as "' + l.material_text + '" × ' + l.qty + ': check by eye');
  }
  for (const g of got) { inStore.set(g.item_id, r3((inStore.get(g.item_id) || 0) + g.qty)); names.set(g.item_id, g.name + ' (' + g.unit + ')'); }
  for (const id of new Set([...atGate.keys(), ...inStore.keys()])) {
    const a = atGate.get(id), b = inStore.get(id);
    if (a === undefined) diffs.push(names.get(id) + ': store received ' + b + ', not on the guard\'s entry');
    else if (b === undefined) diffs.push(names.get(id) + ': guard counted ' + a + ', store received none');
    else if (a !== b) diffs.push(names.get(id) + ': guard counted ' + a + ', store received ' + b);
  }
  if (!diffs.length) return;
  const guard = await one<{ name: string }>(c, 'SELECT name FROM st_people WHERE id = $1', [gate.guard_id]);
  await flag(c, 'gate_mismatch', gate.code + ' and ' + rc.code + ' do not agree (' + diffs.length + ' difference' + (diffs.length > 1 ? 's' : '') + ')',
    { differences: diffs, guard: guard!.name, received_by: receiver, order: o.code, gate: lines, received: got }, 'receipt', rc.id, rc.code, 'gate:' + gate.id);
}

/** Receipts whose invoice has not been attached yet. */
export async function invoicesDue(c: Db, who: Who): Promise<any[]> {
  must(who, 'store', 'store_manager');
  return all(c,
    `SELECT r.id, r.code, r.at, r.invoice_expected, o.code AS order_code, v.name AS vendor, p.name AS received_by, g.code AS gate_pass
       FROM st_receipts r JOIN st_orders o ON o.id = r.order_id JOIN st_vendors v ON v.id = o.vendor_id JOIN st_people p ON p.id = r.received_by
       LEFT JOIN st_gate_entries g ON g.id = r.gate_id
      WHERE r.invoice_file_id IS NULL ORDER BY r.invoice_expected, r.id`);
}

export async function attachInvoice(c: Db, who: Who, receiptId: number, fileId: unknown): Promise<void> {
  must(who, 'store');
  const r = await one<any>(c, 'SELECT * FROM st_receipts WHERE id = $1 FOR UPDATE', [receiptId]);
  need(r, 'That receipt does not exist.', 404);
  need(!r.invoice_file_id, 'This receipt already has its invoice.', 409);
  const f = await one<{ id: string }>(c, `SELECT id FROM st_files WHERE id = $1 AND person_id = $2 AND kind = 'invoice' AND entity = ''`, [String(fileId || ''), who.id]);
  need(f, 'The invoice photo did not upload. Take it again.');
  await c.query('UPDATE st_receipts SET invoice_file_id = $2, invoice_at = now() WHERE id = $1', [receiptId, f!.id]);
  await c.query(`UPDATE st_files SET entity = 'receipt', entity_id = $2 WHERE id = $1`, [f!.id, String(receiptId)]);
  await log(c, who, 'receipt.invoice', 'receipt', receiptId, r.code, { invoice: 'expected ' + String(r.invoice_expected) }, { invoice: 'attached' });
  if (r.gate_id) await settleGate(c, r.gate_id);
}

/* ---------------------------------------------------------- the clock -- */

/** On the day an invoice is due the store person is reminded; a day past it, it is raised. */
export async function invoiceClock(c: Db): Promise<void> {
  const due = await all<any>(c,
    `SELECT r.id, r.code, r.received_by, r.invoice_expected, o.code AS order_code FROM st_receipts r JOIN st_orders o ON o.id = r.order_id
      WHERE r.invoice_file_id IS NULL AND r.invoice_expected <= CURRENT_DATE AND (r.reminded_on IS NULL OR r.reminded_on < CURRENT_DATE) FOR UPDATE OF r`);
  for (const r of due) {
    await c.query('UPDATE st_receipts SET reminded_on = CURRENT_DATE WHERE id = $1', [r.id]);
    await notify(c, [r.received_by], 'Invoice due today: ' + r.code, 'For ' + r.order_code + '. Attach its photo.', '#/invoices');
  }
  const late = await all<any>(c,
    `SELECT r.id, r.code, r.invoice_expected, o.code AS order_code, p.name AS received_by, v.name AS vendor FROM st_receipts r JOIN st_orders o ON o.id = r.order_id
       JOIN st_people p ON p.id = r.received_by JOIN st_vendors v ON v.id = o.vendor_id
      WHERE r.invoice_file_id IS NULL AND r.invoice_expected < CURRENT_DATE AND r.flagged_at IS NULL FOR UPDATE OF r`);
  for (const r of late) {
    await c.query('UPDATE st_receipts SET flagged_at = now() WHERE id = $1', [r.id]);
    await flag(c, 'invoice_missing', 'No invoice for ' + r.code + ' (' + r.order_code + ', ' + r.vendor + '), expected ' + String(r.invoice_expected).slice(0, 15),
      { received_by: r.received_by, vendor: r.vendor }, 'receipt', r.id, r.code, 'invoice:' + r.id);
  }
}

/** A delivery the guard let in that the store never received. */
export async function gateClock(c: Db): Promise<void> {
  const s = await settings(c);
  const rows = await all<any>(c,
    `SELECT g.id, g.code, g.at, p.name AS guard FROM st_gate_entries g JOIN st_people p ON p.id = g.guard_id
      WHERE g.kind = 'store' AND g.receipt_id IS NULL AND g.flagged_at IS NULL AND g.at < now() - make_interval(hours => $1) FOR UPDATE OF g`, [s.gateHours]);
  for (const g of rows) {
    await c.query('UPDATE st_gate_entries SET flagged_at = now() WHERE id = $1', [g.id]);
    await flag(c, 'gate_no_receipt', g.code + ' came in ' + s.gateHours + ' hours ago and has not been received by the store', { guard: g.guard, at: g.at }, 'gate', g.id, g.code, 'noreceipt:' + g.id);
  }
}

/* -------------------------------------------------- the whole register -- */

/** Both sides of every delivery. For the top level only. */
export async function gateRegister(c: Db, who: Who): Promise<any[]> {
  must(who, 'control');
  const rows = await all<any>(c,
    `SELECT g.id, g.code, g.at, g.kind, g.note, g.no_invoice, g.closed_at, gp.name AS guard, f.invoice_no, f.dealer_text, f.vehicle_no, v.name AS vendor,
            r.code AS receipt, r.at AS received_at, rp.name AS received_by, o.code AS order_code, ov.name AS order_vendor
       FROM st_gate_entries g JOIN st_people gp ON gp.id = g.guard_id JOIN st_gate_figures f ON f.gate_id = g.id LEFT JOIN st_vendors v ON v.id = f.vendor_id
       LEFT JOIN st_receipts r ON r.id = g.receipt_id LEFT JOIN st_people rp ON rp.id = r.received_by LEFT JOIN st_orders o ON o.id = r.order_id
       LEFT JOIN st_vendors ov ON ov.id = o.vendor_id ORDER BY g.id DESC LIMIT 200`);
  for (const g of rows) {
    g.lines = await all(c, `SELECT l.qty::float8 AS qty, l.material_text, i.name, i.unit FROM st_gate_lines l LEFT JOIN st_items i ON i.id = l.item_id WHERE l.gate_id = $1 ORDER BY l.id`, [g.id]);
    g.received = g.receipt ? await all(c, `SELECT rl.qty::float8 AS qty, i.name, i.unit FROM st_receipt_lines rl JOIN st_items i ON i.id = rl.item_id
      JOIN st_receipts r ON r.id = rl.receipt_id WHERE r.code = $1 ORDER BY rl.id`, [g.receipt]) : [];
  }
  return rows;
}
