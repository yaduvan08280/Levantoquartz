/**
 * Indents: green slips (regular items), red slips (a breakdown) and yellow
 * slips (logged maintenance); issuing against them by scan; the raiser's
 * confirmation; returns.
 */
import { type Db, type Who, StockError, need, one, all, qty, text, log, notify, peopleWith, may, must, nextCode, separate, flag, settings } from './core.js';
import { itemById, itemQty, move, reserveLine, seesStock } from './stock.js';

const SLIP_CODE = { green: 'GS', red: 'RS', yellow: 'YS' } as const;
const SLIP_NAME = { green: 'Green slip', red: 'Red slip', yellow: 'Yellow slip' } as const;
type Slip = keyof typeof SLIP_CODE;

async function attach(c: Db, who: Who, files: unknown, entity: string, entityId: unknown): Promise<void> {
  const ids = (Array.isArray(files) ? files : []).map(String).filter(Boolean).slice(0, 8);
  if (!ids.length) return;
  await c.query(`UPDATE st_files SET entity = $3, entity_id = $4 WHERE id = ANY($1::text[]) AND person_id = $2 AND entity = ''`, [ids, who.id, entity, String(entityId)]);
}

export async function createIndent(c: Db, who: Who, b: any): Promise<{ id: number; code: string }> {
  const slip = String(b.slip || 'green') as Slip;
  need(slip in SLIP_CODE, 'Unknown kind of slip.');
  if (slip === 'green') must(who, 'indent'); else must(who, 'maintenance');
  const purpose = text(b.purpose, 400);
  need(purpose, 'Say what the items are for.');
  let sectionId = Number(b.section_id) || 0, breakdownId: number | null = null, maintenanceId: number | null = null, parent = '';
  if (slip === 'red') {
    const bd = await one<any>(c, 'SELECT id, code, section_id, status FROM st_breakdowns WHERE id = $1 FOR UPDATE', [Number(b.breakdown_id) || 0]);
    need(bd, 'A red slip belongs to a breakdown. Choose the breakdown.');
    need(bd.status === 'open' || bd.status === 'attending', 'Breakdown ' + bd.code + ' is already closed.', 409);
    breakdownId = bd.id; sectionId = bd.section_id; parent = bd.code;
  } else if (slip === 'yellow') {
    const mt = await one<any>(c, 'SELECT id, code, section_id, status FROM st_maintenance WHERE id = $1 FOR UPDATE', [Number(b.maintenance_id) || 0]);
    need(mt, 'A yellow slip belongs to logged maintenance. Choose the maintenance.');
    need(mt.status === 'planned', 'Maintenance ' + mt.code + ' is already closed.', 409);
    maintenanceId = mt.id; sectionId = mt.section_id; parent = mt.code;
  }
  need(await one(c, 'SELECT 1 FROM st_sections WHERE id = $1 AND active', [sectionId]), 'Choose the plant section.');
  const lines = Array.isArray(b.lines) ? b.lines : [];
  need(lines.length > 0, 'Add at least one item.');
  need(lines.length <= 60, 'That is too many items for one indent.');

  const code = await nextCode(c, SLIP_CODE[slip]);
  const ind = await one<{ id: number }>(c,
    `INSERT INTO st_indents(code, slip, raised_by, section_id, purpose, breakdown_id, maintenance_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [code, slip, who.id, sectionId, purpose, breakdownId, maintenanceId]);
  const seen = new Set<number>(), saved: any[] = [];
  let short = 0;
  for (const l of lines) {
    let itemId: number | null = null, desc = '', n: number;
    if (l.item_id) {
      const it = await itemById(c, Number(l.item_id));
      need(it.active, it.name + ' is no longer in use.');
      need(!seen.has(it.id), it.name + ' is on the list twice. Put the whole quantity on one line.');
      seen.add(it.id);
      itemId = it.id; n = itemQty(it, l.qty);
    } else {
      desc = text(l.desc, 300);
      need(desc, 'Pick an item, or describe what is needed.');
      n = qty(l.qty);
    }
    const row = await one<{ id: number }>(c,
      `INSERT INTO st_indent_lines(indent_id, asked_item_id, asked_desc, asked_qty, item_id, qty) VALUES ($1,$2,$3,$4,$2,$4) RETURNING id`,
      [ind!.id, itemId, desc, n]);
    await attach(c, who, l.files, 'indent_line', row!.id);
    if (slip === 'red') short += await reserveLine(c, row!.id) > 0 ? 1 : 0;
    saved.push({ item_id: itemId, desc, qty: n });
  }
  await attach(c, who, b.files, 'indent', ind!.id);
  await log(c, who, 'indent.create', 'indent', ind!.id, code, undefined, { slip, section_id: sectionId, purpose, parent, lines: saved });
  await notify(c, await peopleWith(c, 'store'),
    SLIP_NAME[slip] + ' ' + code + (parent ? ' for ' + parent : ''),
    who.name + ': ' + purpose + (short ? ' (' + short + ' item' + (short > 1 ? 's' : '') + ' short of stock)' : ''), '#/indents/' + ind!.id);
  return { id: ind!.id, code };
}

const LIST = `SELECT i.id, i.code, i.slip, i.status, i.purpose, i.created_at, i.fulfilled_at, p.name AS raised_by, s.name AS section,
    b.code AS breakdown, m.code AS maintenance,
    (SELECT count(*)::int FROM st_indent_lines l WHERE l.indent_id = i.id) AS lines,
    (SELECT count(*)::int FROM st_indent_lines l WHERE l.indent_id = i.id AND l.status = 'open') AS pending,
    (SELECT count(*)::int FROM st_indent_lines l WHERE l.indent_id = i.id AND l.item_id IS NULL AND l.status = 'open') AS unknown,
    (SELECT count(*)::int FROM st_issues x WHERE x.indent_id = i.id AND x.confirmed_at IS NULL) AS unconfirmed
  FROM st_indents i JOIN st_people p ON p.id = i.raised_by JOIN st_sections s ON s.id = i.section_id
  LEFT JOIN st_breakdowns b ON b.id = i.breakdown_id LEFT JOIN st_maintenance m ON m.id = i.maintenance_id`;

/** `mine`: what I raised. Otherwise the store's queue, red slips first. */
export async function listIndents(c: Db, who: Who, f: { mine?: boolean; status?: string; breakdown?: number; maintenance?: number }): Promise<any[]> {
  const where: string[] = [], params: unknown[] = [];
  if (f.mine) { params.push(who.id); where.push('i.raised_by = $' + params.length); }
  else must(who, 'store', 'store_manager', 'maintenance');
  if (f.status === 'open' || f.status === 'fulfilled' || f.status === 'closed' || f.status === 'cancelled') { params.push(f.status); where.push('i.status = $' + params.length); }
  if (f.breakdown) { params.push(f.breakdown); where.push('i.breakdown_id = $' + params.length); }
  if (f.maintenance) { params.push(f.maintenance); where.push('i.maintenance_id = $' + params.length); }
  return all(c, `${LIST} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY (i.status = 'open') DESC, (i.slip = 'red' AND i.status = 'open') DESC, i.created_at ${f.mine || f.status !== 'open' ? 'DESC' : 'ASC'} LIMIT 300`, params);
}

export async function getIndent(c: Db, who: Who, id: number): Promise<any> {
  const ind = await one<any>(c, `${LIST} WHERE i.id = $1`, [id]);
  need(ind, 'That indent does not exist.', 404);
  const own = await one<{ raised_by: number }>(c, 'SELECT raised_by FROM st_indents WHERE id = $1', [id]);
  const mine = own!.raised_by === who.id;
  if (!mine) must(who, 'store', 'store_manager', 'maintenance');
  const stock = seesStock(who);
  const lines = await all<any>(c,
    `SELECT l.id, l.asked_item_id, l.asked_desc, l.asked_qty::float8 AS asked_qty, l.item_id, l.qty::float8 AS qty, l.remark, l.issued::float8 AS issued,
            l.returned::float8 AS returned, l.status, l.changed_at, cp.name AS changed_by,
            ai.name AS asked_name, ai.item_no AS asked_no, gi.name AS name, gi.item_no AS item_no, gi.slang, gi.unit, gi.decimals,
            COALESCE(r.qty, 0)::float8 AS reserved_here, st.on_hand::float8 AS on_hand, (st.on_hand - st.reserved)::float8 AS free
       FROM st_indent_lines l LEFT JOIN st_items ai ON ai.id = l.asked_item_id LEFT JOIN st_items gi ON gi.id = l.item_id
       LEFT JOIN st_people cp ON cp.id = l.changed_by LEFT JOIN st_reservations r ON r.line_id = l.id LEFT JOIN st_stock st ON st.item_id = l.item_id
      WHERE l.indent_id = $1 ORDER BY l.id`, [id]);
  for (const l of lines) {
    l.changed = l.changed_at !== null;
    /* What can be given right now: this line's own reservation plus whatever is not reserved for anyone. */
    l.can_give = l.item_id ? Math.max(0, Math.min(l.qty - l.issued, (l.reserved_here || 0) + Math.max(l.free || 0, 0))) : 0;
    l.short = ind.slip === 'red' && l.item_id && l.status === 'open' ? Math.max(0, Math.round((l.qty - l.issued - l.reserved_here) * 1000) / 1000) : 0;
    if (!stock) { delete l.on_hand; delete l.free; delete l.can_give; }
  }
  /* For the store person: which of these items already wait on their purchase list, and for how many. */
  if (may(who, 'store')) {
    const mineCart = await all<{ item_id: number; qty: number | null }>(c,
      'SELECT item_id, qty::float8 AS qty FROM st_cart_lines WHERE person_id = $1 AND item_id = ANY($2::int[])', [who.id, lines.filter((l) => l.item_id).map((l) => l.item_id)]);
    for (const l of lines) { const k = mineCart.find((x) => x.item_id === l.item_id); if (k) { l.in_cart = true; l.cart_qty = k.qty; } }
  }
  const issues = await all(c,
    `SELECT x.id, x.line_id, x.qty::float8 AS qty, x.issued_at, p.name AS issued_by, x.confirmed_at, x.got_qty::float8 AS got_qty, x.got_note, i.name, i.unit
       FROM st_issues x JOIN st_people p ON p.id = x.issued_by JOIN st_items i ON i.id = x.item_id WHERE x.indent_id = $1 ORDER BY x.id`, [id]);
  const returns = await all(c,
    `SELECT r.id, r.line_id, r.qty::float8 AS qty, r.reason, r.at, p.name AS taken_by, i.name, i.unit
       FROM st_returns r JOIN st_people p ON p.id = r.taken_by JOIN st_items i ON i.id = r.item_id WHERE r.indent_id = $1 ORDER BY r.id`, [id]);
  const files = await all(c,
    `SELECT id, name, mime, entity, entity_id FROM st_files
      WHERE (entity = 'indent' AND entity_id = $1) OR (entity = 'indent_line' AND entity_id = ANY($2::text[])) ORDER BY created_at`, [String(id), lines.map((l) => String(l.id))]);
  const s = await settings(c);
  const returnsUntil = ind.status === 'fulfilled' && ind.fulfilled_at ? new Date(new Date(ind.fulfilled_at).getTime() + s.returnDays * 864e5) : null;
  return { ...ind, mine, lines, issues, returns, files, returns_until: returnsUntil };
}

async function openIndent(c: Db, id: number): Promise<any> {
  const ind = await one<any>(c, 'SELECT * FROM st_indents WHERE id = $1 FOR UPDATE', [id]);
  need(ind, 'That indent does not exist.', 404);
  return ind;
}

/**
 * The store person changes what will be given: the item (when it was only
 * described, or the wrong one was picked), the quantity, a remark. What was
 * asked stays on record beside it; who raised the indent never changes.
 */
export async function editLine(c: Db, who: Who, lineId: number, b: any): Promise<void> {
  must(who, 'store');
  const l0 = await one<{ indent_id: number }>(c, 'SELECT indent_id FROM st_indent_lines WHERE id = $1', [lineId]);
  need(l0, 'That line does not exist.', 404);
  const ind = await openIndent(c, l0!.indent_id);
  need(ind.status === 'open', 'This indent is no longer open.', 409);
  const l = await one<any>(c, 'SELECT * FROM st_indent_lines WHERE id = $1 FOR UPDATE', [lineId]);
  const neu: any = { item_id: l.item_id, qty: Number(l.qty), remark: l.remark };
  if (b.item_id !== undefined && Number(b.item_id) !== l.item_id) {
    need(Number(l.issued) === 0, 'Some of this has already been issued, so the item cannot be changed.', 409);
    const it = await itemById(c, Number(b.item_id));
    need(it.active, it.name + ' is no longer in use.');
    need(!(await one(c, 'SELECT 1 FROM st_indent_lines WHERE indent_id = $1 AND item_id = $2 AND id <> $3', [ind.id, it.id, lineId])), it.name + ' is already on this indent.', 409);
    neu.item_id = it.id;
  }
  if (b.qty !== undefined) {
    const it = neu.item_id ? await itemById(c, neu.item_id) : { decimals: true, name: 'This item' };
    neu.qty = itemQty(it, b.qty, 'Quantity', true);
    need(neu.qty >= Number(l.issued), 'The quantity cannot go below what was already issued (' + Number(l.issued) + ').', 409);
  }
  if (b.remark !== undefined) neu.remark = text(b.remark, 300);
  const old = { item_id: l.item_id, qty: Number(l.qty), remark: l.remark };
  if (old.item_id === neu.item_id && old.qty === neu.qty && old.remark === neu.remark) return;
  const done = neu.item_id !== null && neu.qty <= Number(l.issued);
  await c.query(`UPDATE st_indent_lines SET item_id = $2, qty = $3, remark = $4, changed_by = $5, changed_at = now(), status = $6 WHERE id = $1`,
    [lineId, neu.item_id, neu.qty, neu.remark, who.id, done ? 'done' : 'open']);
  await log(c, who, 'indent.line.change', 'indent_line', lineId, ind.code, old, neu);
  await reserveLine(c, lineId);
  await settle(c, who, ind);
}

/** All lines given (or cut to what was given): the indent is fulfilled, and stays open for returns for a few days. */
async function settle(c: Db, who: Who, ind: any): Promise<boolean> {
  const left = await one<{ n: number }>(c, `SELECT count(*)::int AS n FROM st_indent_lines WHERE indent_id = $1 AND status = 'open'`, [ind.id]);
  if (left!.n > 0 || ind.status !== 'open') return false;
  await c.query(`UPDATE st_indents SET status = 'fulfilled', fulfilled_at = now() WHERE id = $1`, [ind.id]);
  await log(c, who, 'indent.fulfilled', 'indent', ind.id, ind.code, { status: 'open' }, { status: 'fulfilled' });
  return true;
}

/** Which line of this indent a scanned label belongs to. Rejects a label that is not on the indent. */
async function scannedLine(c: Db, ind: any, barcode: unknown): Promise<{ line: any; item: any }> {
  const codeText = text(barcode, 80).toUpperCase();   // a scanner with Caps Lock on sends small letters
  need(codeText, 'Scan the label on the item.');
  const row = await one<{ id: number }>(c, 'SELECT id FROM st_items WHERE barcode = $1', [codeText]);
  need(row, 'That label is not a store item. Scan the label on the item itself.', 404);
  const item = await itemById(c, row!.id, true);
  const line = await one<any>(c, `SELECT * FROM st_indent_lines WHERE indent_id = $1 AND item_id = $2 FOR UPDATE`, [ind.id, item.id]);
  need(line, item.name + ' (' + item.item_no + ') is not on ' + ind.code + '.', 409);
  need(line.status === 'open' && Number(line.qty) > Number(line.issued), item.name + ' has already been given in full on ' + ind.code + '.', 409);
  return { line, item };
}

/** Red slips come first: nothing else is issued while a red slip has stock waiting for it. */
async function redFirst(c: Db, ind: any): Promise<void> {
  if (ind.slip === 'red') return;
  const red = await one<{ code: string }>(c,
    `SELECT i.code FROM st_reservations r JOIN st_indent_lines l ON l.id = r.line_id JOIN st_indents i ON i.id = l.indent_id
      WHERE i.status = 'open' AND l.status = 'open' ORDER BY i.created_at LIMIT 1`);
  need(!red, 'Red slip ' + (red && red.code) + ' is waiting. Deal with it first.', 409);
}

export async function scanForIssue(c: Db, who: Who, indentId: number, barcode: unknown): Promise<any> {
  must(who, 'store');
  const ind = await openIndent(c, indentId);
  need(ind.status === 'open', 'This indent is no longer open.', 409);
  await redFirst(c, ind);
  const { line, item } = await scannedLine(c, ind, barcode);
  const res = await one<{ qty: number }>(c, 'SELECT qty::float8 AS qty FROM st_reservations WHERE line_id = $1', [line.id]);
  const left = Number(line.qty) - Number(line.issued);
  return {
    line_id: line.id, item_id: item.id, name: item.name, item_no: item.item_no, unit: item.unit, decimals: item.decimals,
    left, can_give: Math.max(0, Math.min(left, (res ? res.qty : 0) + Math.max(item.available, 0)))
  };
}

/** Give items out: the label is scanned (never picked by hand), the quantity typed. */
export async function issue(c: Db, who: Who, indentId: number, b: { barcode?: unknown; qty?: unknown }): Promise<any> {
  must(who, 'store');
  const ind = await openIndent(c, indentId);
  need(ind.status === 'open', 'This indent is no longer open.', 409);
  await separate(c, who, ind.raised_by, 'You raised this indent, so someone else has to issue it.', ind.code);
  await redFirst(c, ind);
  const { line, item } = await scannedLine(c, ind, b.barcode);
  const n = itemQty(item, b.qty);
  const left = Math.round((Number(line.qty) - Number(line.issued)) * 1000) / 1000;
  need(n <= left, 'Only ' + left + ' ' + item.unit + ' of ' + item.name + ' is left to give on ' + ind.code + '.', 409);
  /* A red slip draws on its own reservation first. */
  const res = await one<{ qty: number }>(c, 'SELECT qty::float8 AS qty FROM st_reservations WHERE line_id = $1', [line.id]);
  if (res) {
    if (res.qty <= n) await c.query('DELETE FROM st_reservations WHERE line_id = $1', [line.id]);
    else await c.query('UPDATE st_reservations SET qty = qty - $2 WHERE line_id = $1', [line.id, n]);
  }
  const m = await move(c, who, { itemId: item.id, kind: 'issue', qty: -n, ref: ind.code, refType: 'indent', refId: ind.id, sectionId: ind.section_id });
  const x = await one<{ id: number }>(c,
    `INSERT INTO st_issues(indent_id, line_id, item_id, qty, issued_by, movement_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [ind.id, line.id, item.id, n, who.id, m.id]);
  const done = Number(line.issued) + n >= Number(line.qty);
  await c.query(`UPDATE st_indent_lines SET issued = issued + $2, status = $3 WHERE id = $1`, [line.id, n, done ? 'done' : 'open']);
  await log(c, who, 'indent.issue', 'indent', ind.id, ind.code, undefined, { item: item.item_no, qty: n, balance: m.balance, issue_id: x!.id });
  const fulfilled = await settle(c, who, ind);
  await notify(c, [ind.raised_by], 'Confirm you received: ' + n + ' ' + item.unit + ' ' + item.name, ind.code + ', given by ' + who.name, '#/indents/' + ind.id);
  return { issue_id: x!.id, balance: m.balance, fulfilled };
}

/** Nothing more will be given: every open line is cut to what was issued. A remark says why. */
export async function finishIndent(c: Db, who: Who, indentId: number, remark: unknown, auto = false): Promise<void> {
  if (!auto) must(who, 'store');
  const ind = await openIndent(c, indentId);
  need(ind.status === 'open', 'This indent is no longer open.', 409);
  const why = text(remark, 300);
  const open = await all<any>(c, `SELECT * FROM st_indent_lines WHERE indent_id = $1 AND status = 'open' FOR UPDATE`, [indentId]);
  need(!open.length || why, 'Say why the rest is not being given.');
  for (const l of open) {
    await c.query(`UPDATE st_indent_lines SET qty = issued, status = 'done', remark = $2, changed_by = $3, changed_at = now() WHERE id = $1`,
      [l.id, why || l.remark, who.id]);
    await c.query('DELETE FROM st_reservations WHERE line_id = $1', [l.id]);
    await log(c, who, 'indent.line.change', 'indent_line', l.id, ind.code, { item_id: l.item_id, qty: Number(l.qty), remark: l.remark }, { item_id: l.item_id, qty: Number(l.issued), remark: why });
  }
  await settle(c, who, ind);
  if (open.length) await notify(c, [ind.raised_by], ind.code + ': the rest will not be given', why, '#/indents/' + ind.id);
}

/** The person who raised the indent says what reached them. Less than was issued is looked into. */
export async function confirmIssue(c: Db, who: Who, issueId: number, b: { got_qty?: unknown; note?: unknown }): Promise<void> {
  const x = await one<any>(c,
    `SELECT x.*, i.raised_by, i.code, it.name, it.unit, p.name AS issuer FROM st_issues x JOIN st_indents i ON i.id = x.indent_id
       JOIN st_items it ON it.id = x.item_id JOIN st_people p ON p.id = x.issued_by WHERE x.id = $1 FOR UPDATE OF x`, [issueId]);
  need(x, 'That issue does not exist.', 404);
  need(x.raised_by === who.id, 'Only the person who raised the indent can confirm it.', 403);
  need(!x.confirmed_at, 'This was already confirmed.', 409);
  const got = b.got_qty === undefined || b.got_qty === null || b.got_qty === '' ? Number(x.qty) : qty(b.got_qty, 'Quantity received', true);
  const note = text(b.note, 300);
  need(got <= Number(x.qty), 'That is more than was issued (' + Number(x.qty) + ').');
  need(got === Number(x.qty) || note, 'Say what happened to the rest.');
  await c.query('UPDATE st_issues SET confirmed_at = now(), confirmed_by = $2, got_qty = $3, got_note = $4 WHERE id = $1', [issueId, who.id, got, note || null]);
  await log(c, who, 'indent.confirm', 'indent', x.indent_id, x.code, undefined, { issue_id: issueId, issued: Number(x.qty), got, note });
  if (got < Number(x.qty)) {
    await flag(c, 'dispute', x.code + ': ' + who.name + ' received ' + got + ' of ' + Number(x.qty) + ' ' + x.unit + ' ' + x.name,
      { issue_id: issueId, issued: Number(x.qty), got, note, issued_by: x.issuer, raised_by: who.name }, 'indent', x.indent_id, x.code, 'dispute:' + issueId);
  }
}

/** Items come back: ticked from what was issued on that indent, never more than was issued. No scan. */
export async function returnItems(c: Db, who: Who, indentId: number, b: { line_id?: unknown; qty?: unknown; reason?: unknown }): Promise<any> {
  must(who, 'store');
  const ind = await openIndent(c, indentId);
  const s = await settings(c);
  need(ind.status === 'open' || ind.status === 'fulfilled', 'This indent is closed. Returns are taken for ' + s.returnDays + ' days after it is fulfilled.', 409);
  need(ind.status !== 'fulfilled' || Date.now() - new Date(ind.fulfilled_at).getTime() <= s.returnDays * 864e5, 'The ' + s.returnDays + ' days for returns on this indent are over.', 409);
  const line = await one<any>(c, 'SELECT * FROM st_indent_lines WHERE id = $1 AND indent_id = $2 FOR UPDATE', [Number(b.line_id) || 0, indentId]);
  need(line && line.item_id, 'Tick an item that was issued on this indent.');
  const item = await itemById(c, line.item_id, true);
  const n = itemQty(item, b.qty);
  const out = Math.round((Number(line.issued) - Number(line.returned)) * 1000) / 1000;
  need(out > 0, 'Nothing of ' + item.name + ' is out on this indent.', 409);
  need(n <= out, 'Only ' + out + ' ' + item.unit + ' of ' + item.name + ' was issued and not yet returned.', 409);
  const reason = text(b.reason, 300);
  need(reason, 'Say why it is coming back.');
  const m = await move(c, who, { itemId: item.id, kind: 'return', qty: n, ref: ind.code, refType: 'indent', refId: ind.id, sectionId: ind.section_id, reason });
  const r = await one<{ id: number }>(c,
    `INSERT INTO st_returns(indent_id, line_id, item_id, qty, reason, taken_by, movement_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ind.id, line.id, item.id, n, reason, who.id, m.id]);
  await c.query('UPDATE st_indent_lines SET returned = returned + $2 WHERE id = $1', [line.id, n]);
  await log(c, who, 'indent.return', 'indent', ind.id, ind.code, undefined, { item: item.item_no, qty: n, reason, balance: m.balance });
  await notify(c, [ind.raised_by], ind.code + ': ' + n + ' ' + item.unit + ' ' + item.name + ' taken back', reason, '#/indents/' + ind.id, { telegram: false });
  return { return_id: r!.id, balance: m.balance };
}

/** Called off before anything was given. It stays on record, with the reason. */
export async function cancelIndent(c: Db, who: Who, indentId: number, reason: unknown): Promise<void> {
  const ind = await openIndent(c, indentId);
  need(ind.raised_by === who.id || who.control, 'Only the person who raised it can cancel an indent.', 403);
  need(ind.status === 'open', 'This indent is no longer open.', 409);
  need(!(await one(c, 'SELECT 1 FROM st_issues WHERE indent_id = $1 LIMIT 1', [indentId])), 'Items were already issued on this indent, so it cannot be cancelled.', 409);
  const why = text(reason, 300);
  need(why, 'Say why it is being cancelled.');
  await c.query('DELETE FROM st_reservations WHERE line_id IN (SELECT id FROM st_indent_lines WHERE indent_id = $1)', [indentId]);
  await c.query(`UPDATE st_indents SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3, closed_at = now() WHERE id = $1`, [indentId, who.id, why]);
  await log(c, who, 'indent.cancel', 'indent', indentId, ind.code, { status: 'open' }, { status: 'cancelled' }, why);
}

/* ---------------------------------------------------------- the clock -- */

/** Fulfilled indents close by themselves once the days for returns are over. */
export async function closeOldIndents(c: Db): Promise<number> {
  const s = await settings(c);
  const rows = await all<{ id: number; code: string }>(c,
    `UPDATE st_indents SET status = 'closed', closed_at = now()
      WHERE status = 'fulfilled' AND fulfilled_at < now() - make_interval(days => $1) RETURNING id, code`, [s.returnDays]);
  for (const r of rows) await log(c, null, 'indent.closed', 'indent', r.id, r.code, { status: 'fulfilled' }, { status: 'closed' });
  return rows.length;
}

/** Issues nobody confirmed in time are raised, once each. */
export async function flagUnconfirmed(c: Db): Promise<number> {
  const s = await settings(c);
  const rows = await all<any>(c,
    `SELECT x.id, x.indent_id, x.qty::float8 AS qty, i.code, it.name, it.unit, rp.name AS raiser, ip.name AS issuer
       FROM st_issues x JOIN st_indents i ON i.id = x.indent_id JOIN st_items it ON it.id = x.item_id
       JOIN st_people rp ON rp.id = i.raised_by JOIN st_people ip ON ip.id = x.issued_by
      WHERE x.confirmed_at IS NULL AND x.flagged_at IS NULL AND x.issued_at < now() - make_interval(hours => $1) FOR UPDATE OF x`, [s.confirmHours]);
  for (const x of rows) {
    await c.query('UPDATE st_issues SET flagged_at = now() WHERE id = $1', [x.id]);
    await flag(c, 'unconfirmed', x.code + ': ' + x.raiser + ' has not confirmed ' + x.qty + ' ' + x.unit + ' ' + x.name,
      { issue_id: x.id, issued_by: x.issuer, raised_by: x.raiser }, 'indent', x.indent_id, x.code, 'unconfirmed:' + x.id);
  }
  return rows.length;
}

export { StockError, may };
