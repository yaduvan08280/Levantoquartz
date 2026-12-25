/**
 * Breakdowns (reported by a supervisor, handled by maintenance) and logged
 * maintenance (current and upcoming, with how long the plant is shut down).
 * Items for them are asked for as red and yellow slips under their number.
 */
import { type Db, type Who, need, one, all, text, log, notify, peopleWith, must, nextCode } from './core.js';
import { finishIndent } from './indents.js';

async function section(c: Db, id: unknown): Promise<{ id: number; name: string }> {
  const s = await one<{ id: number; name: string }>(c, 'SELECT id, name FROM st_sections WHERE id = $1 AND active', [Number(id) || 0]);
  need(s, 'Choose the plant section.');
  return s!;
}

/* ---------------------------------------------------------- breakdowns -- */

export async function reportBreakdown(c: Db, who: Who, b: { section_id?: unknown; note?: unknown }): Promise<{ id: number; code: string }> {
  must(who, 'indent', 'maintenance');
  const s = await section(c, b.section_id);
  const note = text(b.note, 400);
  const code = await nextCode(c, 'BD');
  const r = await one<{ id: number }>(c, 'INSERT INTO st_breakdowns(code, section_id, note, reported_by) VALUES ($1,$2,$3,$4) RETURNING id', [code, s.id, note, who.id]);
  await log(c, who, 'breakdown.report', 'breakdown', r!.id, code, undefined, { section: s.name, note });
  await notify(c, (await peopleWith(c, 'maintenance')).filter((x) => x !== who.id), 'Breakdown ' + code + ' in ' + s.name, who.name + (note ? ': ' + note : ''), '#/breakdowns/' + r!.id);
  return { id: r!.id, code };
}

const BD = `SELECT b.id, b.code, b.note, b.status, b.reported_at, b.attended_at, b.resolved_at, b.resolve_note, b.cancel_reason, s.name AS section, b.section_id,
    rp.name AS reported_by, b.reported_by AS reported_by_id, ap.name AS attended_by, dp.name AS resolved_by,
    (SELECT count(*)::int FROM st_indents i WHERE i.breakdown_id = b.id) AS slips
  FROM st_breakdowns b JOIN st_sections s ON s.id = b.section_id JOIN st_people rp ON rp.id = b.reported_by
  LEFT JOIN st_people ap ON ap.id = b.attended_by LEFT JOIN st_people dp ON dp.id = b.resolved_by`;

export async function listBreakdowns(c: Db, who: Who, f: { open?: boolean }): Promise<any[]> {
  must(who, 'indent', 'maintenance', 'store', 'store_manager');
  return all(c, `${BD} ${f.open ? `WHERE b.status IN ('open','attending')` : ''} ORDER BY (b.status IN ('open','attending')) DESC, b.id DESC LIMIT 200`);
}
export async function getBreakdown(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'indent', 'maintenance', 'store', 'store_manager');
  const b = await one<any>(c, `${BD} WHERE b.id = $1`, [id]);
  need(b, 'That breakdown does not exist.', 404);
  b.mine = b.reported_by_id === who.id;
  b.indents = await all(c, `SELECT i.id, i.code, i.status, i.purpose, i.created_at FROM st_indents i WHERE i.breakdown_id = $1 ORDER BY i.id`, [id]);
  return b;
}

export async function attendBreakdown(c: Db, who: Who, id: number): Promise<void> {
  must(who, 'maintenance');
  const b = await one<any>(c, 'SELECT * FROM st_breakdowns WHERE id = $1 FOR UPDATE', [id]);
  need(b, 'That breakdown does not exist.', 404);
  need(b.status === 'open', 'Someone is already on this breakdown, or it is closed.', 409);
  await c.query(`UPDATE st_breakdowns SET status = 'attending', attended_by = $2, attended_at = now() WHERE id = $1`, [id, who.id]);
  await log(c, who, 'breakdown.attend', 'breakdown', id, b.code, { status: 'open' }, { status: 'attending' });
  await notify(c, [b.reported_by], b.code + ': ' + who.name + ' is on it', '', '#/breakdowns/' + id, { telegram: false });
}

/** Fixed. Whatever its red slips still held back goes back to open stock. */
export async function resolveBreakdown(c: Db, who: Who, id: number, note: unknown): Promise<void> {
  must(who, 'maintenance');
  const b = await one<any>(c, 'SELECT * FROM st_breakdowns WHERE id = $1 FOR UPDATE', [id]);
  need(b, 'That breakdown does not exist.', 404);
  need(b.status === 'open' || b.status === 'attending', 'This breakdown is already closed.', 409);
  const why = text(note, 400);
  need(why, 'Say what was done.');
  await c.query(`UPDATE st_breakdowns SET status = 'resolved', resolved_by = $2, resolved_at = now(), resolve_note = $3,
      attended_by = COALESCE(attended_by, $2), attended_at = COALESCE(attended_at, now()) WHERE id = $1`, [id, who.id, why]);
  for (const i of await all<{ id: number }>(c, `SELECT id FROM st_indents WHERE breakdown_id = $1 AND status = 'open'`, [id])) {
    await finishIndent(c, who, i.id, 'Breakdown ' + b.code + ' resolved', true);
  }
  await log(c, who, 'breakdown.resolve', 'breakdown', id, b.code, { status: b.status }, { status: 'resolved' }, why);
  await notify(c, [b.reported_by], b.code + ' is resolved', why, '#/breakdowns/' + id);
}

export async function cancelBreakdown(c: Db, who: Who, id: number, reason: unknown): Promise<void> {
  const b = await one<any>(c, 'SELECT * FROM st_breakdowns WHERE id = $1 FOR UPDATE', [id]);
  need(b, 'That breakdown does not exist.', 404);
  need(b.reported_by === who.id || who.control, 'Only the person who reported it can cancel a breakdown.', 403);
  need(b.status === 'open', 'This breakdown is already being handled, or is closed.', 409);
  need(!(await one(c, 'SELECT 1 FROM st_indents WHERE breakdown_id = $1 LIMIT 1', [id])), 'A red slip was raised for this breakdown, so it cannot be cancelled.', 409);
  const why = text(reason, 300);
  need(why, 'Say why it is being cancelled.');
  await c.query(`UPDATE st_breakdowns SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, who.id, why]);
  await log(c, who, 'breakdown.cancel', 'breakdown', id, b.code, { status: 'open' }, { status: 'cancelled' }, why);
}

/* --------------------------------------------------------- maintenance -- */

export async function logMaintenance(c: Db, who: Who, b: any): Promise<{ id: number; code: string }> {
  must(who, 'maintenance');
  const s = await section(c, b.section_id);
  const about = text(b.about, 400);
  need(about, 'Say what the maintenance is about.');
  need(b.shutdown === true || b.shutdown === false, 'Say whether the plant has to be shut down.');
  const minutes = b.shutdown ? Math.round(Number(b.shutdown_minutes)) : 0;
  need(!b.shutdown || (minutes > 0 && minutes <= 60 * 24 * 60), 'Give the expected shutdown time.');
  const when = b.planned_for ? new Date(String(b.planned_for)) : new Date();
  need(!isNaN(when.getTime()), 'That date is not readable.');
  const code = await nextCode(c, 'MT');
  const r = await one<{ id: number }>(c,
    `INSERT INTO st_maintenance(code, section_id, about, planned_for, shutdown, shutdown_minutes, logged_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [code, s.id, about, when, !!b.shutdown, minutes, who.id]);
  await log(c, who, 'maintenance.log', 'maintenance', r!.id, code, undefined, { section: s.name, about, planned_for: when, shutdown: !!b.shutdown, shutdown_minutes: minutes });
  return { id: r!.id, code };
}

const MT = `SELECT m.id, m.code, m.about, m.planned_for, m.shutdown, m.shutdown_minutes, m.status, m.logged_at, m.done_at, m.done_note, m.cancel_reason,
    s.name AS section, m.section_id, lp.name AS logged_by,
    (SELECT count(*)::int FROM st_indents i WHERE i.maintenance_id = m.id) AS slips
  FROM st_maintenance m JOIN st_sections s ON s.id = m.section_id JOIN st_people lp ON lp.id = m.logged_by`;

export async function listMaintenance(c: Db, who: Who, f: { open?: boolean }): Promise<any[]> {
  must(who, 'maintenance', 'indent', 'store', 'store_manager');
  return all(c, `${MT} ${f.open ? `WHERE m.status = 'planned'` : ''} ORDER BY (m.status = 'planned') DESC, m.planned_for DESC LIMIT 200`);
}
export async function getMaintenance(c: Db, who: Who, id: number): Promise<any> {
  must(who, 'maintenance', 'indent', 'store', 'store_manager');
  const m = await one<any>(c, `${MT} WHERE m.id = $1`, [id]);
  need(m, 'That maintenance does not exist.', 404);
  m.indents = await all(c, `SELECT i.id, i.code, i.status, i.purpose, i.created_at FROM st_indents i WHERE i.maintenance_id = $1 ORDER BY i.id`, [id]);
  return m;
}

export async function closeMaintenance(c: Db, who: Who, id: number, b: { note?: unknown; cancel?: unknown }): Promise<void> {
  must(who, 'maintenance');
  const m = await one<any>(c, 'SELECT * FROM st_maintenance WHERE id = $1 FOR UPDATE', [id]);
  need(m, 'That maintenance does not exist.', 404);
  need(m.status === 'planned', 'This maintenance is already closed.', 409);
  const note = text(b.note, 400);
  if (b.cancel) {
    need(note, 'Say why it is being cancelled.');
    need(!(await one(c, 'SELECT 1 FROM st_issues x JOIN st_indents i ON i.id = x.indent_id WHERE i.maintenance_id = $1 LIMIT 1', [id])), 'Items were already issued for this maintenance, so it cannot be cancelled.', 409);
    await c.query(`UPDATE st_maintenance SET status = 'cancelled', cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, who.id, note]);
  } else {
    await c.query(`UPDATE st_maintenance SET status = 'done', done_by = $2, done_at = now(), done_note = $3 WHERE id = $1`, [id, who.id, note || null]);
  }
  for (const i of await all<{ id: number }>(c, `SELECT id FROM st_indents WHERE maintenance_id = $1 AND status = 'open'`, [id])) {
    await finishIndent(c, who, i.id, 'Maintenance ' + m.code + (b.cancel ? ' cancelled' : ' done'), true);
  }
  await log(c, who, b.cancel ? 'maintenance.cancel' : 'maintenance.done', 'maintenance', id, m.code, { status: 'planned' }, { status: b.cancel ? 'cancelled' : 'done' }, note);
}
