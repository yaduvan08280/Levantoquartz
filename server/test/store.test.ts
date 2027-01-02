/* The store module, end to end, against a real database:

     DATABASE_URL=postgres://levanto:levanto@127.0.0.1:5432/levanto_test npm test

   It EMPTIES the database it is pointed at, so it refuses any whose name does
   not end in _test. Telegram is a stand-in that keeps what it is sent. */
process.env.SCHEDULER = 'off';
process.env.LOG_LEVEL = 'error';
process.env.TELEGRAM_API = 'http://127.0.0.1:8097';
process.env.ADMIN_PASSWORD = 'owner-pass-1';
process.env.SUPER_ADMINS = 'admin';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://levanto:levanto@127.0.0.1:5432/levanto_test';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'levanto-store-test-'));

const R = '../src/';
await import(R + 'config.js');
const { pool, migrate, migrateDown } = await import(R + 'db.js');
if (!/_test$/.test(String((await pool.query('SELECT current_database() AS d')).rows[0].d))) {
  console.error('This test empties its database: point DATABASE_URL at one whose name ends in _test.');
  process.exit(1);
}
await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
await migrate();
const { boot, rt, wb, commit } = await import(R + 'app.js');
await boot();
const { buildServer } = await import(R + 'server.js');
const core = await import(R + 'stock/core.js');
const tgm = await import(R + 'stock/telegram.js');
const jobs = await import(R + 'stock/jobs.js');
const audit = await import(R + 'stock/audit.js');
const indents = await import(R + 'stock/indents.js');
const gate = await import(R + 'stock/gate.js');
const control = await import(R + 'stock/control.js');
const purchase = await import(R + 'stock/purchase.js');
const sheets = await import(R + 'stock/sheets.js');
const { setPassword } = await import(R + 'passwords.js');

/* ---- a stand-in for Telegram ---- */
const sent: { method: string; body: any; bot: string }[] = [];
let nextMsg = 100;
const fake = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const method = String(req.url).split('/').pop()!;
    const bot = (/\/bot([^/]+)\//.exec(String(req.url)) || ['', ''])[1];
    const raw = Buffer.concat(chunks).toString('latin1');
    let body: any = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch {
      /* a photo: the text fields of the form (not the picture itself) */
      body = { multipart: true };
      for (const m of raw.matchAll(/name="(\w+)"\r\n\r\n([\s\S]*?)\r\n--/g)) body[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8');
      if (body.reply_markup) try { body.reply_markup = JSON.parse(body.reply_markup); } catch { /* left as text */ }
    }
    sent.push({ method, body, bot });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: method === 'getMe' ? { id: 1, username: bot.startsWith('987') ? 'lev_quote_bot' : 'lev_store_bot' } : method === 'getUpdates' ? [] : { message_id: nextMsg++ } }));
  });
}).listen(8097);

/* ---- people ---- */
const PEOPLE: [string, string, string, string][] = [   // username, name, production role, Telegram chat
  ['admin2', 'Asha Admin', 'admin', '9002'], ['admin3', 'Bina Admin', 'admin', '9003'],
  ['sup1', 'Suresh Supervisor', 'supervisor', ''], ['sup2', 'Sunil Supervisor', 'supervisor', ''],
  ['maint1', 'Mohan Maintenance', 'operator', ''], ['store1', 'Ramesh Store', 'operator', ''], ['store2', 'Rakesh Store', 'operator', ''],
  ['mgr1', 'Meena Manager', 'operator', ''], ['purch1', 'Prakash Purchase', 'operator', ''], ['guard1', 'Gopal Guard', 'operator', ''],
  ['oper1', 'Om Operator', 'operator', '']
];
await commit(() => {
  if (rt.has('fEnsureUserCols_')) rt.call('fEnsureUserCols_', []);
  const t = wb.tab(String(rt.global('FORMS_CFG').USERS_TAB))!;
  const col: Record<string, number> = {};
  for (let c = 1; c <= t.lastCol(); c++) col[String(t.get(1, c)).trim()] = c;
  t.set(2, col['Telegram Chat ID'], '9001');           // the first administrator
  PEOPLE.forEach(([u, name, role, chat], i) => {
    const r = 3 + i;
    t.set(r, 1, u); t.set(r, 2, name); t.set(r, 3, 'NONE'); t.set(r, 6, 'YES'); t.set(r, col['Role'], role);
    if (chat) t.set(r, col['Telegram Chat ID'], chat);
  });
});
for (const [u, roles] of Object.entries({
  admin2: ['approver'], admin3: ['approver'], maint1: ['maintenance'], store1: ['store'], store2: ['store'], mgr1: ['store_manager'], purch1: ['purchase'], guard1: ['guard']
})) await core.setRoles('admin', u, roles);

const app = await buildServer();
const tok: Record<string, string> = {};
for (const u of ['admin', ...PEOPLE.map((p) => p[0])]) { const t = await core.issueSession(u); if (t) tok[u] = t; }

let rid = 0;
async function call(user: string, method: 'GET' | 'POST', url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; text: string }> {
  const r = await app.inject({ method, url: '/api/store' + url, headers: { authorization: 'Bearer ' + (tok[user] || 'none'), ...headers }, payload: body === undefined ? undefined : (body as any) });
  let json: any = null;
  try { json = JSON.parse(r.body); } catch { /* not JSON */ }
  return { status: r.statusCode, json, text: r.body };
}
const ok = async (user: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
  const r = await call(user, method, url, body);
  assert.equal(r.status, 200, user + ' ' + method + ' ' + url + ' -> ' + r.status + ' ' + r.text);
  return r.json;
};
const refused = async (status: number, user: string, method: 'GET' | 'POST', url: string, body?: unknown, says?: RegExp) => {
  const r = await call(user, method, url, body);
  assert.equal(r.status, status, user + ' ' + method + ' ' + url + ' -> ' + r.status + ' ' + r.text);
  if (says) assert.match(r.json.error, says);
  return r.json;
};
const stockOf = async (id: number) => (await pool.query('SELECT on_hand::float8 AS on_hand, reserved::float8 AS reserved FROM st_stock WHERE item_id = $1', [id])).rows[0];

const sections: Record<string, number> = {};
const items: Record<string, { id: number; barcode: string }> = {};
async function newItem(no: string, name: string, opening: number, extra: object = {}): Promise<{ id: number; barcode: string }> {
  const it = (await ok('mgr1', 'POST', '/items', { item_no: no, name, slang: name.toLowerCase() + ' wala', unit: 'pcs', min_qty: 5, max_qty: 50, lead_days: 3, ...extra })).item;
  if (opening) await ok('mgr1', 'POST', `/items/${it.id}/opening`, { qty: opening });
  const lab = (await ok('mgr1', 'GET', '/labels?kind=items&ids=' + it.id)).labels[0];
  return (items[no] = { id: it.id, barcode: lab.barcode });
}
async function greenSlip(by: string, lines: { item_id?: number; desc?: string; qty: number }[], section = 'Pressing'): Promise<{ id: number; code: string }> {
  return (await ok(by, 'POST', '/indents', { slip: 'green', section_id: sections[section], purpose: 'Shift work', lines })).indent;
}

before(async () => {
  for (const s of (await ok('sup1', 'GET', '/sections')).sections) sections[s.name] = s.id;
});
after(async () => { await app.close(); fake.close(); await pool.end(); });

/* ------------------------------------------------------------------ */

test('signing in: store roles decide who gets the Store app', async () => {
  assert.ok(tok.store1 && tok.guard1 && tok.sup1 && tok.admin, 'role holders, supervisors and the top level get in');
  assert.equal(tok.oper1, undefined, 'an operator with no store role does not');
  const me = (await ok('store1', 'GET', '/me')).me;
  assert.deepEqual(me.caps, ['store']);
  assert.deepEqual((await ok('sup1', 'GET', '/me')).me.caps, ['indent']);
  assert.ok((await ok('admin', 'GET', '/me')).me.caps.includes('control'));
  assert.equal((await call('nobody', 'GET', '/me')).status, 401);

  /* The one sign-in page: a guard has no production forms and still signs in, to the Store only. */
  await commit(() => setPassword('guard1', 'gate-pass-1'));
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'guard1', password: 'gate-pass-1' } });
  const j = JSON.parse(r.body);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(j.apps, ['store']);
  assert.ok(j.store.st_tok && !j.store.sw_tok);
  const apps = JSON.parse((await app.inject({ method: 'POST', url: '/api/apps', payload: { st: j.store.st_tok } })).body);
  assert.deepEqual(apps.apps, ['store']);
  /* The owner keeps every app they had. */
  const own = JSON.parse((await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password: 'owner-pass-1' } })).body);
  assert.ok(own.apps.includes('forms') && own.apps.includes('admin') && own.apps.includes('store'), JSON.stringify(own.apps));
});

test('roles that check each other cannot be one person', async () => {
  await assert.rejects(core.setRoles('admin', 'store1', ['store', 'store_manager']), /cannot be the same person/);
  await assert.rejects(core.setRoles('admin', 'store1', ['store', 'purchase']), /cannot be the same person/);
  await assert.rejects(core.setRoles('admin', 'guard1', ['guard', 'store']), /cannot be the same person/);
  await assert.rejects(core.setRoles('admin', 'oper1', ['approver']), /Only an administrator/);
});

test('store roles are set on the person in the admin panel, by the top administrators only', async () => {
  /* The admin panel's own sign-in, for the top administrator and for an ordinary admin. */
  await commit(() => {
    const t = wb.tab(String(rt.global('FORMS_CFG').USERS_TAB))!;
    for (let r = 2; r <= t.lastRow(); r++) if (String(t.get(r, 1)) === 'admin2') t.set(r, 3, 'ALL');
    setPassword('admin2', 'admin2-pass-1');
  });
  const signIn = async (username: string, password: string) =>
    JSON.parse((await app.inject({ method: 'POST', url: '/api/login', payload: { username, password } })).body).store['levanto.admin.token'] as string;
  const top = await signIn('admin', 'owner-pass-1'), plain = await signIn('admin2', 'admin2-pass-1');
  assert.ok(top && plain);
  const panel = async (token: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown) => {
    const r = await app.inject({ method, url: '/api/admin' + url, headers: { authorization: 'Bearer ' + token }, payload: body as any });
    return { status: r.statusCode, json: JSON.parse(r.body) };
  };
  /* The page is told the roles and which of them clash; each person carries theirs. */
  const page = await panel(top, 'GET', '/users');
  assert.deepEqual(page.json.store.roles.map((r: any) => r.id).sort(), ['approver', 'guard', 'indent', 'maintenance', 'purchase', 'store', 'store_manager']);
  assert.deepEqual(page.json.users.find((u: any) => u.username === 'store1').store, ['store']);
  /* Roles that check each other are refused, and nothing is saved. */
  const clash = await panel(top, 'PATCH', '/users/store1', { store: { roles: ['store', 'store_manager'] } });
  assert.equal(clash.status, 400);
  assert.match(clash.json.error, /cannot be the same person/);
  assert.deepEqual(await core.rolesOf('store1'), ['store']);
  assert.equal((await panel(top, 'PATCH', '/users/oper1', { store: { roles: ['approver'] } })).status, 400, 'quotations only go to an administrator');
  /* Given and taken away. */
  const given = await panel(top, 'PATCH', '/users/oper1', { store: { roles: ['indent'] } });
  assert.equal(given.status, 200, JSON.stringify(given.json));
  assert.deepEqual(given.json.users.find((u: any) => u.username === 'oper1').store, ['indent']);
  assert.equal((await panel(top, 'PATCH', '/users/oper1', { store: { roles: [] } })).status, 200);
  assert.deepEqual(await core.rolesOf('oper1'), []);
  /* A new person with no production forms and a store role, in one go. */
  const made = await panel(top, 'POST', '/users', { username: 'guard2', display: 'Girdhari Guard', password: 'gate-pass-2', role: 'operator', forms: 'NONE', store: { roles: ['guard'] } });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.deepEqual(await core.rolesOf('guard2'), ['guard']);
  const first = JSON.parse((await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'guard2', password: 'gate-pass-2' } })).body);
  assert.deepEqual(first.apps, ['store']);

  /* The Store's settings and its two bots are kept in the admin panel, for the top administrators only. */
  assert.equal((await panel(plain, 'GET', '/store/settings')).status, 403);
  const set = await panel(top, 'GET', '/store/settings');
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.ok(set.json.values.usageFactor > 0 && set.json.defaults.usageFactor > 0 && set.json.health.stock_adds_up && Array.isArray(set.json.sections));
  assert.equal((await panel(plain, 'PUT', '/store/settings', { usageFactor: 9 })).status, 403);
  const changed = await panel(top, 'PUT', '/store/settings', { usageFactor: 3 });
  assert.equal(changed.json.values.usageFactor, 3);
  await panel(top, 'PUT', '/store/settings', { usageFactor: set.json.values.usageFactor });
  const bay = await panel(top, 'POST', '/store/sections', { name: 'Test bay' });
  assert.ok(bay.json.sections.some((x: any) => x.name === 'Test bay' && x.active));
  const off = await panel(top, 'POST', '/store/sections', { id: bay.json.sections.find((x: any) => x.name === 'Test bay').id, name: 'Test bay', active: false });
  assert.ok(off.json.sections.some((x: any) => x.name === 'Test bay' && !x.active));
  assert.equal((await panel(plain, 'POST', '/store/sections', { name: 'X' })).status, 403);
  for (const kind of ['store', 'quote']) {
    assert.equal((await panel(plain, 'PUT', '/telegram/store-bot/' + kind, { token: '111111111:' + 'C'.repeat(35) })).status, 403);
    const bad = await panel(top, 'PUT', '/telegram/store-bot/' + kind, { token: 'not a token' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /does not look like a bot token/);
  }
  assert.equal((await panel(top, 'PUT', '/telegram/store-bot/other', { token: '111111111:' + 'C'.repeat(35) })).status, 400);
  const tgPage = await panel(top, 'GET', '/reports');
  assert.deepEqual((tgPage.json.storeBots || []).map((b: any) => [b.id, b.set]), [['store', false], ['quote', false]]);
  /* The Store app itself no longer takes a bot token. */
  assert.equal((await call('admin', 'POST', '/control/bot', { token: '111111111:' + 'C'.repeat(35) })).status, 404);
  /* An ordinary admin is not shown store roles and cannot set them. */
  const theirs = await panel(plain, 'GET', '/users');
  assert.equal(theirs.json.store, null);
  assert.ok(theirs.json.users.every((u: any) => u.store === undefined));
  assert.equal((await panel(plain, 'PATCH', '/users/store1', { store: { roles: [] } })).status, 403);
  assert.deepEqual(await core.rolesOf('store1'), ['store']);
  /* Nor is there any way to set them from inside the Store app. */
  assert.equal((await call('admin', 'POST', '/control/people/store1/roles', { roles: [] })).status, 404);
});

test('item master: fields, search by number, name and slang, permissions', async () => {
  await newItem('GLV-01', 'Safety gloves', 20);
  await newItem('CAN-01', 'Chemical can', 0);
  await newItem('BRG-6204', 'Bearing 6204', 6, { slang: 'chakri bearing' });
  for (const q of ['GLV', 'gloves', 'wala', 'chakri', '6204']) {
    assert.ok((await ok('sup1', 'GET', '/items?q=' + q)).items.length >= 1, 'search ' + q);
  }
  await refused(409, 'mgr1', 'POST', '/items', { item_no: 'glv-01', name: 'Dup' }, /already in use/);
  await refused(403, 'store1', 'POST', '/items', { item_no: 'X-1', name: 'X' });
  await refused(403, 'sup1', 'POST', `/items/${items['GLV-01'].id}/adjust`, { qty: 5, reason: 'found' });
  /* A store person can never ask what a label holds. */
  await refused(403, 'store1', 'GET', '/labels?kind=items');
  assert.equal(JSON.stringify(await ok('store1', 'GET', '/items?q=GLV')).includes(items['GLV-01'].barcode), false);
  /* A guard picks material by name and is not shown stock. */
  assert.equal((await ok('guard1', 'GET', '/items?q=GLV')).items[0].on_hand, undefined);
});

test('stock never goes negative, and changes only through movements', async () => {
  const id = items['GLV-01'].id;
  await refused(409, 'mgr1', 'POST', `/items/${id}/adjust`, { qty: -21, reason: 'too many' }, /below zero/);
  await refused(400, 'mgr1', 'POST', `/items/${id}/adjust`, { qty: -1, reason: '' }, /reason/);
  assert.equal((await stockOf(id)).on_hand, 20);
  /* Going around the app is refused by the database itself. */
  await assert.rejects(pool.query('UPDATE st_stock SET on_hand = 999 WHERE item_id = $1', [id]), /only through a recorded movement/);
  await assert.rejects(pool.query('UPDATE st_stock SET reserved = 3 WHERE item_id = $1', [id]), /only through a reservation/);
  const who = (await pool.query(`SELECT id FROM st_people WHERE username = 'mgr1'`)).rows[0].id;
  await assert.rejects(pool.query(`INSERT INTO st_movements(item_id, kind, qty, person_id, reason) VALUES ($1,'manual',-500,$2,'x')`, [id, who]), /st_stock_not_negative/);
  await assert.rejects(pool.query('UPDATE st_movements SET qty = 1 WHERE item_id = $1', [id]), /not allowed/);
  await assert.rejects(pool.query('DELETE FROM st_movements WHERE item_id = $1', [id]), /not allowed/);
  await assert.rejects(pool.query('DELETE FROM st_items WHERE id = $1', [id]), /not allowed/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM st_stock_drift')).rows[0].n, 0);
});

test('manual adjustment: reason, log with old and new value, the top level told on Telegram', async () => {
  const id = items['GLV-01'].id, before = sent.length;
  await ok('mgr1', 'POST', `/items/${id}/adjust`, { qty: 4, reason: 'Found behind the rack' });
  assert.equal((await stockOf(id)).on_hand, 24);
  const l = (await pool.query(`SELECT * FROM st_log WHERE action = 'stock.adjust' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.deepEqual([l.old_val.on_hand, l.new_val.on_hand, l.actor, l.note], [20, 24, 'Meena Manager', 'Found behind the rack']);
  /* No bot yet: the in-app notice is there, nothing is queued for Telegram. */
  assert.ok((await ok('admin', 'GET', '/notifications')).notifications.some((n: any) => /Manual stock adjustment/.test(n.title)));
  await tgm.setBot('123456789:' + 'A'.repeat(35));
  await ok('mgr1', 'POST', `/items/${id}/adjust`, { qty: -4, reason: 'Counted again' });
  await tgm.flushOutbox();
  const msg = sent.slice(before).find((m) => m.method === 'sendMessage' && String(m.body.chat_id) === '9001');
  assert.ok(msg && /Manual stock adjustment/.test(msg.body.text) && /Counted again/.test(msg.body.text), 'sent to the top level');
});

test('the log cannot be edited or removed, and its chain is whole', async () => {
  await assert.rejects(pool.query(`UPDATE st_log SET actor = 'someone else' WHERE id = 1`), /not allowed/);
  await assert.rejects(pool.query('DELETE FROM st_log WHERE id = 1'), /not allowed/);
  await assert.rejects(pool.query('TRUNCATE st_log'), /not allowed/);
  assert.equal((await pool.query('SELECT st_log_broken_at() AS at')).rows[0].at, null);
  /* Tampering that gets past the triggers still shows: the chain breaks at that entry. */
  await pool.query('ALTER TABLE st_log DISABLE TRIGGER st_log_keep');
  await pool.query(`UPDATE st_log SET note = 'altered' WHERE id = 3`);
  assert.equal(String((await pool.query('SELECT st_log_broken_at() AS at')).rows[0].at), '3');
  await pool.query(`UPDATE st_log SET note = NULL WHERE id = 3`);
  await pool.query('ALTER TABLE st_log ENABLE TRIGGER st_log_keep');
  assert.equal((await pool.query('SELECT st_log_broken_at() AS at')).rows[0].at, null);
});

test('green slip: several items, purpose required, issue by scan only, original kept beside the change', async () => {
  const g = items['GLV-01'], b = items['BRG-6204'];
  await refused(400, 'sup1', 'POST', '/indents', { slip: 'green', section_id: sections.Pressing, purpose: '', lines: [{ item_id: g.id, qty: 2 }] }, /what the items are for/);
  await refused(403, 'store1', 'POST', '/indents', { slip: 'green', section_id: sections.Pressing, purpose: 'x', lines: [{ item_id: g.id, qty: 2 }] });
  /* While writing an indent a label can be scanned to add its item; a shelf label or a stranger's code is not one. */
  assert.equal((await ok('sup1', 'POST', '/scan', { barcode: g.barcode })).item.item_no, 'GLV-01');
  await refused(404, 'sup1', 'POST', '/scan', { barcode: 'NOT-A-LABEL' }, /not a store item/);
  await refused(403, 'guard1', 'POST', '/scan', { barcode: g.barcode });
  const ind = await greenSlip('sup1', [{ item_id: g.id, qty: 10 }, { desc: 'round thing for the press motor', qty: 1 }]);
  assert.match(ind.code, /^GS-\d{6}$/);
  assert.ok((await ok('store1', 'GET', '/notifications')).notifications.some((n: any) => n.title.includes(ind.code)));

  /* The store person changes the quantity and names the unknown item; who raised it cannot change. */
  let view = (await ok('store1', 'GET', '/indents/' + ind.id)).indent;
  const [l1, l2] = view.lines;
  await ok('store1', 'POST', '/indent-lines/' + l1.id, { qty: 6, remark: 'Only 6 can be spared' });
  await ok('store1', 'POST', '/indent-lines/' + l2.id, { item_id: b.id });
  view = (await ok('sup1', 'GET', '/indents/' + ind.id)).indent;
  assert.deepEqual([view.lines[0].asked_qty, view.lines[0].qty, view.lines[0].changed_by], [10, 6, 'Ramesh Store']);
  assert.deepEqual([view.lines[1].asked_desc, view.lines[1].name], ['round thing for the press motor', 'Bearing 6204']);
  await assert.rejects(pool.query('UPDATE st_indents SET raised_by = raised_by + 1 WHERE id = $1', [ind.id]), /cannot be changed/);
  await assert.rejects(pool.query('UPDATE st_indent_lines SET asked_qty = 1 WHERE id = $1', [l1.id]), /cannot be changed/);
  await refused(403, 'sup1', 'POST', '/indent-lines/' + l1.id, { qty: 9 });

  /* Issue: a label, not a pick. An item id is not accepted, a label not on the indent is rejected. */
  await refused(400, 'store1', 'POST', `/indents/${ind.id}/issue`, { item_id: g.id, qty: 1 }, /Scan the label/);
  await refused(409, 'store1', 'POST', `/indents/${ind.id}/issue`, { barcode: items['CAN-01'].barcode, qty: 1 }, /is not on GS-/);
  await refused(404, 'store1', 'POST', `/indents/${ind.id}/issue`, { barcode: 'GLV-01', qty: 1 }, /not a store item/);
  assert.equal((await ok('store1', 'POST', `/indents/${ind.id}/scan`, { barcode: g.barcode })).line.left, 6);
  /* A handheld scanner "types" its code; with Caps Lock on the letters arrive small. Still the same label. */
  assert.equal((await ok('store1', 'POST', `/indents/${ind.id}/scan`, { barcode: g.barcode.toLowerCase() })).line.left, 6);
  await refused(409, 'store1', 'POST', `/indents/${ind.id}/issue`, { barcode: g.barcode, qty: 7 }, /Only 6/);
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: g.barcode, qty: 6 });
  assert.equal((await stockOf(g.id)).on_hand, 14);
  const done = await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: b.barcode, qty: 1 });
  assert.equal(done.fulfilled, true);

  /* The raiser confirms on their own sign-in; nobody else can. */
  const waiting = (await ok('sup1', 'GET', '/confirmations')).issues;
  assert.equal(waiting.length, 2);
  await refused(403, 'store1', 'POST', `/issues/${waiting[0].id}/confirm`, {});
  await refused(403, 'admin', 'POST', `/issues/${waiting[0].id}/confirm`, {});
  await ok('sup1', 'POST', `/issues/${waiting[0].id}/confirm`, {});
  /* Received less than issued: recorded, and raised. */
  await refused(400, 'sup1', 'POST', `/issues/${waiting[1].id}/confirm`, { got_qty: 0 }, /what happened/);
  await ok('sup1', 'POST', `/issues/${waiting[1].id}/confirm`, { got_qty: 0, note: 'Never reached me' });
  assert.ok((await ok('admin', 'GET', '/control/flags?open=1&kind=dispute')).flags.length === 1);
});

test('two people issuing the same stock at the same moment: one succeeds', async () => {
  const it = await newItem('TAPE-01', 'Teflon tape', 5);
  const a = await greenSlip('sup1', [{ item_id: it.id, qty: 4 }]), b = await greenSlip('sup2', [{ item_id: it.id, qty: 4 }]);
  const [r1, r2] = await Promise.all([
    call('store1', 'POST', `/indents/${a.id}/issue`, { barcode: it.barcode, qty: 4 }),
    call('store2', 'POST', `/indents/${b.id}/issue`, { barcode: it.barcode, qty: 4 })
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.match([r1, r2].find((r) => r.status === 409)!.json.error, /not enough stock/);
  assert.equal((await stockOf(it.id)).on_hand, 1);
  /* Zero available cannot be issued at all. */
  await ok('store1', 'POST', `/indents/${r1.status === 200 ? b.id : a.id}/issue`, { barcode: it.barcode, qty: 1 });
  await refused(409, 'store1', 'POST', `/indents/${r1.status === 200 ? b.id : a.id}/issue`, { barcode: it.barcode, qty: 1 }, /not enough stock/);
  assert.equal((await stockOf(it.id)).on_hand, 0);
});

test('a save that arrives twice is carried out once', async () => {
  const it = await newItem('NUT-01', 'M8 nut', 50);
  const ind = await greenSlip('sup1', [{ item_id: it.id, qty: 10 }]);
  const h = { 'x-request-id': 'req-' + (++rid) };
  const r1 = await call('store2', 'POST', `/indents/${ind.id}/issue`, { barcode: it.barcode, qty: 3 }, h);
  const r2 = await call('store2', 'POST', `/indents/${ind.id}/issue`, { barcode: it.barcode, qty: 3 }, h);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  assert.equal(r1.json.issue_id, r2.json.issue_id);
  assert.equal((await stockOf(it.id)).on_hand, 47);
});

test('returns: no scan, never more than issued, the item cannot be changed, 5 days then closed', async () => {
  const it = items['NUT-01'];
  const ind = await greenSlip('sup1', [{ item_id: it.id, qty: 5 }]);
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: it.barcode, qty: 5 });
  const line = (await ok('store1', 'GET', '/indents/' + ind.id)).indent.lines[0];
  await refused(400, 'store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 1 }, /why/);
  await refused(409, 'store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 6, reason: 'extra' }, /Only 5/);
  await refused(403, 'sup1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 1, reason: 'extra' });
  const before = (await stockOf(it.id)).on_hand;
  await ok('store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 3, reason: 'Not needed' });
  await refused(409, 'store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 3, reason: 'again' }, /Only 2/);
  await ok('store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 2, reason: 'Not needed' });
  assert.equal((await stockOf(it.id)).on_hand, before + 5);
  /* A line of another indent is not accepted here. */
  const other = await greenSlip('sup1', [{ item_id: it.id, qty: 1 }]);
  await refused(400, 'store1', 'POST', `/indents/${other.id}/return`, { line_id: line.id, qty: 1, reason: 'x' });
  await assert.rejects(pool.query('UPDATE st_indent_lines SET returned = issued + 1 WHERE id = $1', [line.id]), /st_indent_lines_return_limit/);

  /* Five days after it was fulfilled the indent closes by itself, and takes no more returns. */
  await pool.query(`UPDATE st_indents SET fulfilled_at = now() - interval '6 days' WHERE id = $1`, [ind.id]);
  assert.ok(await core.tx(indents.closeOldIndents) >= 1);
  assert.equal((await ok('sup1', 'GET', '/indents/' + ind.id)).indent.status, 'closed');
  await refused(409, 'store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 1, reason: 'late' }, /closed/);
});

test('breakdown, red slip: reserved stock cannot go to anyone else; red slips first', async () => {
  const it = await newItem('BELT-A40', 'V-belt A40', 10);
  await refused(403, 'store1', 'POST', '/breakdowns', { section_id: sections.Oven });
  const bd = (await ok('sup1', 'POST', '/breakdowns', { section_id: sections.Oven, note: 'Belt snapped' })).breakdown;
  assert.match(bd.code, /^BD-/);
  assert.ok((await ok('maint1', 'GET', '/notifications')).notifications.some((n: any) => n.title.includes(bd.code)));
  /* Only maintenance raises red slips, and only under a breakdown. */
  await refused(403, 'sup1', 'POST', '/indents', { slip: 'red', breakdown_id: bd.id, purpose: 'x', lines: [{ item_id: it.id, qty: 1 }] });
  await refused(400, 'maint1', 'POST', '/indents', { slip: 'red', purpose: 'x', lines: [{ item_id: it.id, qty: 1 }] }, /belongs to a breakdown/);
  const red = (await ok('maint1', 'POST', '/indents', { slip: 'red', breakdown_id: bd.id, purpose: 'Replace belts', lines: [{ item_id: it.id, qty: 8 }] })).indent;
  assert.match(red.code, /^RS-/);
  assert.deepEqual(await stockOf(it.id), { on_hand: 10, reserved: 8 });
  const seen = (await ok('store1', 'GET', '/items?q=BELT')).items[0];
  assert.deepEqual([seen.on_hand, seen.reserved, seen.available], [10, 8, 2]);

  /* The store's queue shows the red slip first. */
  const green = await greenSlip('sup1', [{ item_id: it.id, qty: 5 }]);
  const queue = (await ok('store1', 'GET', '/indents?status=open')).indents;
  assert.equal(queue[0].code, red.code);
  /* A green slip waits while a red slip has stock ready for it. */
  await refused(409, 'store1', 'POST', `/indents/${green.id}/issue`, { barcode: it.barcode, qty: 2 }, /Red slip RS-.* is waiting/);
  await ok('store1', 'POST', `/indents/${red.id}/issue`, { barcode: it.barcode, qty: 3 });
  assert.deepEqual(await stockOf(it.id), { on_hand: 7, reserved: 5 });
  /* Going around the queue: only the unreserved quantity can ever leave for another indent. */
  await pool.query(`UPDATE st_indents SET created_at = created_at WHERE id = $1`, [green.id]);
  const person = (await pool.query(`SELECT id FROM st_people WHERE username = 'store1'`)).rows[0].id;
  await assert.rejects(pool.query(`INSERT INTO st_movements(item_id, kind, qty, person_id) VALUES ($1,'issue',-3,$2)`, [it.id, person]), /st_stock_reserved_fits/);
  await ok('store1', 'POST', `/indents/${red.id}/issue`, { barcode: it.barcode, qty: 5 });
  assert.deepEqual(await stockOf(it.id), { on_hand: 2, reserved: 0 });
  /* Now the green slip can have what is left: 2 of its 5. */
  await refused(409, 'store1', 'POST', `/indents/${green.id}/issue`, { barcode: it.barcode, qty: 3 }, /not enough stock/);
  await ok('store1', 'POST', `/indents/${green.id}/issue`, { barcode: it.barcode, qty: 2 });
  await refused(400, 'store1', 'POST', `/indents/${green.id}/finish`, {}, /why/);
  await ok('store1', 'POST', `/indents/${green.id}/finish`, { remark: 'No more in stock' });
  const g = (await ok('sup1', 'GET', '/indents/' + green.id)).indent;
  assert.deepEqual([g.status, g.lines[0].asked_qty, g.lines[0].qty, g.lines[0].issued], ['fulfilled', 5, 2, 2]);
  await ok('maint1', 'POST', `/breakdowns/${bd.id}/resolve`, { note: 'Belts replaced' });
});

test('red slip with not enough stock: reserves what there is, and the rest when it arrives', async () => {
  const it = await newItem('FUSE-10', '10A fuse', 3);
  const bd = (await ok('sup2', 'POST', '/breakdowns', { section_id: sections.Mixer })).breakdown;
  const red = (await ok('maint1', 'POST', '/indents', { slip: 'red', breakdown_id: bd.id, purpose: 'Panel', lines: [{ item_id: it.id, qty: 10 }] })).indent;
  assert.deepEqual(await stockOf(it.id), { on_hand: 3, reserved: 3 });
  assert.equal((await ok('store1', 'GET', '/indents/' + red.id)).indent.lines[0].short, 7);
  /* New stock (here a return on another indent would do the same; an adjustment is simplest). */
  await ok('mgr1', 'POST', `/items/${it.id}/adjust`, { qty: 5, reason: 'Found a box' });
  assert.deepEqual(await stockOf(it.id), { on_hand: 8, reserved: 8 });
  assert.equal((await ok('store1', 'GET', '/indents/' + red.id)).indent.lines[0].short, 2);
  /* A yellow slip cannot take reserved stock either. */
  const mt = (await ok('maint1', 'POST', '/maintenance', { section_id: sections.Mixer, about: 'Panel service', shutdown: true, shutdown_minutes: 90 })).maintenance;
  await refused(400, 'maint1', 'POST', '/maintenance', { section_id: sections.Mixer, about: 'x' }, /shut down/);
  await refused(403, 'sup1', 'POST', '/maintenance', { section_id: sections.Mixer, about: 'x', shutdown: false });
  const yellow = (await ok('maint1', 'POST', '/indents', { slip: 'yellow', maintenance_id: mt.id, purpose: 'Service', lines: [{ item_id: it.id, qty: 1 }] })).indent;
  assert.match(yellow.code, /^YS-/);
  await ok('store1', 'POST', `/indents/${red.id}/issue`, { barcode: it.barcode, qty: 8 });
  await refused(409, 'store1', 'POST', `/indents/${yellow.id}/issue`, { barcode: it.barcode, qty: 1 }, /not enough stock/);
  /* Resolving the breakdown lets go of whatever the red slip still wanted. */
  await ok('maint1', 'POST', `/breakdowns/${bd.id}/resolve`, { note: 'Done with 8' });
  assert.equal((await ok('maint1', 'GET', '/indents/' + red.id)).indent.status, 'fulfilled');
  assert.deepEqual(await stockOf(it.id), { on_hand: 0, reserved: 0 });
});

test('separation of duties on an indent: the raiser cannot issue; the top level can, on record', async () => {
  await core.setRoles('admin', 'store2', ['store', 'indent']);
  const it = items['NUT-01'];
  const own = await greenSlip('store2', [{ item_id: it.id, qty: 1 }]);
  await refused(403, 'store2', 'POST', `/indents/${own.id}/issue`, { barcode: it.barcode, qty: 1 }, /someone else has to issue/);
  await ok('store1', 'POST', `/indents/${own.id}/issue`, { barcode: it.barcode, qty: 1 });
  const mine = (await ok('admin', 'POST', '/indents', { slip: 'green', section_id: sections.Office, purpose: 'Test', lines: [{ item_id: it.id, qty: 1 }] })).indent;
  await ok('admin', 'POST', `/indents/${mine.id}/issue`, { barcode: it.barcode, qty: 1 });
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=override')).flags.length, 1);
  await core.setRoles('admin', 'store2', ['store']);
});

let listId = 0, plain: any, quoted: any;
test('purchase list: heart, recommended, shelf scan, one button sends and clears', async () => {
  const shelf = (await ok('mgr1', 'POST', '/shelves', { code: 'A-01', name: 'Rack A, row 1' })).shelf;
  await ok('mgr1', 'POST', `/items/${items['GLV-01'].id}`, { shelf_id: shelf.id });
  await ok('mgr1', 'POST', `/items/${items['CAN-01'].id}`, { shelf_id: shelf.id, needs_quotation: false });   // not the manager's call: ignored
  await ok('admin', 'POST', `/items/${items['GLV-01'].id}`, { needs_quotation: false });
  const zero = await newItem('ZERO-MIN', 'No minimum item', 0, { min_qty: 0, max_qty: 0 });
  const rec = (await ok('store1', 'GET', '/cart/recommended')).items;
  assert.ok(rec.some((r: any) => r.item_no === 'CAN-01' && r.low), 'below minimum is recommended');
  assert.ok(!rec.some((r: any) => r.item_no === 'ZERO-MIN'), 'never an item whose minimum is 0');
  assert.ok(rec.every((r: any) => r.min_qty > 0));
  void zero;
  await refused(403, 'sup1', 'GET', '/cart');
  await ok('store1', 'POST', '/cart', { item_id: items['BRG-6204'].id, source: 'heart' });
  /* The heart now asks how many first, so the item arrives with its quantity; the menu shows how many items wait on the list. */
  await ok('store1', 'POST', '/cart', { item_id: items['BRG-6204'].id, qty: 6, source: 'heart' });
  assert.equal((await ok('store1', 'GET', '/cart')).cart.find((l: any) => l.item_no === 'BRG-6204').qty, 6);
  assert.equal((await ok('store1', 'GET', '/me')).cart, 1);
  /* Hearting an item that is already on the list adds to what is there. */
  await ok('store1', 'POST', '/cart', { item_id: items['BRG-6204'].id, qty: 4, source: 'heart', add: true });
  assert.equal((await ok('store1', 'GET', '/cart')).cart.find((l: any) => l.item_no === 'BRG-6204').qty, 10);
  assert.equal((await ok('store1', 'GET', '/me')).cart, 1);
  assert.equal((await ok('sup1', 'GET', '/me')).cart, 0);
  const shelfCode = (await ok('mgr1', 'GET', '/labels?kind=shelves')).labels[0].barcode;
  assert.equal((await ok('store1', 'POST', '/cart/scan', { barcode: shelfCode })).added.length, 2);
  await refused(404, 'store1', 'POST', '/cart/scan', { barcode: 'nonsense' });
  await refused(400, 'store1', 'POST', '/cart/send', {}, /Type the quantity/);
  await ok('store1', 'POST', '/cart', { item_id: items['BRG-6204'].id, qty: 4 });
  await ok('store1', 'POST', '/cart', { item_id: items['GLV-01'].id, qty: 30 });
  await ok('store1', 'POST', '/cart', { item_id: items['CAN-01'].id, qty: 50 });
  const list = (await ok('store1', 'POST', '/cart/send', {})).list;
  assert.match(list.code, /^PL-/);
  listId = list.id;
  assert.equal((await ok('store1', 'GET', '/cart')).cart.length, 0);
  assert.equal((await ok('store1', 'GET', '/lists')).lists[0].lines, 3);
  assert.equal((await ok('store2', 'GET', '/lists')).lists.length, 0, 'a store person sees the lists they sent');
  assert.ok((await ok('purch1', 'GET', '/notifications')).notifications.some((n: any) => n.title.includes(list.code)));
});

let vendorA = 0, vendorB = 0;
test('vendors: GST number when GST is yes, category, items supplied', async () => {
  const cat = (await ok('purch1', 'GET', '/vendor-categories')).categories[0].id;
  await refused(400, 'purch1', 'POST', '/vendors', { name: 'Sharma Traders', location: 'Kishangarh', gst: true, gst_no: '', category_id: cat }, /GST number/);
  await refused(403, 'store1', 'POST', '/vendors', { name: 'X', category_id: cat });
  vendorA = (await ok('purch1', 'POST', '/vendors', { name: 'Sharma Traders', location: 'Kishangarh', gst: true, gst_no: '08ABCDE1234F1Z5', category_id: cat, items: [items['GLV-01'].id, items['CAN-01'].id] })).vendor.id;
  vendorB = (await ok('purch1', 'POST', '/vendors', { name: 'Jaipur Hardware', location: 'Jaipur', gst: false, category_id: cat, items: [items['CAN-01'].id, items['BRG-6204'].id] })).vendor.id;
  /* A vendor's name can be used once: not for another place, not in other capitals or spacing, not by renaming another vendor to it. */
  await refused(409, 'purch1', 'POST', '/vendors', { name: 'Jaipur Hardware', location: 'Ajmer', gst: false, category_id: cat }, /already a vendor named Jaipur Hardware \(Jaipur\)/);
  await refused(409, 'purch1', 'POST', '/vendors', { name: '  jaipur   HARDWARE ', location: 'Kota', gst: false, category_id: cat }, /already a vendor named/);
  await refused(409, 'purch1', 'POST', '/vendors', { id: vendorA, name: 'Jaipur hardware' }, /already a vendor named/);
  await ok('purch1', 'POST', '/vendors', { id: vendorB, location: 'Jaipur', items: [items['CAN-01'].id, items['BRG-6204'].id] });      // its own name is no clash
  /* A name held by a vendor taken out of use is still taken: that vendor is put back in use instead. */
  const gone = (await ok('purch1', 'POST', '/vendors', { name: 'Old Supplier', location: 'Beawar', gst: false, category_id: cat })).vendor.id;
  await ok('purch1', 'POST', '/vendors', { id: gone, active: false, cancel_reason: 'Closed down' });
  await refused(409, 'purch1', 'POST', '/vendors', { name: 'Old Supplier', location: 'Pali', gst: false, category_id: cat }, /taken out of use/);
  await ok('purch1', 'POST', '/vendors', { id: gone, active: true });
  await ok('purch1', 'POST', '/vendors', { id: gone, active: false, cancel_reason: 'Closed down' });
  assert.equal((await ok('purch1', 'GET', '/vendors?all=1')).vendors.filter((x: any) => /^(jaipur hardware|old supplier)$/i.test(x.name)).length, 2);
  const v = (await ok('purch1', 'GET', '/vendors/' + vendorA)).vendor;
  assert.equal(v.items.length, 2);
  /* One item can belong to many vendors. */
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM st_vendor_items WHERE item_id = $1', [items['CAN-01'].id])).rows[0].n, 2);
});

test('orders: one list becomes several orders and no line is lost', async () => {
  const lines = (await ok('purch1', 'GET', '/lists/pending')).lines;
  assert.equal(lines.length, 3);
  const by = (no: string) => lines.find((l: any) => l.item_no === no);
  await refused(403, 'store1', 'POST', '/orders', { lines: [{ list_line_id: by('GLV-01').id }] });
  /* Gloves need no quotation: vendor and rate, then straight on to dispatch. */
  plain = (await ok('purch1', 'POST', '/orders', { lines: [{ list_line_id: by('GLV-01').id }] })).order;
  let o = (await ok('purch1', 'GET', '/orders/' + plain.id)).order;
  assert.equal(o.needs_approval, false);
  await refused(409, 'purch1', 'POST', `/orders/${plain.id}/dispatch`, { expected_on: '2030-01-10', hub: 'dealer', vehicle_no: 'RJ01', revised: {} }, /not approved/);
  await ok('purch1', 'POST', `/orders/${plain.id}/place`, { vendor_id: vendorA, rates: { [o.lines[0].id]: 42.5 } });
  /* The other two need a quotation. Part of the cans only: the rest stays on the list. */
  quoted = (await ok('purch1', 'POST', '/orders', { lines: [{ list_line_id: by('CAN-01').id, qty: 40 }, { list_line_id: by('BRG-6204').id }] })).order;
  o = (await ok('purch1', 'GET', '/orders/' + quoted.id)).order;
  assert.equal(o.needs_approval, true);
  await refused(409, 'purch1', 'POST', `/orders/${quoted.id}/place`, { vendor_id: vendorA, rates: {} }, /need an approved quotation/);
  const left = (await ok('purch1', 'GET', '/lists/pending')).lines;
  assert.deepEqual(left.map((l: any) => [l.item_no, l.open_qty]), [['CAN-01', 10]]);
  await refused(409, 'purch1', 'POST', '/orders', { lines: [{ list_line_id: by('CAN-01').id, qty: 11 }] }, /Only 10/);
  /* The remaining 10 will not be bought: said so, with a reason, on the line itself. */
  await refused(400, 'purch1', 'POST', `/list-lines/${by('CAN-01').id}/drop`, {}, /why/);
  await ok('purch1', 'POST', `/list-lines/${by('CAN-01').id}/drop`, { reason: 'Enough with 40' });
  const list = (await ok('store1', 'GET', '/lists/' + listId)).list;
  assert.deepEqual(list.lines.map((l: any) => [l.item_no, l.qty, l.ordered, l.dropped, l.status]).sort(),
    [['BRG-6204', 4, 4, 0, 'ordered'], ['CAN-01', 50, 40, 10, 'ordered'], ['GLV-01', 30, 30, 0, 'ordered']]);
  await assert.rejects(pool.query('UPDATE st_purchase_list_lines SET qty = 1 WHERE list_id = $1', [listId]), /cannot be changed/);
});

test('quotations: several, editable until approved; approval on Telegram and in the app agree; never twice', async () => {
  const o = (await ok('purch1', 'GET', '/orders/' + quoted.id)).order;
  const [can, brg] = o.lines;
  await refused(400, 'purch1', 'POST', `/orders/${quoted.id}/submit`, {}, /Add at least one quotation/);
  const q1 = (await ok('purch1', 'POST', `/orders/${quoted.id}/quotation`, { vendor_id: vendorA, rates: { [can.id]: 110, [brg.id]: 300 }, note: '7 days' })).quotation.id;
  const q2 = (await ok('purch1', 'POST', `/orders/${quoted.id}/quotation`, { vendor_id: vendorB, rates: { [can.id]: 100, [brg.id]: 320 } })).quotation.id;
  const before = sent.length;
  await ok('purch1', 'POST', `/orders/${quoted.id}/submit`, {});
  await tgm.flushOutbox();
  /* Changed after it was sent: still allowed, and the admins get the new figures. */
  await ok('purch1', 'POST', `/orders/${quoted.id}/quotation`, { id: q2, vendor_id: vendorB, rates: { [can.id]: 95, [brg.id]: 320 } });
  await tgm.flushOutbox();
  const cards = sent.slice(before).filter((m) => m.method === 'sendMessage' && m.body.reply_markup && m.body.reply_markup.inline_keyboard);
  assert.deepEqual([...new Set(cards.map((c) => String(c.body.chat_id)))].sort(), ['9002', '9003'], 'only the admins chosen to receive quotations');
  /* One message for each quotation with its own Approve button, then one for the order with Send back. */
  const mine = cards.filter((c) => String(c.body.chat_id) === '9002').slice(-3);
  assert.match(mine[0].body.text, /quotation 1 of 2[\s\S]*Sharma Traders[\s\S]*Rates include GST[\s\S]*Total: ₹5,600/);
  assert.match(mine[1].body.text, /quotation 2 of 2[\s\S]*Jaipur Hardware[\s\S]*Total: ₹5,080/);
  assert.deepEqual(mine.map((c) => c.body.reply_markup.inline_keyboard[0][0].callback_data), [`ap:${quoted.id}:${q1}`, `ap:${quoted.id}:${q2}`, `sb:${quoted.id}`]);
  assert.match(mine[2].body.text, /2 quotations above/);
  /* What went out before the change was marked as replaced, and lost its buttons. */
  await tgm.flushOutbox();
  const stale = sent.slice(before).filter((m) => m.method === 'editMessageText' && /Replaced by the newer/.test(m.body.text));
  assert.ok(stale.length >= 6 && stale.every((e) => e.body.reply_markup.inline_keyboard.length === 0), 'three messages each for two admins');

  /* Who may decide: not the purchase person, not a plain user, not an unknown Telegram account. */
  await refused(403, 'purch1', 'POST', `/orders/${quoted.id}/decide`, { action: 'approve', quotation_id: q1 });
  await refused(403, 'store1', 'POST', `/orders/${quoted.id}/decide`, { action: 'approve', quotation_id: q1 });
  const press = (from: number, data: string) => tgm.handleUpdate({ callback_query: { id: 'cb' + Math.random(), from: { id: from }, data } });
  let n = sent.length;
  await press(7777, `ap:${quoted.id}:${q2}`);
  assert.match(sent[n].body.text, /not set up to approve/);
  assert.equal((await ok('purch1', 'GET', '/orders/' + quoted.id)).order.status, 'awaiting');
  /* The top level's own Telegram is not on the list of approvers either... */
  await core.setRoles('admin', 'admin', []);
  /* ...but the top level may still decide; here an approving admin presses the button. */
  n = sent.length;
  await press(9002, `ap:${quoted.id}:${q2}`);
  assert.match(sent[n].body.text, /approved: Jaipur Hardware/);
  let done = (await ok('purch1', 'GET', '/orders/' + quoted.id)).order;
  assert.deepEqual([done.status, done.vendor, done.decided_by, done.lines[0].rate], ['approved', 'Jaipur Hardware', 'Asha Admin', 95]);
  /* A second press, and the other admin in the app, are told it is done; nothing changes. */
  n = sent.length;
  await press(9002, `ap:${quoted.id}:${q1}`);
  assert.match(sent[n].body.text, /already decided by Asha Admin/);
  await refused(409, 'admin3', 'POST', `/orders/${quoted.id}/decide`, { action: 'approve', quotation_id: q1 }, /already decided by Asha Admin/);
  done = (await ok('purch1', 'GET', '/orders/' + quoted.id)).order;
  assert.equal(done.vendor, 'Jaipur Hardware');
  /* Every card that went out now says how it ended, and has no buttons. */
  await tgm.flushOutbox();
  const edits = sent.filter((m) => m.method === 'editMessageText' && /Approved by Asha Admin/.test(m.body.text));
  assert.ok(edits.length >= 6 && edits.every((e) => e.body.reply_markup.inline_keyboard.length === 0));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM st_tg_messages WHERE order_id = $1', [quoted.id])).rows[0].n, 0, 'nothing is left to press');
  /* Locked: by the app, and by the database. */
  await refused(409, 'purch1', 'POST', `/orders/${quoted.id}/quotation`, { id: q1, vendor_id: vendorA, rates: { [can.id]: 1, [brg.id]: 1 } }, /locked/);
  await assert.rejects(pool.query('UPDATE st_quotation_lines SET rate = 1 WHERE quotation_id = $1', [q1]), /locked/);
  await assert.rejects(pool.query(`UPDATE st_quotations SET note = 'x' WHERE id = $1`, [q1]), /locked/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM st_prices WHERE order_id = $1', [quoted.id])).rows[0].n, 2);
});

test('send back from Telegram asks for the reason and puts the order back with purchase', async () => {
  await ok('store1', 'POST', '/cart', { item_id: items['FUSE-10'].id, qty: 20 });
  await ok('store1', 'POST', '/cart/send', {});
  const line = (await ok('purch1', 'GET', '/lists/pending')).lines[0];
  const o = (await ok('purch1', 'POST', '/orders', { lines: [{ list_line_id: line.id }] })).order;
  const ol = (await ok('purch1', 'GET', '/orders/' + o.id)).order.lines[0];
  await ok('purch1', 'POST', `/orders/${o.id}/quotation`, { vendor_id: vendorA, rates: { [ol.id]: 12 } });
  await ok('purch1', 'POST', `/orders/${o.id}/submit`, {});
  await tgm.handleUpdate({ callback_query: { id: 'x1', from: { id: 9003 }, data: 'sb:' + o.id } });
  assert.equal((await ok('purch1', 'GET', '/orders/' + o.id)).order.status, 'awaiting', 'nothing happens until the reason is given');
  await tgm.handleUpdate({ message: { chat: { id: 9003, type: 'private' }, text: 'Get one more quotation' } });
  const back = (await ok('purch1', 'GET', '/orders/' + o.id)).order;
  assert.deepEqual([back.status, back.sent_back_note], ['sent_back', 'Get one more quotation']);
  /* Revised and sent again, then approved in the app; a price above the last one would be raised (first purchase: no flag). */
  await ok('purch1', 'POST', `/orders/${o.id}/quotation`, { vendor_id: vendorB, rates: { [ol.id]: 11 } });
  await ok('purch1', 'POST', `/orders/${o.id}/submit`, {});
  const qs = (await ok('admin3', 'GET', '/orders/' + o.id)).order.quotations;
  await ok('admin3', 'POST', `/orders/${o.id}/decide`, { action: 'approve', quotation_id: qs[1].id });
  await ok('purch1', 'POST', `/orders/${o.id}/cancel`, { reason: 'Vendor closed' });
  assert.equal((await ok('purch1', 'GET', '/lists/pending')).lines[0].item_no, 'FUSE-10', 'a cancelled order returns its lines to the list');
});

test('quotations: GST, a quotation for some items only, parts approved separately, sent by themselves, a bot of their own', async () => {
  const a = await newItem('QT-A', 'Quote item A', 0), b = await newItem('QT-B', 'Quote item B', 0);
  await ok('store1', 'POST', '/cart', { item_id: a.id, qty: 10 });
  await ok('store1', 'POST', '/cart', { item_id: b.id, qty: 4 });
  await ok('store1', 'POST', '/cart/send', {});
  const pend = (await ok('purch1', 'GET', '/lists/pending')).lines.filter((l: any) => ['QT-A', 'QT-B'].includes(l.item_no));
  const o = (await ok('purch1', 'POST', '/orders', { lines: pend.map((l: any) => ({ list_line_id: l.id })) })).order;
  const view = async (who = 'purch1', id = o.id) => (await ok(who, 'GET', '/orders/' + id)).order;
  const [la, lb] = (await view()).lines;

  /* The quotations' own bot: it must be a bot of its own, and from then on quotations leave from it. */
  await assert.rejects(tgm.setBot('123456789:' + 'A'.repeat(35), 'quote'), /already the store bot/);
  await tgm.setBot('987654321:' + 'B'.repeat(35), 'quote');
  assert.equal(tgm.botPublic('quote').username, 'lev_quote_bot');
  assert.equal((await ok('admin2', 'GET', '/me')).telegram.quoteBot, 'lev_quote_bot');
  assert.equal((await ok('purch1', 'GET', '/me')).telegram.quoteBot, '', 'only those who approve are pointed to it');
  assert.match((await ok('admin2', 'POST', '/telegram/link', { bot: 'quote' })).url, /t\.me\/lev_quote_bot\?start=/);
  await refused(403, 'purch1', 'POST', '/telegram/link', { bot: 'quote' });

  /* A quotation needs a rate for at least one item, and a known GST slab when its rates are without GST. */
  await refused(400, 'purch1', 'POST', `/orders/${o.id}/quotation`, { vendor_id: vendorA, rates: {} }, /at least one item/);
  await refused(400, 'purch1', 'POST', `/orders/${o.id}/quotation`, { vendor_id: vendorA, rates: { [la.id]: 100 }, gst_mode: 'excl', gst_pct: 17 }, /GST slab/);
  const photo = (await upload('purch1', 'quotation')).json.file.id;
  const post = async (body: any) => (await ok('purch1', 'POST', `/orders/${o.id}/quotation`, body)).quotation.id;
  const q1 = await post({ vendor_id: vendorA, rates: { [la.id]: 100 }, gst_mode: 'excl', gst_pct: 18, files: [photo] });   // item A only, without GST
  const q2 = await post({ vendor_id: vendorB, rates: { [lb.id]: 50 } });                                                    // item B only, GST included
  const q3 = await post({ vendor_id: vendorB, rates: { [la.id]: 120, [lb.id]: 45 }, note: 'Both together' });               // both
  const qs = (await view()).quotations;
  assert.deepEqual(qs.map((q: any) => [q.gst_mode, q.gst_pct, q.amount, q.gst, q.total]), [['excl', 18, 1000, 180, 1180], ['incl', 0, 200, 0, 200], ['incl', 0, 1380, 0, 1380]]);

  /* Left unsent: they go for approval by themselves, once they have sat for a while. */
  assert.equal((await view()).status, 'draft');
  await core.tx((c: any) => purchase.autoSubmit(c, 10));
  assert.equal((await view()).status, 'draft', 'not while they are still being typed');
  const before = sent.length;
  await core.tx((c: any) => purchase.autoSubmit(c, 0));
  assert.equal((await view()).status, 'awaiting');
  assert.equal((await pool.query(`SELECT actor FROM st_log WHERE action = 'order.submit' AND ref = $1`, [o.code])).rows[0].actor, 'system');
  await tgm.flushOutbox();
  const out = sent.slice(before).filter((m) => /^send/.test(m.method) && m.bot.startsWith('987'));
  assert.equal(out.length, 8, 'three quotations and the order, to each of two admins, from the quotations bot');
  assert.ok(!sent.slice(before).some((m) => !m.bot.startsWith('987') && String(m.body.text || m.body.caption || '').includes(o.code)), 'none of it from the store bot');
  assert.deepEqual([...new Set(out.map((m) => String(m.body.chat_id)))].sort(), ['9002', '9003']);
  /* The quotation with a photo is one message: the photo, the text under it, and its button. */
  const pic = out.find((m) => m.method === 'sendPhoto' && String(m.body.chat_id) === '9002')!;
  assert.match(pic.body.caption, /quotation 1 of 3[\s\S]*Sharma Traders[\s\S]*Quote item A: 10 pcs × ₹100 = ₹1,000[\s\S]*For 1 of the order's 2 items[\s\S]*Rates without GST: ₹1,000[\s\S]*GST 18%: ₹180[\s\S]*Total: ₹1,180/);
  assert.equal(pic.body.reply_markup.inline_keyboard[0][0].callback_data, `ap:${o.id}:${q1}`);
  assert.equal(pic.body.parse_mode, 'HTML');

  /* Approving the quotation for item A, on the quotations bot: item A leaves as an order of its own for that vendor. */
  const press = (from: number, data: string) => tgm.handleUpdate({ callback_query: { id: 'q' + Math.random(), from: { id: from }, data } }, 'quote');
  let n = sent.length;
  await press(9002, `ap:${o.id}:${q1}`);
  assert.match(sent[n].body.text, /PO-\d+ approved: Sharma Traders \(part of /);
  let rest = await view();
  assert.deepEqual([rest.status, rest.lines.map((l: any) => l.item_no), rest.parts.length], ['awaiting', ['QT-B'], 1]);
  const part = await view('purch1', rest.parts[0].id);
  assert.deepEqual([part.status, part.vendor, part.parent.code, part.lines.map((l: any) => [l.item_no, l.rate]), part.total],
    ['approved', 'Sharma Traders', o.code, [['QT-A', 118]], 1180], 'bought at the rate with GST');
  assert.equal(part.quotations[0].status, 'selected');
  assert.equal((await pool.query('SELECT rate::float8 AS rate FROM st_prices WHERE order_id = $1', [part.id])).rows[0].rate, 118);
  /* The other quotations lose item A; none is thrown away while it still covers something. */
  assert.deepEqual(rest.quotations.map((q: any) => [q.id, q.status, Object.keys(q.rates).map(Number), q.total]), [[q2, 'open', [lb.id], 200], [q3, 'open', [lb.id], 180]]);
  /* Pressed again, and tried in the app: it is done. */
  n = sent.length;
  await press(9003, `ap:${o.id}:${q1}`);
  assert.match(sent[n].body.text, /already decided/);
  await refused(409, 'admin3', 'POST', `/orders/${o.id}/decide`, { action: 'approve', quotation_id: q1 }, /already decided/);
  /* The photo message says how it ended; the approvers get what is left, afresh. */
  n = sent.length;
  await tgm.flushOutbox();
  const after = sent.slice(n);
  assert.ok(after.some((m) => m.method === 'editMessageCaption' && /Asha Admin approved Sharma Traders/.test(m.body.caption) && m.body.reply_markup.inline_keyboard.length === 0));
  assert.ok(after.some((m) => m.method === 'sendMessage' && /quotation 1 of 2[\s\S]*Jaipur Hardware/.test(m.body.text)));

  /* The rest is approved in the app: it covers everything that is left, so the order itself is approved. */
  await ok('admin3', 'POST', `/orders/${o.id}/decide`, { action: 'approve', quotation_id: q3 });
  rest = await view();
  assert.deepEqual([rest.status, rest.vendor, rest.lines.map((l: any) => [l.item_no, l.rate]), rest.quotations.map((q: any) => q.status)],
    ['approved', 'Jaipur Hardware', [['QT-B', 45]], ['passed', 'selected']]);
  await assert.rejects(pool.query(`UPDATE st_quotations SET note = 'x' WHERE id = $1`, [q1]), /locked/);
  /* Both items are ordered on the list they came from, each on its own order. */
  const mineOnList = (await ok('store1', 'GET', '/lists/' + pend[0].list_id)).list.lines.filter((l: any) => ['QT-A', 'QT-B'].includes(l.item_no));
  assert.deepEqual(mineOnList.map((l: any) => l.status), ['ordered', 'ordered']);

  /* Sent back: it does not go again by itself until a quotation has been changed. */
  await ok('store1', 'POST', '/cart', { item_id: a.id, qty: 2 });
  await ok('store1', 'POST', '/cart/send', {});
  const again = (await ok('purch1', 'GET', '/lists/pending')).lines.find((l: any) => l.item_no === 'QT-A');
  const o2 = (await ok('purch1', 'POST', '/orders', { lines: [{ list_line_id: again.id }] })).order;
  const l2 = (await view('purch1', o2.id)).lines[0];
  const first = (await ok('purch1', 'POST', `/orders/${o2.id}/quotation`, { vendor_id: vendorA, rates: { [l2.id]: 99 } })).quotation.id;
  await ok('purch1', 'POST', `/orders/${o2.id}/submit`, {});
  await ok('admin2', 'POST', `/orders/${o2.id}/decide`, { action: 'send_back', note: 'Too dear' });
  await core.tx((c: any) => purchase.autoSubmit(c, 0));
  assert.equal((await view('purch1', o2.id)).status, 'sent_back');
  await ok('purch1', 'POST', `/orders/${o2.id}/quotation`, { id: first, vendor_id: vendorA, rates: { [l2.id]: 90 } });
  await core.tx((c: any) => purchase.autoSubmit(c, 0));
  assert.equal((await view('purch1', o2.id)).status, 'awaiting');
  await ok('purch1', 'POST', `/orders/${o2.id}/cancel`, { reason: 'Test over' });
  await tgm.clearBot('quote');
  await tgm.flushOutbox();
});

test('dispatch: date, hub, vehicle, revised quantities; no mode of transport', async () => {
  const o = (await ok('purch1', 'GET', '/orders/' + quoted.id)).order;
  const [can, brg] = o.lines;
  await refused(400, 'purch1', 'POST', `/orders/${quoted.id}/dispatch`, { expected_on: '2030-01-10', hub: 'train', vehicle_no: 'RJ14GA1234', revised: { [can.id]: 40, [brg.id]: 4 } }, /dealer, or from Jaipur/);
  await refused(403, 'store1', 'POST', `/orders/${quoted.id}/dispatch`, { expected_on: '2030-01-10', hub: 'jaipur', vehicle_no: 'RJ14GA1234', revised: { [can.id]: 40, [brg.id]: 4 } });
  /* The vendor sends 36 cans, not 40: the 4 not sent go back onto the list. */
  await ok('purch1', 'POST', `/orders/${quoted.id}/dispatch`, { expected_on: '2030-01-10', hub: 'jaipur', vehicle_no: 'rj14 ga 1234', revised: { [can.id]: 36, [brg.id]: 4 } });
  const d = (await ok('store1', 'GET', '/orders/' + quoted.id)).order;
  assert.deepEqual([d.status, d.hub, d.vehicle_no], ['dispatched', 'jaipur', 'RJ14 GA 1234']);
  assert.equal(d.lines[0].rate, undefined, 'the store does not see rates');
  const again = (await ok('purch1', 'GET', '/lists/pending')).lines.find((l: any) => l.item_no === 'CAN-01');
  assert.equal(again.open_qty, 4);
  const g = (await ok('purch1', 'GET', '/orders/' + plain.id)).order;
  await ok('purch1', 'POST', `/orders/${plain.id}/dispatch`, { expected_on: '2030-01-11', hub: 'dealer', vehicle_no: 'RJ01AB0001', revised: { [g.lines[0].id]: 30 } });
});

let gp1: any, invoiceFile = '';
async function upload(user: string, kind: string, name = 'invoice.jpg', type = 'image/jpeg'): Promise<any> {
  const boundary = '----t' + Date.now();
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url: '/api/store/files?kind=' + kind, headers: { authorization: 'Bearer ' + tok[user], 'content-type': 'multipart/form-data; boundary=' + boundary }, payload: body });
  return { status: r.statusCode, json: JSON.parse(r.body) };
}

test('gate register: the store person never sees the guard\'s figures', async () => {
  await refused(403, 'store1', 'POST', '/gate', { vendor_id: vendorB, lines: [{ item_id: items['CAN-01'].id, qty: 1 }] });
  await refused(400, 'guard1', 'POST', '/gate', { vendor_id: vendorB, invoice_no: 'INV-7', no_invoice: true, lines: [{ item_id: items['CAN-01'].id, qty: 1 }] }, /Either/);
  /* The guard counts 34 cans (the store will say 36) and 4 bearings, and the truck came without an invoice. */
  gp1 = (await ok('guard1', 'POST', '/gate', { vendor_id: vendorB, no_invoice: true, vehicle_no: 'RJ14GA1234', lines: [{ item_id: items['CAN-01'].id, qty: 34 }, { item_id: items['BRG-6204'].id, qty: 4 }] })).entry;
  assert.match(gp1.code, /^GP-/);
  const mine = (await ok('guard1', 'GET', '/gate')).entries[0];
  assert.equal(mine.lines[0].qty, 34);

  /* Everything a store person can reach, searched for the guard's numbers and words. */
  const seen: string[] = [];
  for (const url of ['/receivable', '/notifications', '/orders', '/orders/' + quoted.id, '/lists', '/invoices', '/me', '/items?q=CAN', '/indents?status=open', '/scrap', '/vendors']) {
    const r = await call('store1', 'GET', url);
    if (r.status === 200) seen.push(r.text);
  }
  const all = seen.join('\n');
  assert.ok(all.includes(gp1.code), 'the store sees that the gate pass exists');
  const open = (await ok('store1', 'GET', '/receivable')).gate.find((g: any) => g.id === gp1.id);
  assert.deepEqual(Object.keys(open).sort(), ['at', 'code', 'id', 'no_invoice']);
  for (const url of ['/gate', '/control/gate', '/control/flags', '/control/dashboard', '/control/log', '/control/flags/1']) await refused(403, 'store1', 'GET', url);
  /* Not in the log either, for anyone the log might be shown to later. */
  const logged = (await pool.query(`SELECT new_val::text AS t FROM st_log WHERE action = 'gate.in'`)).rows.map((r) => r.t).join();
  assert.equal(/34|Jaipur|RJ14/.test(logged), false);
  /* Nor through the files route, nor by guessing ids. */
  await refused(403, 'store1', 'POST', `/gate/${gp1.id}/invoice`, { invoice_no: 'X' });
});

test('receiving: against a gate pass, never more than was sent, invoice photo or expected date', async () => {
  const o = (await ok('store1', 'GET', '/receivable')).orders.find((x: any) => x.id === quoted.id);
  const [can, brg] = o.lines;
  assert.equal(can.balance, 36);
  const base = { order_id: quoted.id, gate_id: gp1.id };
  await refused(400, 'store1', 'POST', '/receive', { ...base, lines: [{ order_line_id: can.id, qty: 36 }] }, /invoice photo, or give the date/);
  await refused(409, 'store1', 'POST', '/receive', { ...base, invoice_expected: '2030-01-12', lines: [{ order_line_id: can.id, qty: 37 }] }, /Only 36/);
  await refused(400, 'store1', 'POST', '/receive', { order_id: quoted.id, invoice_expected: '2030-01-12', lines: [{ order_line_id: can.id, qty: 1 }] }, /Choose the gate pass/);
  await refused(403, 'purch1', 'POST', '/receive', { ...base, invoice_expected: '2030-01-12', lines: [{ order_line_id: can.id, qty: 1 }] });
  await assert.rejects(pool.query('UPDATE st_order_lines SET received = revised_qty + 1 WHERE id = $1', [can.id]), /st_order_lines_receive_limit/);

  const beforeStock = (await stockOf(items['CAN-01'].id)).on_hand;
  const rc = (await ok('store1', 'POST', '/receive', { ...base, invoice_expected: '2030-01-12', lines: [{ order_line_id: can.id, qty: 36 }, { order_line_id: brg.id, qty: 3 }] })).receipt;
  assert.match(rc.code, /^RC-/);
  assert.equal(rc.order_received, false, 'one bearing is still to come: the balance stays open on the order');
  assert.equal((await stockOf(items['CAN-01'].id)).on_hand, beforeStock + 36, 'what is received is what goes into stock');
  await refused(409, 'store1', 'POST', '/receive', { ...base, invoice_expected: '2030-01-12', lines: [{ order_line_id: brg.id, qty: 1 }] }, /already received against/);

  /* The comparison: cans 34 against 36, bearings 4 against 3. Raised, with both sides, for the top level only. */
  const flags = (await ok('admin', 'GET', '/control/flags?open=1&kind=gate_mismatch')).flags;
  assert.equal(flags.length, 1);
  const f = (await ok('admin', 'GET', '/control/flags/' + flags[0].id)).flag;
  assert.equal(f.detail.differences.length, 2);
  assert.match(f.detail.differences.join(' | '), /guard counted 34, store received 36/);
  assert.ok(f.history.some((h: any) => h.action === 'receipt'), 'the flag links to its history');

  /* The balance: received later with no gate entry (raised at once), or closed with a reason. */
  const rc2 = (await ok('store1', 'POST', '/receive', { order_id: quoted.id, no_gate: true, invoice_expected: '2030-01-12', lines: [{ order_line_id: brg.id, qty: 1 }] })).receipt;
  assert.equal(rc2.order_received, true);
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=receipt_no_gate')).flags.length, 1);
  assert.equal((await ok('purch1', 'GET', '/orders/' + quoted.id)).order.status, 'received');

  /* The gloves: 25 of 30 come; purchase closes the balance of 5 with a reason. */
  const g = (await ok('store1', 'GET', '/receivable')).orders.find((x: any) => x.id === plain.id);
  const gp2 = (await ok('guard1', 'POST', '/gate', { vendor_id: vendorA, invoice_no: 'ST/118', lines: [{ item_id: items['GLV-01'].id, qty: 25 }] })).entry;
  const up = await upload('store1', 'invoice');
  assert.equal(up.status, 200, JSON.stringify(up.json));
  invoiceFile = up.json.file.id;
  await ok('store1', 'POST', '/receive', { order_id: plain.id, gate_id: gp2.id, invoice_file: invoiceFile, lines: [{ order_line_id: g.lines[0].id, qty: 25 }] });
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=gate_mismatch')).flags.length, 1, 'guard and store agree: nothing raised');
  await refused(400, 'purch1', 'POST', `/order-lines/${g.lines[0].id}/close`, {}, /why/);
  await ok('purch1', 'POST', `/order-lines/${g.lines[0].id}/close`, { reason: 'Vendor will not send the rest' });
  assert.equal((await ok('purch1', 'GET', '/orders/' + plain.id)).order.status, 'received');
  const closed = (await ok('guard1', 'GET', '/gate')).entries.find((e: any) => e.id === gp2.id);
  assert.ok(closed.closed_at, 'received and invoiced: the gate entry is closed');
});

test('invoices: the gate entry stays open until the invoice is in; reminder on the day; raised when late', async () => {
  let e = (await ok('guard1', 'GET', '/gate')).entries.find((x: any) => x.id === gp1.id);
  assert.equal(e.closed_at, null, 'came without invoice: still open');
  const due = (await ok('store1', 'GET', '/invoices')).receipts;
  assert.equal(due.length, 2);
  await pool.query(`UPDATE st_receipts SET invoice_expected = CURRENT_DATE WHERE id = $1`, [due[0].id]);
  await core.tx(gate.invoiceClock);
  assert.ok((await ok('store1', 'GET', '/notifications')).notifications.some((n: any) => /Invoice due today/.test(n.title)));
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=invoice_missing')).flags.length, 0);
  await pool.query(`UPDATE st_receipts SET invoice_expected = CURRENT_DATE - 1 WHERE id = $1`, [due[0].id]);
  await core.tx(gate.invoiceClock); await core.tx(gate.invoiceClock);
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=invoice_missing')).flags.length, 1, 'raised once');
  const up = await upload('store1', 'invoice');
  await ok('store1', 'POST', `/receipts/${due[0].id}/invoice`, { file: up.json.file.id });
  e = (await ok('guard1', 'GET', '/gate')).entries.find((x: any) => x.id === gp1.id);
  assert.ok(e.closed_at, 'the invoice is attached: the entry closes');
  /* An invoice is not for anyone who has its address. */
  assert.equal((await app.inject({ method: 'GET', url: '/api/store/files/' + invoiceFile })).statusCode, 401);
  await refused(403, 'sup1', 'GET', '/files/' + invoiceFile);
  assert.equal((await call('purch1', 'GET', '/files/' + invoiceFile)).status, 200);
  /* A delivery the guard let in that nobody received. */
  const lost = (await ok('guard1', 'POST', '/gate', { dealer: 'Unknown tempo', lines: [{ material: 'cartons', qty: 3 }] })).entry;
  await pool.query(`UPDATE st_gate_entries SET at = now() - interval '25 hours' WHERE id = $1`, [lost.id]);
  await core.tx(gate.gateClock);
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=gate_no_receipt')).flags.length, 1);
});

test('price history, and a purchase above the last rate is raised', async () => {
  const hist = (await ok('purch1', 'GET', `/items/${items['CAN-01'].id}/prices`)).prices;
  assert.deepEqual([hist[0].rate, hist[0].vendor], [95, 'Jaipur Hardware']);
  await ok('store1', 'POST', '/cart', { item_id: items['GLV-01'].id, qty: 10 });
  await ok('store1', 'POST', '/cart/send', {});
  const line = (await ok('purch1', 'GET', '/lists/pending')).lines.find((l: any) => l.item_no === 'GLV-01');
  assert.equal(line.last.rate, 42.5);
  const o = (await ok('purch1', 'POST', '/orders', { lines: [{ list_line_id: line.id }] })).order;
  const ol = (await ok('purch1', 'GET', '/orders/' + o.id)).order.lines[0];
  await ok('purch1', 'POST', `/orders/${o.id}/place`, { vendor_id: vendorB, rates: { [ol.id]: 48 } });
  const flags = (await ok('admin', 'GET', '/control/flags?open=1&kind=price_up')).flags;
  assert.equal(flags.length, 1);
  assert.match(flags[0].title, /48.*last time.*42\.5/);
  await assert.rejects(pool.query('UPDATE st_prices SET rate = 1'), /not allowed/);
});

test('scrap: expected = opening + issued - returned - sold; a sale above it is blocked and raised', async () => {
  const can = items['CAN-01'];
  await refused(403, 'guard1', 'POST', '/scrap', { name: 'Empty can', opening: 0 });
  const scrap = (await ok('mgr1', 'POST', '/scrap', { name: 'Empty can', unit: 'pcs' })).scrap.id;
  await ok('admin', 'POST', `/items/${can.id}`, { scrap_item_id: scrap });
  const expected = async () => (await ok('mgr1', 'GET', '/scrap')).scrap.find((s: any) => s.id === scrap).expected;
  /* The example in the brief: cans arrive (36 are in stock), 25 are issued: expected scrap is 25. */
  assert.equal((await stockOf(can.id)).on_hand, 36);
  const ind = await greenSlip('sup1', [{ item_id: can.id, qty: 25 }], 'Resin');
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: can.barcode, qty: 25 });
  assert.equal(await expected(), 25);
  /* The supervisor does not hand in scrap to get new items: nothing was asked of them. */
  /* The guard sells 20: buyer, quantity, rate; the total is worked out. 5 must remain. */
  await refused(403, 'store1', 'POST', '/scrap/sale', { scrap_item_id: scrap, buyer: 'X', qty: 1, rate: 1 });
  const sale = (await ok('guard1', 'POST', '/scrap/sale', { scrap_item_id: scrap, buyer: 'Kabadi Traders', qty: 20, rate: 12.5 })).sale;
  assert.equal(sale.total, 250);
  assert.equal(await expected(), 5);
  /* Selling 6 of the 5: blocked, nothing saved, and raised. */
  await refused(409, 'guard1', 'POST', '/scrap/sale', { scrap_item_id: scrap, buyer: 'Kabadi Traders', qty: 6, rate: 12.5 }, /more Empty can than there should be/);
  assert.equal(await expected(), 5);
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=scrap')).flags.length, 1);
  /* A return of a linked item takes it out of expected scrap again. */
  const line = (await ok('store1', 'GET', '/indents/' + ind.id)).indent.lines[0];
  await ok('store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 2, reason: 'Unopened' });
  assert.equal(await expected(), 3);
  /* The guard is not told how much there should be. */
  assert.equal((await ok('guard1', 'GET', '/scrap')).scrap[0].expected, undefined);
  /* Checked against a count at any time: a difference is raised. */
  await refused(403, 'guard1', 'POST', '/scrap/check', { scrap_item_id: scrap, counted: 3 });
  assert.equal((await ok('mgr1', 'POST', '/scrap/check', { scrap_item_id: scrap, counted: 3 })).check.diff, 0);
  assert.equal((await ok('mgr1', 'POST', '/scrap/check', { scrap_item_id: scrap, counted: 1 })).check.diff, -2);
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=scrap')).flags.length, 2);
  await assert.rejects(pool.query('DELETE FROM st_scrap_sales'), /not allowed/);
});

test('scrap: an item says how much scrap it leaves, and a new measure counts from then on', async () => {
  /* A scrap item has its own name and unit; 200 litres of oil leave 1 empty drum. */
  const oil = await newItem('OIL-SCR', 'Drum oil', 1000, { unit: 'litre' });
  const drum = (await ok('mgr1', 'POST', '/scrap', { name: 'Empty drum', unit: 'drum' })).scrap.id;
  const row = async () => (await ok('mgr1', 'GET', '/scrap')).scrap.find((s: any) => s.id === drum);
  /* The link and its measure are not the store manager's to set: what they send for them is left out. */
  await ok('mgr1', 'POST', `/items/${oil.id}`, { scrap_item_id: drum, scrap_per: 1, scrap_out: 5 });
  assert.equal((await row()).items.length, 0);
  await ok('admin', 'POST', `/items/${oil.id}`, { scrap_item_id: drum, scrap_per: 200, scrap_out: 1 });
  await refused(400, 'admin', 'POST', `/items/${oil.id}`, { scrap_per: 0 }, /more than zero/);
  assert.deepEqual((await row()).items.map((i: any) => [i.item_no, i.unit, i.per, i.out]), [['OIL-SCR', 'litre', 200, 1]]);
  const ind = await greenSlip('sup1', [{ item_id: oil.id, qty: 500 }], 'Pressing');
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: oil.barcode, qty: 400 });
  assert.equal((await row()).expected, 2, '400 litres given out leave 2 drums');
  /* The measure is changed: what was already counted stays, and what moves next uses the new one. */
  await ok('admin', 'POST', `/items/${oil.id}`, { scrap_per: 100, scrap_out: 1 });
  assert.equal((await row()).expected, 2);
  const line = (await ok('store1', 'GET', '/indents/' + ind.id)).indent.lines[0];
  await ok('store1', 'POST', `/indents/${ind.id}/return`, { line_id: line.id, qty: 100, reason: 'Not needed' });
  assert.equal((await row()).expected, 1, '100 litres came back: one drum less, at the new measure');
  /* Unlinked: nothing more is counted, and what was counted is not taken away. */
  await ok('admin', 'POST', `/items/${oil.id}`, { scrap_item_id: null });
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: oil.barcode, qty: 100 });
  assert.equal((await row()).expected, 1);
  /* What a movement left is written on it, and movements still cannot be edited. */
  const mv = (await pool.query(`SELECT scrap_qty::float8 AS q FROM st_movements WHERE item_id = $1 AND kind IN ('issue','return') ORDER BY id`, [oil.id])).rows.map((r: any) => r.q);
  assert.deepEqual(mv, [2, -1, null]);
  await assert.rejects(pool.query('UPDATE st_movements SET scrap_qty = 0 WHERE item_id = $1', [oil.id]), /not allowed/);
});

test('monthly audit: opens on the 15th, one click adjusts, the report names who handled each item', async () => {
  assert.equal(await core.tx((c: any) => audit.auditClock(c, new Date(2031, 2, 14))), null, 'not before the 15th');
  /* A store that only started moving stock after the period ended has nothing to audit yet... */
  assert.equal(await core.tx((c: any) => audit.auditClock(c, new Date(2020, 0, 20))), null, 'no audit before there is anything to count');
  /* ...and from the first audit day after it has, the audit opens by itself, once. */
  const later = new Date(); later.setDate(1); if (new Date().getDate() >= 15) later.setMonth(later.getMonth() + 1); later.setDate(16);   // the audit day after today
  assert.match(String(await core.tx((c: any) => audit.auditClock(c, later))), /^AU-\d{4}-\d{2}$/);
  assert.equal(await core.tx((c: any) => audit.auditClock(c, later)), null, 'once a month');
  const a = (await ok('mgr1', 'GET', '/audits')).audits[0];
  await refused(403, 'store1', 'GET', '/audits');
  await refused(403, 'store1', 'POST', `/audits/${a.id}/count`, { kind: 'item', ref_id: items['GLV-01'].id, counted: 1 });
  const lines = (await ok('mgr1', 'GET', '/audits/' + a.id)).audit.lines;
  assert.ok(lines.every((l: any) => typeof l.app_now === 'number'), 'the app stock is visible: not a blind count');
  assert.ok(lines.some((l: any) => l.kind === 'scrap'), 'scrap is part of the same audit');
  await refused(409, 'mgr1', 'POST', `/audits/${a.id}/final`, {}, /not counted yet/);
  const gloves = lines.find((l: any) => l.no === 'GLV-01'), nuts = lines.find((l: any) => l.no === 'NUT-01');
  for (const l of lines) {
    const counted = l === gloves ? l.app_now - 2 : l === nuts ? l.app_now + 1 : l.kind === 'scrap' ? 1 : l.app_now;
    await ok('mgr1', 'POST', `/audits/${a.id}/count`, { kind: l.kind, ref_id: l.ref_id, counted });
  }
  const r = await ok('mgr1', 'POST', `/audits/${a.id}/final`, {});
  assert.equal(r.adjusted, 3);
  assert.equal((await stockOf(gloves.ref_id)).on_hand, gloves.app_now - 2);
  assert.equal((await stockOf(nuts.ref_id)).on_hand, nuts.app_now + 1);
  const rep = (await ok('mgr1', 'GET', '/audits/' + a.id)).audit.report;
  const g = rep.lines.find((l: any) => l.no === 'GLV-01');
  assert.deepEqual([g.app, g.actual, g.diff], [gloves.app_now, gloves.app_now - 2, -2]);
  assert.ok(g.handled.some((h: any) => h.by === 'Ramesh Store' && h.kind === 'issue'), 'who handled the item, and when');
  assert.ok(rep.store_people.some((p: any) => p.name === 'Ramesh Store') && rep.store_people.some((p: any) => p.name === 'Rakesh Store'));
  assert.equal(rep.lines.find((l: any) => l.kind === 'scrap').diff, -2);
  /* Permanent. */
  await assert.rejects(pool.query(`UPDATE st_audits SET report = '{}' WHERE id = $1`, [a.id]), /closed audit cannot be changed/);
  await refused(409, 'mgr1', 'POST', `/audits/${a.id}/final`, {}, /already closed/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM st_stock_drift')).rows[0].n, 0);
});

test('spot check: 5 random items, the store person is never told, differences raised', async () => {
  const sc = (await ok('admin', 'POST', '/spot/now', {})).check;
  assert.match(sc.code, /^SC-/);
  for (const u of ['store1', 'store2']) {
    await refused(403, u, 'GET', '/spot');
    await refused(403, u, 'GET', '/spot/' + sc.id);
    assert.equal(JSON.stringify((await ok(u, 'GET', '/notifications')).notifications).includes(sc.code), false, 'not announced to the store');
  }
  const view = (await ok('mgr1', 'GET', '/spot/' + sc.id)).check;
  assert.equal(view.lines.length, 5);
  assert.ok(view.lines.every((l: any) => l.app_qty === null), 'counted from the shelf, not from the screen');
  const counts: Record<number, number> = {};
  for (const l of view.lines) counts[l.item_id] = (await stockOf(l.item_id)).on_hand;
  counts[view.lines[0].item_id] += 1;
  await refused(400, 'mgr1', 'POST', `/spot/${sc.id}/submit`, { counts: {} }, /Type the count/);
  assert.equal((await ok('mgr1', 'POST', `/spot/${sc.id}/submit`, { counts })).differences, 1);
  assert.equal((await ok('admin', 'GET', '/control/flags?open=1&kind=spot_check')).flags.length, 1);
  /* By the clock: about once a week, at a time drawn at random. */
  await pool.query(`DELETE FROM st_settings WHERE key = 'spot.next'`);
  assert.equal(await core.tx((c: any) => audit.spotClock(c)), null, 'the first tick only draws a time');
  const next = (await pool.query(`SELECT value FROM st_settings WHERE key = 'spot.next'`)).rows[0].value;
  assert.ok(next > Date.now() + 4.5 * 864e5 && next < Date.now() + 10 * 864e5);
  assert.match(String(await core.tx((c: any) => audit.spotClock(c, new Date(next + 1000)))), /^SC-/);
});

test('consumption alert: a section using well above its normal week', async () => {
  const it = await newItem('MASK-01', 'Dust mask', 500, { min_qty: 0, max_qty: 0 });
  const person = (await pool.query(`SELECT id FROM st_people WHERE username = 'store1'`)).rows[0].id;
  /* Four ordinary weeks of 10, then 40 this week. Movements cannot be back-dated through the app, so the clock is moved for the test. */
  await pool.query('ALTER TABLE st_movements DISABLE TRIGGER st_movements_keep');
  await pool.query('ALTER TABLE st_movements DISABLE TRIGGER st_movement_correct');
  for (let w = 1; w <= 4; w++) {
    const r = await pool.query(`INSERT INTO st_movements(item_id, kind, qty, person_id, section_id) VALUES ($1,'issue',-10,$2,$3) RETURNING id`, [it.id, person, sections.Calibration]);
    await pool.query(`UPDATE st_movements SET at = now() - make_interval(days => $2) WHERE id = $1`, [r.rows[0].id, w * 7 + 2]);
  }
  await pool.query('ALTER TABLE st_movements ENABLE TRIGGER st_movements_keep');
  await pool.query('ALTER TABLE st_movements ENABLE TRIGGER st_movement_correct');
  await pool.query(`INSERT INTO st_movements(item_id, kind, qty, person_id, section_id) VALUES ($1,'issue',-15,$2,$3)`, [it.id, person, sections.Calibration]);
  assert.equal(await core.tx(control.usageClock), 0, '15 against a normal 10 is not "well above"');
  await pool.query(`INSERT INTO st_movements(item_id, kind, qty, person_id, section_id) VALUES ($1,'issue',-25,$2,$3)`, [it.id, person, sections.Calibration]);
  assert.equal(await core.tx(control.usageClock), 1);
  assert.equal(await core.tx(control.usageClock), 0, 'raised once');
  const f = (await ok('admin', 'GET', '/control/flags?open=1&kind=usage')).flags[0];
  assert.match(f.title, /Calibration used 40 pcs of Dust mask this week; normally 10/);
  /* The threshold can be set, plant-wide and for one item. */
  await refused(403, 'mgr1', 'POST', '/control/settings', { usageFactor: 5 });
  await ok('admin', 'POST', '/control/settings', { usageFactor: 5 });
  await ok('admin', 'POST', `/items/${it.id}/usage-rule`, { factor: 3, min_above: 1 });
  assert.equal((await ok('admin', 'GET', '/control/settings')).values.usageFactor, 5);
});

test('unconfirmed issues are raised; the overview shows everything on one screen', async () => {
  const it = items['NUT-01'];
  const ind = await greenSlip('sup2', [{ item_id: it.id, qty: 1 }]);
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: it.barcode, qty: 1 });
  await pool.query(`UPDATE st_issues SET issued_at = now() - interval '25 hours' WHERE indent_id = $1`, [ind.id]);
  assert.ok(await core.tx(indents.flagUnconfirmed) >= 1);
  const d = await ok('admin', 'GET', '/control/dashboard');
  for (const k of ['flagCounts', 'openFlags', 'adjustments', 'approvals', 'breakdowns', 'low', 'audits', 'unconfirmed', 'invoices', 'gates']) assert.ok(Array.isArray(d[k]), k);
  const kinds = d.flagCounts.map((f: any) => f.kind);
  for (const k of ['gate_mismatch', 'price_up', 'usage', 'unconfirmed', 'scrap']) assert.ok(kinds.includes(k), k + ' on the overview');
  assert.ok(d.adjustments.length >= 3 && d.unconfirmed.length >= 1 && d.low.length >= 1 && d.audits.length >= 1);
  for (const u of ['admin2', 'mgr1', 'store1', 'purch1', 'guard1', 'sup1']) await refused(403, u, 'GET', '/control/dashboard');
  /* A flag is closed with a note, never removed. */
  await refused(400, 'admin', 'POST', `/control/flags/${d.openFlags[0].id}/close`, {}, /what was found/);
  await ok('admin', 'POST', `/control/flags/${d.openFlags[0].id}/close`, { note: 'Spoke to both; recount agreed' });
  await assert.rejects(pool.query('DELETE FROM st_flags'), /not allowed/);
  const h = (await ok('admin', 'GET', '/control/settings')).health;
  assert.deepEqual([h.stock_adds_up, h.log_whole], [true, true]);
});

test('nothing a staff member can read names the top level', async () => {
  const texts: string[] = [];
  for (const u of ['admin2', 'sup1', 'maint1', 'store1', 'mgr1', 'purch1', 'guard1']) {
    for (const url of ['/me', '/notifications', '/items?q=a', '/indents?mine=1', '/vendors', '/orders', '/scrap', '/breakdowns', '/control/dashboard', '/control/people', '/spot']) {
      texts.push((await call(u, 'GET', url)).text);
    }
  }
  const hit = /.{0,60}(super.?admin|owner|top level).{0,60}/i.exec(texts.join('\n'));
  assert.equal(hit && hit[0], null);
});

/* ---- the Store workbook in Raw data: reading a sheet, and typing in it ---- */
const tab = (name: string) => wb.tab(name, 'store')!;
const colOf = (name: string, head: string) => { const t = tab(name); for (let c = 1; c <= t.lastCol(); c++) if (String(t.get(1, c)) === head) return c; throw new Error('no column ' + head + ' on ' + name); };
const rowOf = (name: string, head: string, value: unknown) => { const t = tab(name), c = colOf(name, head); for (let r = 2; r <= t.rows.length; r++) if (String(t.get(r, c)) === String(value)) return r; return 0; };
const cell = (name: string, row: number, head: string) => tab(name).get(row, colOf(name, head));
/* What Raw data does when someone types: the cell is changed, and the Store is told. */
const type = async (name: string, row: number, head: string, value: string | number, who = 'admin') => {
  const t = tab(name), c = colOf(name, head), old = t.get(row, c);
  await commit(() => t.set(row, c, value));
  return sheets.sheetEdit([{ tab: name, row, col: c, old: old === null || old === undefined ? '' : String(old), neu: String(value) }], who);
};

test('the Store workbook in Raw data: kept in one place, edited through the rules, worked out live', async () => {
  const it = await newItem('SH-1', 'Sheet item', 10);
  await sheets.refreshSheets();
  const items = tab('Items');
  let row = rowOf('Items', 'Item no.', 'SH-1');
  assert.ok(row > 1);
  assert.deepEqual([cell('Items', row, 'Item name'), cell('Items', row, 'In stock'), cell('Items', row, 'Available')], ['Sheet item', 10, 10]);
  /* The columns that are worked out cannot be typed in; the others can. */
  assert.equal(items.isComputed(row, colOf('Items', 'Item ID')), true);
  assert.equal(items.isComputed(row, colOf('Items', 'Available')), true);
  assert.equal(items.isComputed(row, colOf('Items', 'Item name')), false);
  assert.equal(tab('Stock movements').isComputed(2, 1), true, 'an entry keeps its number, its item and its date');

  /* One place: the name is changed on the Items sheet, and every other sheet and the app show the new name. */
  assert.deepEqual(await type('Items', row, 'Item name', 'Sheet item renamed'), { saved: 1, refused: [] });
  assert.equal((await ok('mgr1', 'GET', '/items/' + it.id)).item.name, 'Sheet item renamed');
  assert.ok(rowOf('Stock movements', 'Item', 'Sheet item renamed') > 1 && !rowOf('Stock movements', 'Item', 'Sheet item'));
  assert.equal((await pool.query(`SELECT actor FROM st_log WHERE action = 'item.update' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [String(it.id)])).rows[0].actor, 'Administrator');

  /* Stock is not typed over: a new figure records the difference as an adjustment, and everything worked out follows. */
  await type('Items', row, 'Minimum', 8);
  assert.equal(cell('Items', row, 'Low'), '');
  await type('Items', row, 'In stock', 6);
  assert.equal((await stockOf(it.id)).on_hand, 6);
  const mv = (await pool.query(`SELECT kind, qty::float8 AS qty, reason FROM st_movements WHERE item_id = $1 ORDER BY id DESC LIMIT 1`, [it.id])).rows[0];
  assert.deepEqual([mv.kind, mv.qty], ['manual', -4]);
  assert.match(mv.reason, /Raw data/);
  assert.deepEqual([cell('Items', row, 'In stock'), cell('Items', row, 'Available'), cell('Items', row, 'Low')], [6, 6, 'Low']);
  /* The same change made in the app shows on the sheet. */
  await ok('mgr1', 'POST', `/items/${it.id}/adjust`, { qty: 3, reason: 'Found' });
  await sheets.refreshSheets();
  assert.deepEqual([cell('Items', row, 'In stock'), cell('Items', row, 'Low')], [9, '']);

  /* What the rules refuse is put back, and the reason is written down. */
  const neg = await type('Items', row, 'In stock', -5);
  assert.equal(neg.saved, 0);
  assert.equal(neg.refused.length, 1);
  assert.equal(cell('Items', row, 'In stock'), 9);
  assert.equal((await stockOf(it.id)).on_hand, 9);
  const dup = await type('Items', row, 'Item no.', 'GLV-01');
  assert.match(dup.refused[0], /already in use/);
  assert.equal(cell('Items', row, 'Item no.'), 'SH-1');
  const edits = tab('Sheet edits');
  assert.match(String(edits.get(edits.rows.length, 6)), /Refused and put back/);
  /* Someone without the right is refused too, whoever reaches the sheet. */
  assert.equal((await type('Items', row, 'Item name', 'Hacked', 'store1')).saved, 0);
  assert.equal(cell('Items', row, 'Item name'), 'Sheet item renamed');
  /* A shelf that does not exist cannot be named; one that does is set. */
  assert.match((await type('Items', row, 'Shelf', 'ZZ-99')).refused[0], /no shelf/);

  /* A row typed under the last one becomes a record once enough is typed. */
  const fresh = items.rows.length + 1;
  assert.deepEqual(await type('Items', fresh, 'Item no.', 'SH-2'), { saved: 0, refused: [] });
  assert.equal(cell('Items', fresh, 'Item no.'), 'SH-2', 'the row waits while it is being typed');
  assert.deepEqual(await type('Items', fresh, 'Item name', 'Typed in the sheet'), { saved: 1, refused: [] });
  const made = (await ok('mgr1', 'GET', '/items?q=SH-2')).items[0];
  assert.deepEqual([made.name, made.unit], ['Typed in the sheet', 'pcs']);
  row = rowOf('Items', 'Item no.', 'SH-2');
  assert.equal(cell('Items', row, 'Item ID'), made.id);

  /* The settings are the same ones the admin panel shows. */
  const sr = rowOf('Settings', 'Rule', 'Days an indent stays open for returns');
  await type('Settings', sr, 'Value', 7);
  assert.equal((await ok('admin', 'GET', '/control/settings')).values.returnDays, 7);
  assert.match((await type('Settings', sr, 'Value', 999)).refused[0], /out of range/);
  await type('Settings', sr, 'Value', 5);
});

test('an entry already made is corrected in the workbook: one edit, and everything that hangs on it follows', async () => {
  const it = await newItem('CR-1', 'Correction item', 20);
  const ind = await greenSlip('sup1', [{ item_id: it.id, qty: 10 }], 'Pressing');
  await ok('store1', 'POST', `/indents/${ind.id}/issue`, { barcode: it.barcode, qty: 6 });
  const issue = (await pool.query('SELECT id, movement_id FROM st_issues WHERE indent_id = $1', [ind.id])).rows[0];
  const lineOf = async () => (await ok('store1', 'GET', '/indents/' + ind.id)).indent.lines[0];
  const moves = async () => (await pool.query('SELECT kind, qty::float8 AS qty, balance::float8 AS balance FROM st_movements WHERE item_id = $1 ORDER BY id', [it.id])).rows.map((m: any) => [m.kind, m.qty, m.balance]);
  await sheets.refreshSheets();
  assert.deepEqual(await moves(), [['opening', 20, 20], ['issue', -6, 14]]);

  /* The issue was typed as 6 and was really 4: corrected once, on the Issues sheet. */
  let row = rowOf('Issues', 'Issue ID', issue.id);
  assert.deepEqual(await type('Issues', row, 'Quantity', 4), { saved: 1, refused: [] });
  assert.deepEqual(await moves(), [['opening', 20, 20], ['issue', -4, 16]]);
  assert.equal((await stockOf(it.id)).on_hand, 16);
  const l = await lineOf();
  assert.deepEqual([l.issued, l.qty, l.status], [4, 10, 'open']);
  assert.equal(cell('Issues', row, 'Quantity'), 4);
  assert.equal(cell('Items', rowOf('Items', 'Item no.', 'CR-1'), 'In stock'), 16);
  const mrow = rowOf('Stock movements', 'Entry', issue.movement_id);
  assert.deepEqual([cell('Stock movements', mrow, 'Quantity'), cell('Stock movements', mrow, 'Stock after')], [-4, 16]);
  const entry = (await pool.query(`SELECT actor, old_val, new_val, note FROM st_log WHERE action = 'correction.quantity' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.deepEqual([entry.actor, entry.old_val.qty, entry.new_val.qty], ['Administrator', -6, -4]);
  assert.match(entry.note, /Raw data/);

  /* The same from the movement itself; a later balance is written afresh. */
  const open = (() => { const t = tab('Stock movements'); for (let r = t.rows.length; r >= 2; r--) if (cell('Stock movements', r, 'Item no.') === 'CR-1' && cell('Stock movements', r, 'What') === 'opening') return r; return 0; })();
  assert.ok(open > 1);
  await type('Stock movements', open, 'Quantity', 30);
  assert.deepEqual(await moves(), [['opening', 30, 30], ['issue', -4, 26]]);
  assert.equal((await stockOf(it.id)).on_hand, 26);
  /* Stock cannot have been below zero at any point: an opening of 3 would have left the issue of 4 short. */
  const short = await type('Stock movements', open, 'Quantity', 3);
  assert.equal(short.saved, 0);
  assert.match(short.refused[0], /below zero/);
  assert.deepEqual(await moves(), [['opening', 30, 30], ['issue', -4, 26]]);
  assert.equal(cell('Stock movements', open, 'Quantity'), 30, 'put back on the sheet');
  /* An issue takes stock out: it cannot be turned into stock coming in. */
  assert.match((await type('Stock movements', mrow, 'Quantity', 5)).refused[0], /takes stock out/);
  await type('Stock movements', open, 'Reason', 'Counted when the store opened');
  assert.equal((await pool.query('SELECT reason FROM st_movements WHERE item_id = $1 ORDER BY id LIMIT 1', [it.id])).rows[0].reason, 'Counted when the store opened');

  /* A return corrected: the line and the stock follow; more than was given is refused. */
  await ok('store1', 'POST', `/indents/${ind.id}/return`, { line_id: l.id, qty: 1, reason: 'Unopened' });
  await sheets.refreshSheets();
  const ret = (await pool.query('SELECT id FROM st_returns WHERE indent_id = $1', [ind.id])).rows[0];
  row = rowOf('Returns', 'Return ID', ret.id);
  await type('Returns', row, 'Quantity', 2);
  assert.deepEqual([(await lineOf()).returned, (await stockOf(it.id)).on_hand], [2, 28]);
  assert.match((await type('Returns', row, 'Quantity', 9)).refused[0], /more than was given/);

  /* A scrap sale and a rate. */
  const sale = (await pool.query('SELECT s.id, s.code, s.qty::float8 AS qty, e.expected::float8 AS expected FROM st_scrap_sales s JOIN st_scrap_expected e ON e.scrap_item_id = s.scrap_item_id ORDER BY s.id LIMIT 1')).rows[0];
  await type('Scrap sales', rowOf('Scrap sales', 'Sale', sale.code), 'Quantity', sale.qty - 2);
  const after = (await pool.query('SELECT s.qty::float8 AS qty, s.total::float8 AS total, s.rate::float8 AS rate, e.expected::float8 AS expected FROM st_scrap_sales s JOIN st_scrap_expected e ON e.scrap_item_id = s.scrap_item_id WHERE s.id = $1', [sale.id])).rows[0];
  assert.deepEqual([after.qty, after.total, after.expected], [sale.qty - 2, (sale.qty - 2) * after.rate, sale.expected + 2]);
  const ol = (await pool.query(`SELECT l.id, l.order_id, l.item_id FROM st_order_lines l JOIN st_orders o ON o.id = l.order_id WHERE o.status IN ('approved','dispatched','received') AND l.rate IS NOT NULL ORDER BY l.id LIMIT 1`)).rows[0];
  const lines = (await pool.query('SELECT id FROM st_order_lines ORDER BY id')).rows.map((r: any) => r.id);
  await type('Order lines', lines.indexOf(ol.id) + 2, 'Rate (with GST)', 77.5);
  assert.equal((await pool.query('SELECT rate::float8 AS rate FROM st_order_lines WHERE id = $1', [ol.id])).rows[0].rate, 77.5);
  assert.equal((await pool.query('SELECT rate::float8 AS rate FROM st_prices WHERE order_id = $1 AND item_id = $2', [ol.order_id, ol.item_id])).rows[0].rate, 77.5);

  /* A receipt line: one less than was typed reopens its order line and its order; put back, they close again. */
  const rl = (await pool.query(`SELECT l.id, l.qty::float8 AS qty, l.item_id, l.order_line_id, ol.order_id, ol.received::float8 AS received, ol.revised_qty::float8 AS sent
      FROM st_receipt_lines l JOIN st_order_lines ol ON ol.id = l.order_line_id WHERE l.qty > 1 AND ol.received = ol.revised_qty ORDER BY l.id LIMIT 1`)).rows[0];
  if (rl) {
    const had = (await stockOf(rl.item_id)).on_hand;
    const rr = rowOf('Receipt lines', 'Line ID', rl.id);
    assert.deepEqual(await type('Receipt lines', rr, 'Quantity received', rl.qty - 1), { saved: 1, refused: [] });
    let now = (await pool.query('SELECT ol.received::float8 AS received, ol.status, o.status AS order_status FROM st_order_lines ol JOIN st_orders o ON o.id = ol.order_id WHERE ol.id = $1', [rl.order_line_id])).rows[0];
    assert.deepEqual([now.received, now.status, now.order_status, (await stockOf(rl.item_id)).on_hand], [rl.received - 1, 'open', 'dispatched', had - 1]);
    assert.match((await type('Receipt lines', rr, 'Quantity received', rl.qty + 5)).refused[0], /more than was sent/);
    await type('Receipt lines', rr, 'Quantity received', rl.qty);
    now = (await pool.query('SELECT ol.received::float8 AS received, ol.status, o.status AS order_status FROM st_order_lines ol JOIN st_orders o ON o.id = ol.order_id WHERE ol.id = $1', [rl.order_line_id])).rows[0];
    assert.deepEqual([now.received, now.status, (await stockOf(rl.item_id)).on_hand], [rl.received, 'received', had]);
  }

  /* The database still refuses a change made any other way, never lets a row go, and never lets the log be touched. */
  await assert.rejects(pool.query('UPDATE st_movements SET qty = 1 WHERE item_id = $1', [it.id]), /not allowed/);
  await assert.rejects(core.tx(async (c: any) => { await c.query(`SET LOCAL st.correcting = 'on'`); await c.query('DELETE FROM st_movements WHERE item_id = $1', [it.id]); }), /cannot be changed|not allowed/);
  await assert.rejects(core.tx(async (c: any) => { await c.query(`SET LOCAL st.correcting = 'on'`); await c.query(`UPDATE st_log SET note = 'x' WHERE action = 'correction.quantity'`); }), /cannot be changed|not allowed/);
  await assert.rejects(core.tx(async (c: any) => { await c.query(`SET LOCAL st.correcting = 'on'`); await c.query('UPDATE st_movements SET item_id = $2 WHERE item_id = $1', [it.id, items['GLV-01'].id]); }), /cannot be changed|keeps its item/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM st_movements WHERE item_id = $1', [it.id])).rows[0].n, 3, 'nothing was removed or moved');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM st_log WHERE action = 'correction.quantity' AND note = 'x'`)).rows[0].n, 0);
  /* And stock still equals the sum of its movements, for every item. */
  assert.equal((await ok('admin', 'GET', '/control/settings')).health.stock_adds_up, true);
});

test('a page kept from before an update is sent for the new one; pages are never kept, files are', async () => {
  for (const [home, gone] of [['/admin/', '/admin/assets/index-JD8ovnyG.js'], ['/store/', '/store/assets/index-Old12345.js'], ['/dispatch/', '/dispatch/assets/index-Old12345.js']]) {
    const r = await app.inject({ method: 'GET', url: gone });
    assert.equal(r.statusCode, 200, gone);
    assert.match(String(r.headers['content-type']), /javascript/);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['cdn-cache-control'], 'no-store');
    assert.ok(r.body.includes('location.replace') && r.body.includes(JSON.stringify(home)), 'it fetches the page again');
    const css = await app.inject({ method: 'GET', url: gone.replace('.js', '.css') });
    assert.deepEqual([css.statusCode, /text\/css/.test(String(css.headers['content-type'])), css.headers['cache-control']], [200, true, 'no-store']);
  }
  /* Nothing is read from outside the folder, whatever is asked for. */
  const out = await app.inject({ method: 'GET', url: '/admin/assets/..%2F..%2Fpackage.json' });
  assert.ok(out.statusCode === 404 || !out.body.includes('"dependencies"'));
  for (const url of ['/store/', '/dispatch/']) {
    const r = await app.inject({ method: 'GET', url });
    assert.deepEqual([r.statusCode, r.headers['cache-control'], r.headers['cloudflare-cdn-cache-control']], [200, 'no-store', 'no-store'], url);
  }
});

test('the menu shows how much is waiting behind each entry, for the roles a person holds', async () => {
  const of = async (user: string) => (await ok(user, 'GET', '/me')).badges as Record<string, number>;
  /* A spot check is open: the store manager's menu says so; the store person is not told. */
  const mgr = await of('mgr1'), store = await of('store1'), guard = await of('guard1'), top = await of('admin');
  assert.equal(mgr.spot, 1);
  assert.equal(mgr.spot, (await ok('mgr1', 'GET', '/spot')).checks.filter((k: any) => k.status === 'open').length);
  assert.equal(store.spot, undefined);
  /* Each number is the count of the list behind it. */
  assert.equal(store.queue || 0, (await ok('store1', 'GET', '/indents?status=open')).indents.length);
  assert.equal(store.invoices || 0, (await ok('store1', 'GET', '/invoices')).receipts.length);
  assert.equal(store.cart || 0, (await ok('store1', 'GET', '/cart')).cart.length);
  assert.equal(mgr.audit || 0, (await ok('mgr1', 'GET', '/audits')).audits.filter((a: any) => a.status === 'open').length);
  assert.equal(top.flags || 0, (await ok('admin', 'GET', '/control/flags?open=1')).flags.length);
  /* Nothing is counted for a role a person does not hold, and a zero is left out. */
  for (const k of ['queue', 'cart', 'receive', 'invoices', 'buy', 'orders', 'audit', 'spot', 'flags']) assert.equal(guard[k], undefined, 'guard: ' + k);
  for (const k of ['flags', 'audit', 'buy', 'gate']) assert.equal(store[k], undefined, 'store person: ' + k);
  assert.ok(Object.values(mgr).every((v) => v > 0));
});

test('the background tick runs clean, and the schema can be undone and put back', async () => {
  const warned: any[] = [];
  await jobs.storeTick({ warn: (o: any) => warned.push(o) });
  tgm.storeBotStop();
  assert.deepEqual(warned.filter((w) => !/telegram/.test(String(w.job || '') + String(w.bot || ''))), []);
  /* The log is copied onto a sheet of its own, for Raw data in the admin panel. */
  const sheet = wb.tab('Store Log', 'store');
  const entries = (await pool.query('SELECT count(*)::int AS n, max(id)::int AS last FROM st_log')).rows[0];
  assert.ok(sheet && String(sheet.get(1, 1)) === 'Entry' && String(sheet.get(1, 4)) === 'What');
  assert.equal(Number(wb.kvGet('store', 'logMirror')) >= Math.min(entries.last, 2000), true);
  const names: string[] = [];
  for (;;) {
    const lastOne = (await pool.query('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1')).rows[0];
    if (!lastOne || !/store/.test(lastOne.name)) break;
    names.push((await migrateDown())!);
  }
  assert.equal(names.filter((n) => /store/.test(n)).length, 12);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name LIKE 'st\\_%'`)).rows[0].n, 0, 'every store table is gone');
  assert.ok((await pool.query(`SELECT count(*)::int AS n FROM tabs`)).rows[0].n >= 1, 'the rest of the app is untouched');
});
