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

/* seed: 10 days x 30 slabs */
const designs = ['LQ-101', 'LQ-202', 'LQ-303', 'LQ-404'];
const base = new Date(); base.setHours(10, 0, 0, 0);
await commit(() => {
  for (const n of [defs.batching.tab, defs.qc.tab, defs.dispatch.tab, defs.resin.tab]) { const t = wb.tab(n); if (t) wb.deleteTab(t); }
  const b = wb.createTab(defs.batching.tab); b.appendRow(['Timestamp', 'Slab Number (A)', 'Slab Number (B)', 'Design Code', 'Size']);
  const q = wb.createTab(defs.qc.tab); q.appendRow(['Timestamp', 'Slab Number', 'Final Grade']);
  const d = wb.createTab(defs.dispatch.tab); d.appendRow(['Timestamp', 'Slab Number', 'Container No', 'Dispatched Grade']);
  const r = wb.createTab(defs.resin.tab); r.appendRow(['Timestamp', 'Supplier', 'Resin Kg', 'Rate']);
  let n = 0;
  for (let day = 12; day >= 1; day--) {
    for (let i = 0; i < 30; i++) {
      n++;
      const ts = new Date(base.getTime() - day * 86400000 + (i % 2 ? 11 * 3600000 : 0) + i * 60000);   // odd ones in the night shift
      const slab = 'S' + String(n).padStart(4, '0');
      b.appendRow([ts, i % 2 ? '' : slab, i % 2 ? slab : '', designs[n % 4], n % 3 ? '3200*1600*20' : '3600*2080*30']);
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
assert.equal(readValue(op, spec.values.produced).value, inRange.length);
const t = readTable(op, spec.blocks[2].data);
console.log(t.columns.join(' | ')); for (const row of t.rows) console.log(row.join(' | ')); console.log(t.total!.join(' | '), '\n', t.scope);
const cA = t.columns.indexOf('A');
for (const row of t.rows) { const day = [...new Set(inRange.map((s: any) => s.day))].sort()[t.rows.indexOf(row)]; assert.equal(row[cA], inRange.filter((s: any) => s.day === day && s.qc && s.qc.grade === 'A').length); }
assert.equal(t.total![t.total!.length - 1], inRange.length);
assert.equal(t.rows.reduce((n: number, row: any) => n + row[row.length - 1], 0), inRange.length);
const rt2 = readTable(op, spec.blocks[5].data);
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
      : { role: 'assistant', content: 'Recurring reports are set up by the Super Admin (super-admins only), not here.' };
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
llm.close();
srv.close(); await pool.end();
console.log('ALL OK');
