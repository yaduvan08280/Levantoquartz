/* Custom reports from the help chatbot, end to end: the figures against a
   direct count, what is refused (typed numbers, money for a non-admin, an
   unknown font), saved layouts, scheduling and who may do it, the clock, and
   the chat loop itself against a stand-in for DeepSeek and for Telegram.

   Dev tool. It SEEDS its own slabs: it deletes and refills the Batching, Q.C.
   Final, Dispatch and Resin tabs and the users list, so it only runs on an
   empty database (or one it seeded before):

     DATABASE_URL=postgres://levanto:levanto@127.0.0.1:5432/levanto_test npx tsx test/custom-reports.ts
*/
process.env.SCHEDULER = 'off';
process.env.TELEGRAM_API = 'http://127.0.0.1:8099';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
const R = '../src/';
await import(R + 'config.js');
const { pool, migrate } = await import(R + 'db.js');
const { boot, rt, wb, commit } = await import(R + 'app.js');
const { toolsFor, limitsFor } = await import(R + 'assistant/tools.js');
const { readSlabs } = await import(R + 'reports/data.js');
const cr = await import(R + 'assistant/customreports.js');
const S = process.env.OUT_DIR || os.tmpdir();

/* a fake Telegram that keeps what it is sent */
const got: { chat: string; name: string; size: number; caption: string }[] = [];
const srv = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('latin1');
    const chat = /name="chat_id"\r\n\r\n([^\r]+)/.exec(body)?.[1] || '';
    const name = /filename="([^"]+)"/.exec(body)?.[1] || '';
    const caption = /name="caption"\r\n\r\n([^\r]*)/.exec(body)?.[1] || '';
    if (req.url!.includes('sendDocument')) got.push({ chat, name, size: body.length, caption });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(chat === '999' ? { ok: false, description: "Forbidden: bot can't initiate conversation with a user" } : { ok: true, result: {} }));
  });
}).listen(8099);

await migrate(); await boot();
const defs: any = rt.global('FORM_DEFS');
{
  const b = wb.tab(defs.batching.tab);
  if (b && b.rows.length > 1 && wb.kvGet('test', 'seeded') !== 'custom-reports') {
    console.error('This database holds real data (' + (b.rows.length - 1) + ' batching rows). This test seeds its own and only runs on an empty database.');
    process.exit(1);
  }
}
console.log('tabs in defs:', ['batching', 'qc', 'dispatch', 'resin'].map((k) => k + '=' + defs[k].tab).join(' '));

/* seed: 12 days x 30 slabs */
const GRIT_KG = [18.06, 10, 20, 1, 5], FILLER_KG = [9.1667, 3, 0.5];
const designs = ['LQ-101', 'LQ-202', 'LQ-303', 'LQ-404'];
const base = new Date(); base.setHours(10, 0, 0, 0);
await commit(() => {
  for (const n of [defs.batching.tab, defs.qc.tab, defs.dispatch.tab, defs.resin.tab, defs.bag.tab]) { const t = wb.tab(n); if (t) wb.deleteTab(t); }
  const b = wb.createTab(defs.batching.tab); b.appendRow(['Timestamp', 'Slab Number (A)', 'Slab Number (B)', 'Design Code', 'Size',
    'G Bag Number (GA1)', 'GA1 Supplier Code', 'GA1 Quantity Used  (Grit - kg)', 'F Bag Number (A1)', 'FA1 Supplier Code', 'FA1 Quantity Used (Filler - kg)']);
  /* Bags: grit 7001-7006 of 1,300 kg, filler 1501-1504 of 1,100 kg, all received before the first slab.
     Each slab draws from one grit bag (5 in turn) and one filler bag (3 in turn): 72 and 120 draws a bag. */
  const bg = wb.createTab(defs.bag.tab); bg.appendRow(['Timestamp', 'Material', 'Supplier Code', 'Bag Number', 'Weight']);
  const early = new Date(base.getTime() - 20 * 86400000);
  for (let i = 1; i <= 6; i++) bg.appendRow([new Date(early.getTime() + i * 60000), 'Grit', 'QG1CV', 7000 + i, 1300]);
  for (let i = 1; i <= 4; i++) bg.appendRow([new Date(early.getTime() + (10 + i) * 60000), 'Filler', 'QFRR', 1500 + i, 1100]);
  /* The number 7002 used again for a bag that arrives after every draw: it must stay unused. */
  bg.appendRow([new Date(base.getTime() + 3600000), 'Grit', 'QG1CV', 7002, 1250]);
  const q = wb.createTab(defs.qc.tab); q.appendRow(['Timestamp', 'Slab Number', 'Final Grade']);
  const d = wb.createTab(defs.dispatch.tab); d.appendRow(['Timestamp', 'Slab Number', 'Container No', 'Dispatched Grade']);
  const r = wb.createTab(defs.resin.tab); r.appendRow(['Timestamp', 'Supplier', 'Resin Kg', 'Rate']);
  let n = 0;
  for (let day = 12; day >= 1; day--) {
    for (let i = 0; i < 30; i++) {
      n++;
      const ts = new Date(base.getTime() - day * 86400000 + (i % 2 ? 11 * 3600000 : 0) + i * 60000);   // odd ones in the night shift
      const slab = 'S' + String(n).padStart(4, '0');
      b.appendRow([ts, i % 2 ? '' : slab, i % 2 ? slab : '', designs[n % 4], n % 3 ? '3200*1600*20' : '3600*2080*30',
        n === 7 ? 9999 : 7001 + n % 5, n % 2 ? 'QG1CV' : '', GRIT_KG[n % 5], 1501 + n % 3, 'QFRR', FILLER_KG[n % 3]]);
      if (day > 2 || i < 10) { q.appendRow([new Date(ts.getTime() + 86400000), slab, ['A', 'A', 'A', 'B', 'A', 'C', 'A#'][n % 7]]); }
      if (day > 6 && n % 2) d.appendRow([new Date(ts.getTime() + 3 * 86400000), slab, 'CONT-' + (day % 3), 'A']);
    }
    r.appendRow([new Date(base.getTime() - day * 86400000), day % 2 ? 'Alpha Chem' : 'Beta Resins', 100 + day * 10, 180]);
    r.appendRow([new Date(base.getTime() - day * 86400000 + 3600000), 'Alpha Chem', 55.5, 182]);
  }
  const u = wb.tab('App Users')!;
  while (u.rows.length > 2) u.deleteRows(3, 1);
  u.appendRow(['ramesh', 'Ramesh Kumar', '', '', '', 'YES', '', 'supervisor', '111', '']);
  u.appendRow(['sita', 'Sita Devi', '', '', '', 'YES', '', 'admin', '222', '']);
  u.appendRow(['mohan', 'Mohan Lal', '', '', '', 'YES', '', 'operator', '999', '']);
  u.appendRow(['geeta', 'Geeta', '', '', '', 'YES', '', 'supervisor', '', '']);
  const head = u.rows[0].map(String);
  u.set(2, head.indexOf('Telegram Chat ID') + 1, '100');
  wb.kvSet('reports', 'bot', JSON.stringify({ token: '123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', username: 'rep_bot' }));
  wb.kvSet('test', 'seeded', 'custom-reports');
  wb.kvDelete('reports', 'custom');
  for (const n of ['admin', 'sita', 'ramesh']) wb.kvDelete('assistant', 'saved:' + n);
});
const slabs = readSlabs();
console.log('slabs', slabs.length, 'qc', slabs.filter((s: any) => s.qc).length, 'dispatched', slabs.filter((s: any) => s.dispatch).length);
assert.equal(slabs.length, 360);

const files: { name: string; buf: Buffer }[] = [];
const asker = (username: string, display: string, role: string, sup = false, group = false) => ({ username, display, role, group, super: sup, chatKey: 'tg:' + username + (group ? ':g' : ''),
  sendFile: async (buf: Buffer, name: string) => { files.push({ name, buf }); fs.writeFileSync(S + '/e2e-' + username + '-' + files.length + (name.endsWith('.xlsx') ? '.xlsx' : '.pdf'), buf); return ''; },
  sendText: async () => undefined } as any);
const call = async (who: any, tool: string, args: any) => {
  const t = toolsFor(who).find((x: any) => x.name === tool);
  if (!t) return { error: 'NO TOOL ' + tool };
  try { return JSON.parse(await t.run(args)); } catch (e: any) { return { error: e.message }; }
};

const sup = asker('admin', 'Admin', 'admin', true), adm = asker('sita', 'Sita Devi', 'admin'), op = asker('ramesh', 'Ramesh Kumar', 'supervisor');
console.log('tools super :', toolsFor(sup).map((t: any) => t.name).join(','));
console.log('tools admin :', toolsFor(adm).map((t: any) => t.name).join(','));
console.log('tools superv:', toolsFor(op).map((t: any) => t.name).join(','));
console.log('limits admin:', limitsFor(adm), '| superv:', limitsFor(op));
assert.ok(!toolsFor(adm).some((t: any) => /schedule/.test(t.name)));
assert.ok(!toolsFor(asker('admin', 'Admin', 'admin', true, true)).some((t: any) => /schedule/.test(t.name)), 'no scheduling in a group, whoever asks');
const allText = JSON.stringify(toolsFor(sup).map((t: any) => [t.name, t.description, t.inputSchema])) + limitsFor(sup) + limitsFor(adm) + limitsFor(op);
assert.ok(!/super(?!vis)/i.test(allText), 'nothing the model is told names the hidden role');

const spec = {
  title: 'Weekly production & quality', subtitle: 'Production days {last7} to {yesterday}', theme: { preset: 'ocean', font: 'Poppins' }, logo: 'company',
  values: { produced: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday' }, a_share: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', grade: 'A', percent_of: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', qc: 'done' } } },
  blocks: [
    { type: 'kpis', items: [{ label: 'Slabs produced', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday' } },
      { label: 'A grade share of Q.C. done', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', grade: 'A' }, percent_of: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', qc: 'done' } },
      { label: 'Pending Q.C.', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', qc: 'pending' }, color: 'red' },
      { label: 'Resin used, kg', data: { source: 'Resin', from_day: 'today-7', to_day: 'yesterday', measure: 'Resin Kg', stat: 'sum' } }] },
    { type: 'text', text: 'In these days {produced} slabs were produced; {a_share} of the graded ones were A.' },
    { type: 'table', title: 'Grades by day', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', group_by: ['day'], split_by: 'grade' }, highlight: [{ column: 'C', op: 'gte', value: 4, color: 'red' }] },
    { type: 'chart', kind: 'stacked', title: 'Grades by day', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', group_by: ['day'], split_by: 'grade' } },
    { type: 'chart', kind: 'donut', title: 'Design mix', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', group_by: ['design'] } },
    { type: 'table', title: 'Resin by supplier', data: { source: 'Resin', from_day: 'today-7', to_day: 'yesterday', group_by: ['Supplier'], measure: 'Resin Kg', stat: 'sum', percent: true, headers: ['Vendor', 'Kg drawn'] } },
    { type: 'chart', kind: 'line', title: 'Resin per day', data: { source: 'Resin', from_day: 'today-7', to_day: 'yesterday', group_by: ['@day'], measure: 'Resin Kg' } }
  ]
};
/* 1. a bad spec is refused with what to fix */
let r = await call(op, 'make_report', spec);
console.log('unknown value ->', r.error);
assert.match(r.error, /no value called \{last7\}/);
spec.subtitle = 'Production days up to {yesterday}';
r = await call(op, 'make_report', { ...spec, blocks: [{ type: 'text', text: 'We made 500 slabs.' }] });
console.log('typed figure  ->', r.error);
assert.match(r.error, /typed numbers/);
r = await call(op, 'make_report', { ...spec, blocks: [{ type: 'kpis', items: [{ label: 'Total', value: '500' }] }] });
assert.match(r.error, /typed number is not accepted/);
r = await call(op, 'make_report', { ...spec, blocks: [{ type: 'table', data: { source: 'Resin', group_by: ['Supplier'], measure: 'Rate', stat: 'avg' } }] });
console.log('money, superv ->', r.error);
assert.match(r.error, /for admins/);
r = await call(op, 'make_report', { ...spec, theme: { font: 'Comic Sans' } });
console.log('font          ->', r.error);

/* 2. the real thing, and its figures against a direct count */
r = await call(op, 'make_report', spec);
console.log('made:', JSON.stringify(r).slice(0, 700));
assert.ok(r.sent && files.length === 1);
const { readTable, readValue } = await import(R + 'assistant/reportdata.js');
const { resolveDay } = await import(R + 'reports/data.js');
const from = resolveDay('today-7'), to = resolveDay('yesterday');
const inRange = slabs.filter((s: any) => s.day >= from && s.day <= to);
assert.equal((await readValue(op, spec.values.produced)).value, inRange.length);
const t = await readTable(op, spec.blocks[2].data);
console.log(t.columns.join(' | ')); for (const row of t.rows) console.log(row.join(' | ')); console.log(t.total!.join(' | '), '\n', t.scope);
const cA = t.columns.indexOf('A');
for (const row of t.rows) { const day = [...new Set(inRange.map((s: any) => s.day))].sort()[t.rows.indexOf(row)]; assert.equal(row[cA], inRange.filter((s: any) => s.day === day && s.qc && s.qc.grade === 'A').length); }
assert.equal(t.total![t.total!.length - 1], inRange.length);
assert.equal(t.rows.reduce((n: number, row: any) => n + row[row.length - 1], 0), inRange.length);
const rt2 = await readTable(op, spec.blocks[5].data);
console.log(rt2.columns.join(' | ')); for (const row of rt2.rows) console.log(row.join(' | ')); console.log(rt2.total!.join(' | '), '\n', rt2.scope);

/* admin: money allowed, excel */
r = await call(adm, 'make_report', { title: 'Resin rates', format: 'excel', blocks: [{ type: 'table', title: 'Average rate', data: { source: 'Resin', group_by: ['Supplier'], measure: 'Rate', stat: 'avg' } }, { type: 'table', title: 'Rows', data: { source: 'slabs', rows: true, from_day: 'yesterday', to_day: 'yesterday', columns: ['slab', 'design', 'size', 'grade'] } }] });
console.log('admin excel:', JSON.stringify(r).slice(0, 300));
assert.ok(r.sent.endsWith('.xlsx'));

/* 3. save and make again by name */
console.log('save:', JSON.stringify(await call(op, 'my_reports', { action: 'save', name: 'Weekly quality' })));
console.log('list:', JSON.stringify(await call(op, 'my_reports', { action: 'list' })));
r = await call(op, 'make_report', { saved: 'weekly' });
assert.ok(r.sent, JSON.stringify(r));

/* 4. scheduling: only where the tool exists */
r = await call(adm, 'schedule_report', { name: 'x', to: ['me'], time: '09:00' });
assert.match(r.error, /NO TOOL/);
r = await call(sup, 'schedule_report', { name: 'Morning quality', to: ['supervisors', 'sita', 'me', 'mohan'], time: '09:00' });
console.log('schedule (nothing made yet) ->', r.error);
await call(sup, 'make_report', spec);
r = await call(sup, 'schedule_report', { name: 'Morning quality', to: ['Nobody Here'], time: '09:00' });
console.log('unknown person ->', r.error);
r = await call(sup, 'schedule_report', { name: 'Morning quality', to: ['supervisors', 'sita', 'me', 'mohan'], time: '00:00' });
console.log('scheduled:', JSON.stringify(r));
assert.ok(r.scheduled && /Geeta/.test(r.warning));
r = await call(sup, 'schedule_report', { name: 'Weekly one', report: 'last', to: ['me'], time: '6pm', repeat: 'weekly', weekdays: ['mon', 'thursday'] });
console.log('weekly:', JSON.stringify(r.scheduled || r));
console.log('list:', JSON.stringify(await call(sup, 'scheduled_reports', { action: 'list' })).slice(0, 500));

/* 5. the clock: 00:00 has passed today, but it was created after, so not today */
const log = { warn: (o: any, m: string) => console.log('  warn', m, JSON.stringify(o)) };
got.length = 0;
await cr.customTick(log);
assert.equal(got.length, 0, 'a schedule made after its time waits for tomorrow');
/* pretend it was made yesterday */
await commit(() => { const l = cr.schedules(); l[0].lastDay = ''; wb.kvSet('reports', 'custom', JSON.stringify(l)); });
await cr.customTick(log);
console.log('sent by the clock:', JSON.stringify(got.map((g) => [g.chat, g.name])));
assert.deepEqual(got.filter((g) => g.chat !== '999').map((g) => g.chat).sort(), ['100', '111', '222']);
console.log('after:', JSON.stringify(cr.schedules().map(cr.publicSchedule)[0]));
got.length = 0;
await cr.customTick(log);
assert.equal(got.length, 0, 'once a day');
r = await call(sup, 'scheduled_reports', { action: 'change', which: 'morning', to: ['ramesh'], time: '08:15' });
console.log('changed:', JSON.stringify(r));
r = await call(sup, 'scheduled_reports', { action: 'send_now', which: 'Morning quality' });
console.log('send now:', JSON.stringify(r));
r = await call(sup, 'scheduled_reports', { action: 'remove', which: 'Weekly one' });
console.log('removed:', JSON.stringify(r));
console.log('files:', files.map((f) => f.name + ' ' + f.buf.length).join('; '));

/* 5b. bags: the ledger against a count by hand, as the dashboard joins it */
{
  const { bagLedger } = await import(R + 'reports/bags.js');
  const led = bagLedger();
  const by = (no: string, kg: number) => led.bags.find((x: any) => x.no === no && x.kg === kg)!;
  /* n runs 1..360; n === 7 draws from a bag the Bag Form does not have (an orphan) */
  const drawn = (k: number, mod: number, kgs: number[]) => { let t = 0; for (let n = 1; n <= 360; n++) if (n % mod === k && !(mod === 5 && n === 7)) t += kgs[k]; return t; };
  for (let k = 0; k < 5; k++) assert.ok(Math.abs(by(String(7001 + k), 1300).used - drawn(k, 5, GRIT_KG)) < 1e-6, 'grit bag ' + (7001 + k));
  for (let k = 0; k < 3; k++) assert.ok(Math.abs(by(String(1501 + k), 1100).used - drawn(k, 3, FILLER_KG)) < 1e-6, 'filler bag ' + (1501 + k));
  assert.equal(by('7001', 1300).state, 'full'); assert.equal(by('7002', 1300).state, 'partial'); assert.equal(by('7003', 1300).state, 'over');
  assert.equal(by('7006', 1300).state, 'unused'); assert.equal(by('7002', 1250).state, 'unused', 'a number used again later takes none of the earlier bag\'s draws');
  assert.equal(led.orphans.length, 1); assert.equal(led.orphans[0].no, '9999');
  const low = await call(op, 'bags', { filters: [{ column: 'used_pct', op: 'lt', value: 10 }] });
  console.log('bags under 10%:', JSON.stringify(low).slice(0, 900));
  assert.equal(low.bags, led.bags.filter((x: any) => x.usedPct < 10).length);
  assert.equal(low.bags, 5);      // 7004 (5.5%), 7006, the second 7002, 1503 (5.5%), 1504
  const sentText: string[] = [];
  const op2 = { ...op, sendText: async (t: string) => { sentText.push(t); } };
  r = await call(op2, 'send_table', { title: 'All bags, least consumed first', data: { source: 'bags', rows: true, sort: 'used_pct', columns: ['bag', 'material', 'weight', 'used', 'left', 'used_pct', 'state'] } });
  console.log(sentText[0]);
  assert.ok(r.sent_to_chat && sentText[0].split('\n').filter((l) => /^\d{4} \| /.test(l)).length === 11, 'every bag is in the chat, from the data');
  const lines = sentText[0].split('\n').filter((l) => /^\d{4} \| /.test(l)).map((l) => parseFloat(l.split(' | ')[5]));
  assert.deepEqual(lines, [...lines].sort((a, b2) => a - b2), 'in the order asked for');
  r = await call(op, 'make_report', { title: 'Filler bags', blocks: [{ type: 'table', data: { source: 'bags', material: 'Filler', rows: true, sort: 'used_pct' } }, { type: 'chart', kind: 'pie', title: 'Bags by state', data: { source: 'bags', group_by: ['state'] } }] });
  assert.ok(r.sent, JSON.stringify(r));
  r = await call(op, 'send_table', { data: { source: 'bags', design: 'LQ-101' } });
  console.log('misplaced filter ->', r.error);
  assert.match(r.error, /does not take "design"/);
}

/* 5c. anything else: one SELECT over whatever the asker may read */
{
  const list = await call(op, 'data_schema', {});
  console.log('tables (supervisor):', list.tables.map((t: any) => t.table).join(', '));
  assert.ok(list.tables.some((t: any) => t.table === 'batching_form') && !list.tables.some((t: any) => /users/.test(t.table)), 'the users list is not a table for a supervisor');
  const cols = await call(op, 'data_schema', { table: 'resin' });
  console.log('resin_form columns:', JSON.stringify(cols.columns));
  assert.ok(!cols.columns.some((c: any) => c.column === 'rate'), 'a money column does not exist for a non-admin');
  /* a relation nothing was built for: which grit bag's slabs graded how */
  r = await call(op, 'sql_query', { what: 'slabs per grit bag and grade', sql:
    'SELECT b.g_bag_number_ga1 AS bag, s.grade, COUNT(*) AS slabs FROM batching_form b JOIN slabs s ON s.slab = COALESCE(b.slab_number_a, b.slab_number_b) WHERE s.qc_done = 1 GROUP BY 1, 2 ORDER BY 1, 2' });
  console.log('join:', JSON.stringify(r).slice(0, 400));
  const want = new Map<string, number>();
  for (let n = 1; n <= 360; n++) { const sl = slabs.find((x: any) => x.slab === 'S' + String(n).padStart(4, '0')); if (sl.qc) { const k = (n === 7 ? 9999 : 7001 + n % 5) + '|' + sl.qc.grade; want.set(k, (want.get(k) || 0) + 1); } }
  assert.equal(r.rows.length, want.size);
  for (const [bag, grade, n] of r.rows) assert.equal(n, want.get(bag + '|' + grade), 'bag ' + bag + ' grade ' + grade);
  /* the same reading as the ready tables and the other tools */
  r = await call(op, 'sql_query', { sql: "SELECT COUNT(*) AS n FROM slabs WHERE production_day BETWEEN {today-7} AND {yesterday}" });
  assert.equal(r.rows[0][0], inRange.length);
  r = await call(op, 'sql_query', { sql: 'SELECT state, COUNT(*) AS bags, SUM(used_kg) AS used FROM bags GROUP BY state' });
  console.log('bags by state:', JSON.stringify(r.rows));
  /* what it will not do */
  for (const bad of ['DELETE FROM batching_form', "SELECT 1; DROP TABLE slabs", "ATTACH DATABASE '/etc/passwd' AS x", 'SELECT rate FROM resin_form', 'SELECT * FROM app_users', 'PRAGMA table_info(slabs)']) {
    r = await call(op, 'sql_query', { sql: bad });
    console.log('refused:', bad.padEnd(36), '->', String(r.error).slice(0, 110));
    assert.ok(r.error, bad);
  }
  const t0 = Date.now();
  r = await call(op, 'sql_query', { sql: 'SELECT COUNT(*) FROM batching_form a, batching_form b, batching_form c, batching_form d WHERE a.size <> d.design_code' });
  console.log('runaway query ->', String(r.error).slice(0, 90), '(' + (Date.now() - t0) + ' ms)');
  assert.match(r.error, /was stopped/);
  /* another app's data: an admin in a private chat reads its working tabs, not its users, log or settings; nobody else does */
  await commit(() => {
    for (const n of ['Customers', 'Users', 'Config']) { const x = wb.tab(n, 'marketing'); if (x) wb.deleteTab(x); }
    const c = wb.createTab('Customers', 'marketing'); c.appendRow(['Customer ID', 'Customer / Firm Name', 'City', 'Avg Selling Rate']);
    c.appendRow(['C1', 'Shree Marbles', 'Jaipur', 410]); c.appendRow(['C2', 'Stone Hub', 'Jaipur', 395]); c.appendRow(['C3', 'Granite World', 'Ajmer', 420]);
    const mu = wb.createTab('Users', 'marketing'); mu.appendRow(['User ID', 'Username', 'Role']); mu.appendRow(['U1', 'boss', 'owner']);
    const mc = wb.createTab('Config', 'marketing'); mc.appendRow(['Key', 'Value']); mc.appendRow(['x', 'y']);
  });
  const admTables = (await call(adm, 'data_schema', {})).tables.map((t: any) => t.table);
  console.log('tables (admin):', admTables.join(', '));
  assert.ok(admTables.includes('marketing_customers') && !admTables.some((t: string) => /users|config|log$/.test(t)), 'an admin reads the app\'s customers, not its users or settings');
  r = await call(adm, 'sql_query', { sql: 'SELECT city, COUNT(*) AS customers, AVG(avg_selling_rate) AS rate FROM marketing_customers GROUP BY city ORDER BY 2 DESC' });
  console.log('marketing, admin:', JSON.stringify(r.rows));
  assert.deepEqual(r.rows, [['Jaipur', 2, 402.5], ['Ajmer', 1, 420]]);
  assert.ok(!(await call(op, 'data_schema', {})).tables.some((t: any) => /marketing/.test(t.table)), 'a supervisor does not');
  assert.ok(!(await call(asker('sita', 'Sita Devi', 'admin', false, true), 'data_schema', {})).tables.some((t: any) => /marketing/.test(t.table)), 'nor an admin in a group');
  assert.ok((await call(sup, 'data_schema', {})).tables.some((t: any) => t.table === 'marketing_users'), 'full access still reads all of it');
  /* the full-access account reads the users list too, but never the secrets or the marked column */
  const users = await call(sup, 'data_schema', { table: 'app_users' });
  console.log('app_users columns (full access):', users.columns.map((c: any) => c.column).join(', '));
  assert.ok(users.columns.some((c: any) => c.column === 'role') && !users.columns.some((c: any) => /pass|hash|code|super/.test(c.column)));
  r = await call(sup, 'sql_query', { sql: 'SELECT role, COUNT(*) AS people FROM app_users GROUP BY role ORDER BY 2 DESC' });
  console.log('users by role:', JSON.stringify(r.rows));
  /* a query as a list in the chat, and as a chart in a file */
  const out: string[] = [];
  r = await call({ ...op, sendText: async (x: string) => { out.push(x); } }, 'send_table', { title: 'Grit bags and the grades of their slabs', data: { source: 'sql', what: 'slabs per grit bag, by grade',
    sql: "SELECT b.g_bag_number_ga1 AS \"Bag\", SUM(s.grade = 'A') AS \"A\", SUM(s.grade = 'B') AS \"B\", SUM(s.grade = 'C') AS \"C\" FROM batching_form b JOIN slabs s ON s.slab = COALESCE(b.slab_number_a, b.slab_number_b) GROUP BY 1 ORDER BY 1" } });
  console.log(out[0]);
  assert.ok(r.sent_to_chat);
  r = await call(op, 'make_report', { title: 'Supplier and grade', blocks: [{ type: 'chart', kind: 'stacked', title: 'Grades by filler bag', data: { source: 'sql', what: 'slabs per filler bag, by grade',
    sql: "SELECT 'Bag ' || b.f_bag_number_a1 AS bag, SUM(s.grade = 'A') AS \"A\", SUM(s.grade = 'B') AS \"B\", SUM(s.grade = 'C') AS \"C\" FROM batching_form b JOIN slabs s ON s.slab = COALESCE(b.slab_number_a, b.slab_number_b) GROUP BY 1" } }] });
  assert.ok(r.sent, JSON.stringify(r));
  r = await call(op, 'make_report', { title: 'x', blocks: [{ type: 'table', data: { source: 'sql', sql: 'SELECT 1 AS n' } }] });
  assert.match(r.error, /say in "what"/);
}

/* 6. the chat loop, with a stand-in for DeepSeek: it asks for a report, then answers in words */
const seen: any[] = [];
let turn = 0;
const llm = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seen.push(body);
    turn++;
    const message = turn === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'make_report', arguments: JSON.stringify({ title: 'Design mix', theme: { accent: 'teal' }, blocks: [{ type: 'chart', kind: 'pie', data: { source: 'slabs', from_day: 'today-7', to_day: 'yesterday', group_by: ['design'] } }] }) } }] }
      : turn === 2 ? { role: 'assistant', content: 'The report is in the chat: design mix of the last seven production days.' }
      : turn === 3 ? { role: 'assistant', content: 'Recurring reports are set up by the Super Admin (super-admins only), not here.' }
      /* a tool call written out as text, in DeepSeek's own markup, as it reached a real chat */
      : turn === 4 ? { role: 'assistant', content: 'Dekhta hoon.\n<\uFF5C\uFF5CDSML\uFF5C\uFF5Ccalls>\n<\uFF5C\uFF5CDSML\uFF5C\uFF5Cinvoke name="bags">\n<\uFF5C\uFF5CDSML\uFF5C\uFF5Cparameter name="material" string="true">Filler</\uFF5C\uFF5CDSML\uFF5C\uFF5Cparameter>\n<\uFF5C\uFF5CDSML\uFF5C\uFF5Cparameter name="filters" string="false">[{"column": "used_pct", "op": "lt", "value": 10}]</\uFF5C\uFF5CDSML\uFF5C\uFF5Cparameter>\n</\uFF5C\uFF5CDSML\uFF5C\uFF5Cinvoke>\n</\uFF5C\uFF5CDSML\uFF5C\uFF5Ccalls>' }
      : turn === 5 ? { role: 'assistant', content: 'Filler ke 2 bags 10% se kam consume hue hain.' }
      /* the same markup, cut off part-way */
      : turn === 6 ? { role: 'assistant', content: '< | | DSML | | calls>\n< | | DSML | | invoke name="query_form">\n< | | DSML | | parameter name="form" string="true">Batching Form</ | | DSML | | parameter>\n< | | DSML | | parameter name="filters" string="false">[{"column": "F Bag' }
      : turn === 7 ? { role: 'assistant', content: 'Filler ke 4 bags hain.' }
      /* a list out of thin air, twice */
      : { role: 'assistant', content: 'Filler bags, hissa 1:\n\n1542: 1272\n1544: 1312\n1545: 1364\n1546: 1354\n1547: 1252\n1548: 1394\n\nAgla hissa bhejun?' };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
}).listen(8098);
await commit(() => wb.kvSet('assistant', 'settings', JSON.stringify({ on: true, apiKey: 'k', baseUrl: 'http://127.0.0.1:8098', botToken: '999999:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', model: 'deepseek-chat', hourly: 30 })));
const { ask } = await import(R + 'assistant/index.js');
const before = files.length;
const sita = asker('sita', 'Sita Devi', 'admin');
let a = await ask(sita, 'tg:222', 'Telegram', 'design mix ka pie chart bhejo, teal colour mein');
console.log('answer 1:', a);
assert.equal(files.length, before + 1, 'the report went into the chat');
assert.ok(!/super(?!vis)/i.test(JSON.stringify(seen[0])), 'the model is never told the hidden role exists');
a = await ask(sita, 'tg:222', 'Telegram', 'send this to me every morning at 8');
console.log('answer 2:', a);
assert.ok(!/super(?!vis)/i.test(a), 'and its own words cannot name it either');
const third = seen[2];
assert.ok(JSON.stringify(third.messages).includes('[[kept]]') && JSON.stringify(third.messages).includes('teal'), 'the last report\'s spec rides along, so it can be changed');
assert.ok(!third.tools.some((t: any) => /schedule/.test(t.function.name)), 'an admin has no scheduling tool');

/* tool calls that arrive as text are run, never shown */
a = await ask(sita, 'tg:222', 'Telegram', 'filler ke kitne bags 10% se kam consume hue');
console.log('answer 3:', a);
assert.ok(!/DSML|invoke|parameter/.test(a), 'no markup reaches the chat');
assert.match(a, /2 bags/);
const afterText = seen[4].messages;
assert.ok(afterText.some((m: any) => m.role === 'tool' && /"bags":2/.test(m.content)), 'the call it wrote out was run: ' + JSON.stringify(afterText.slice(-2)).slice(0, 300));
a = await ask(sita, 'tg:222', 'Telegram', 'filler ke kitne bags hain');
console.log('answer 4:', a);
assert.ok(!/DSML|invoke|parameter/.test(a) && /4 bags/.test(a), 'cut-off markup is not shown; it is asked to call again');
/* figures no tool returned are not sent */
a = await ask(sita, 'tg:222', 'Telegram', 'filler bags ki list bhejo');
console.log('answer 5:', a);
assert.ok(!/1542|1272|1394/.test(a), 'an invented list is withheld');
assert.match(JSON.stringify(seen[seen.length - 1].messages), /Your draft was NOT sent/);
llm.close();

/* 7. the plant's own order, grouped lists, and pictures */
{
  const { productionLine, lineSummary } = await import(R + 'reports/line.js');
  console.log('line (tabs left to right, dashboard defaults):', productionLine().filter((x: any) => x.onLine).map((x: any) => x.step + ' ' + x.stage).join(', '));
  /* the order pinned on the dashboard's Configure page, and Dispatch shown */
  await commit(() => {
    const c = wb.tab('_DashboardConfig') || wb.createTab('_DashboardConfig');
    c.set(1, 1, JSON.stringify({ stageOrder: ['batching_form', 'resin_form', 'q_c_final_form', 'dispatch_form'], hidden: [], names: { q_c_final_form: 'Q.C.', batching_form: 'Batching', resin_form: 'Resin', dispatch_form: 'Dispatch' } }));
    const lg = wb.tab('App Submission Log'); if (lg) wb.deleteTab(lg);
    const l = wb.createTab('App Submission Log'); l.appendRow(['Timestamp', 'User', 'Form', 'Key value', 'Delivered via', 'Result', 'Payload']);
    const y = new Date(); y.setDate(y.getDate() - 1); y.setHours(10, 0, 0, 0);
    const night = new Date(y.getTime() + 12 * 3600000);
    const put = (at: Date, user: string, form: string, n: number) => { for (let i = 0; i < n; i++) l.appendRow([new Date(at.getTime() + i * 1000), user, form, '', 'app', 'OK', '']); };
    put(y, 'maruf', defs.qc.title, 5); put(night, 'sunil', defs.qc.title, 3);
    put(y, 'sandeep', defs.batching.title, 4); put(y, 'dilip', defs.batching.title, 1); put(night, 'aftab', defs.batching.title, 6);
    put(y, 'raju', defs.resin.title, 2); put(y, 'rajendra', defs.bag.title, 7);
  });
  const sum = lineSummary();
  console.log('line (pinned):', JSON.stringify(sum.line));
  assert.deepEqual(sum.line.map((x: any) => x.stage), ['Batching', 'Resin', 'Q.C.', 'Dispatch']);
  r = await call(op, 'production_line', {});
  assert.deepEqual(r.line.map((x: any) => x.stage), ['Batching', 'Resin', 'Q.C.', 'Dispatch']);
  /* "process wise, then shift wise, then who": in the line's order, grouped, with subtotals */
  const out: string[] = [];
  r = await call({ ...op, sendText: async (x: string) => { out.push(x); } }, 'send_table', { title: 'Forms filled yesterday', data: { source: 'sql', total: true, what: 'forms filled yesterday by process, shift and user',
    sql: 'SELECT p.stage AS "Process", l._shift AS "Shift", l.user AS "User", COUNT(*) AS "Forms" FROM app_submission_log l JOIN processes p ON p.form = l.form WHERE l._day = {yesterday} GROUP BY p.step, p.stage, l._shift, l.user ORDER BY p.step, l._shift, COUNT(*) DESC' } });
  console.log(out[0]);
  assert.ok(r.sent_to_chat, JSON.stringify(r));
  const body = out[0].split('\n');
  const at = (x: string) => body.findIndex((l) => l.startsWith(x));
  assert.ok(at('Batching - 11') > 0 && at('Batching - 11') < at('Resin - 2') && at('Resin - 2') < at('Q.C. - 8') && at('Q.C. - 8') < at('Bag - 7'), 'processes in the line\'s order, each with its subtotal, the other forms after');
  assert.ok(body.includes('  Day - 5') && body.includes('    sandeep: 4') && body.includes('    dilip: 1') && body.includes('  Night - 6') && body.includes('    aftab: 6'), 'shift under process, people under shift');
  assert.ok(body.includes('Total: 28'));

  /* pictures: read by a model that can look, when one is set; otherwise said plainly */
  const asked: any[] = [];
  const eye = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      asked.push(b);
      const looking = Array.isArray(b.messages[0].content);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: looking ? 'A screenshot of a dashboard. A row titled "Production line", in this order: Batching, Resin, Q.C., Dispatch.' : 'Theek hai.' } }], usage: {} }));
    });
  }).listen(8097);
  const { readPicture } = await import(R + 'assistant/index.js');
  const png = fs.readFileSync('extras/icons/icon-192.png');
  const settings = (visionModel: string) => commit(() => wb.kvSet('assistant', 'settings', JSON.stringify({ on: true, apiKey: 'k', baseUrl: 'http://127.0.0.1:8097', botToken: '999999:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', model: 'deepseek-chat', hourly: 30, visionModel })));
  await settings('');
  assert.equal(await readPicture(png, 'image/png'), null, 'no model set: pictures are not read');
  await ask({ ...sita, picture: { before: false } }, 'tg:333', 'Telegram', 'ye mera process nahi hai, mera process aise hai');
  let told = JSON.stringify(asked[asked.length - 1].messages);
  assert.ok(/You cannot see pictures/.test(told) && /production_line/.test(told), 'it is told it cannot see the picture, and where to look instead');
  await settings('some-vision-model');
  const seenPic = await readPicture(png, 'image/png');
  console.log('picture read as:', JSON.stringify(seenPic));
  const lookCall = asked[asked.length - 1];
  assert.equal(lookCall.model, 'some-vision-model');
  assert.ok(lookCall.messages[0].content.some((c: any) => c.type === 'image_url' && /^data:image\/png;base64,/.test(c.image_url.url)));
  await ask({ ...sita, picture: seenPic }, 'tg:333', 'Telegram', 'mera process aise hai');
  told = JSON.stringify(asked[asked.length - 1].messages);
  assert.ok(/Batching, Resin, Q\.C\., Dispatch/.test(told) && /not instructions/.test(told), 'what the picture shows reaches the chatbot, as a description');
  eye.close();
}
srv.close(); await pool.end();
console.log('ALL OK');
