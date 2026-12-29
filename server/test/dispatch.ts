/* The Dispatch app, end to end through the real server: Q.C. → repolish →
   scan → Q.C. again → dispatch, everything a load must refuse, who may do
   what, and a stock verification from start to finish.

   Dev tool. It SEEDS its own slabs, so it only runs on an empty database (or
   one it seeded before):

     DATABASE_URL=postgres://levanto:x@127.0.0.1:5432/disp npx tsx test/dispatch.ts
     ... npx tsx test/dispatch.ts seed      only fill it, to look at the screens
*/
process.env.SCHEDULER = 'off';
process.env.LOG = 'off';
import assert from 'node:assert/strict';
await import('../src/config.js');
const { pool, migrate } = await import('../src/db.js');
const { boot, rt, wb, commit, masters } = await import('../src/app.js');
const { buildServer } = await import('../src/server.js');
await migrate(); await boot();
if ((wb.tab('Batching Form')?.rows.length || 0) > 1 && wb.kvGet('test', 'seeded') !== 'dispatch') {
  console.error('This database holds data of its own. This test only runs on an empty one.');
  process.exit(1);
}

const DESIGNS = ['LQ-101', 'LQ-214', 'LQ-303', 'LQ-404'], SIZES = ['LQS - 3200*1600*20', 'LQS - 3600*2080*30'];
const slab = (n: number) => 'A26L' + String(10 + Math.floor(n / 40)) + String(n % 40 + 1).padStart(3, '0');
const day = (n: number, h = 10) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(h, 0, 0, 0); return d; };
const STAMP = 'dd/MM/yyyy HH:mm:ss';
await commit(() => {
  for (const n of ['Batching Form', 'Q.C. Final Form', 'Dispatch Form', 'unique codes', 'Repolish Scans', 'Stock Verifications', 'Stock Verification Scans', 'Stock Verification Missing', 'App Submission Log']) {
    for (const t of [wb.rawTab(n), wb.rawTab(n, 'dispatch')]) if (t) wb.deleteTab(t);
  }
  const b = wb.createTab('Batching Form'), u = wb.createTab('unique codes'), q = wb.createTab('Q.C. Final Form'), d = wb.createTab('Dispatch Form');
  const head = ['Timestamp', 'Email address', 'Slab Numbers', 'Design Code', 'Size']; while (head.length < 25) head.push('x' + head.length);
  b.appendRow([...head, 'Slab Number (A)', 'Slab Number (B)']);
  u.appendRow(['', '', 'Slab numbers']);
  q.appendRow(['Slab Number', 'Timestamp', 'Email address', 'Quality', 'Material Final Grade', 'Defects', 'Remark']);
  d.appendRow(['Timestamp', 'Email address', 'Container No.', 'Slab Number', 'Dispatched Grade', 'Grade Changed', 'Q.C. Grade']);
  /* 160 slabs: the last 10 not through Q.C.; the first 20 gone out; two Samples. */
  for (let n = 0; n < 160; n++) {
    const r: any[] = [day(20 - Math.floor(n / 10)), 'op', '', DESIGNS[n % 4], SIZES[n % 3 ? 0 : 1]]; while (r.length < 25) r.push('');
    b.appendRow([...r, slab(n), '']);
    if (n < 150) q.appendRow([slab(n), day(16 - Math.floor(n / 10), 12), 'qc1', 'Perfect', n === 30 || n === 31 ? 'Sample' : n % 7 ? 'A' : 'B']);
    if (n < 20) d.appendRow([day(2), 'lucky', 'OLDU0000001', slab(n), 'A']);
  }
  for (const t of [b, q, d]) for (let r = 2; r <= t.rows.length; r++) t.set(r, t === q ? 2 : 1, t.get(r, t === q ? 2 : 1), STAMP);
  wb.kvSet('test', 'seeded', 'dispatch');
  wb.kvDelete('dispatchaccess', 'ravi');
  for (const k of ['labelqueue', 'labelstation']) for (const x of Object.keys(wb.kvAll(k))) wb.kvDelete(k, x);
});
rt.cache.clearData();
rt.call('setFormsPassword', ['admin', 'test1234']);
await commit(() => undefined);
if (process.argv[2] === 'seed') { console.log('seeded; sign in as admin / test1234'); await pool.end(); process.exit(0); }

const app = await buildServer();
const http = async (method: string, url: string, body?: unknown, token = tok) => {
  const r = await app.inject({ method: method as any, url, headers: { authorization: 'Bearer ' + token }, ...(body === undefined ? {} : { payload: body as any }) });
  return { status: r.statusCode, ...(JSON.parse(r.body || '{}')) } as any;
};
const forms = async (fn: string, ...args: unknown[]) => (await http('POST', '/api/run/' + fn, args)).result;
const signIn = async (u: string, p: string) => (await app.inject({ method: 'POST', url: '/api/login', payload: { username: u, password: p } })).json() as any;
let tok = '';
const admin = await signIn('admin', 'test1234');
tok = admin.store.sw_tok;
let n = 0; const ok = (what: string) => console.log('ok ' + String(++n).padStart(2) + '  ' + what);
const ready = async () => (await http('GET', '/api/dispatch/ready')).ready as number;
const qcList = async (): Promise<string[]> => (await forms('api_refreshLists', tok, 'qc')).slab;
const formsDispatch = async (): Promise<string[]> => (await forms('api_dispatchSlabs', tok)).slabs;
const qc = (s: string, grade: string) => forms('api_submit', tok, 'qc', { slab: s, quality: 'Perfect', grade }, 'T' + Math.random());
const check = (s: string) => http('POST', '/api/dispatch/check', { slab: s });

/* ---- repolish ---- */
assert.equal(await ready(), 130); ok('130 slabs ready: graded, not gone');
const S = slab(150);
assert.ok((await qcList()).includes(S));
assert.ok(JSON.stringify(await forms('api_getForm', tok, 'qc')).includes('Repolish Required')); ok('the Q.C. form offers Repolish Required');
for (let round = 1; round <= 2; round++) {
  assert.equal((await qc(S, 'Repolish Required')).ok, true);
  assert.equal((await qcList()).includes(S), false);
  assert.equal((await formsDispatch()).includes(S), false);
  assert.match((await check(S)).error, /Repolish Required/);
  const again = await qc(S, 'A'); assert.equal(again.ok, false); assert.match(again.error, /Repolish tab/);
  const l = await http('GET', '/api/dispatch/repolish'); assert.deepEqual([l.waiting.length, l.ready.length, l.waiting[0].slab, l.waiting[0].times], [1, 0, S, round]);
  ok('round ' + round + ': waits for repolish, off both lists, Q.C. refused until scanned');
  assert.equal((await http('POST', '/api/dispatch/repolish', { slab: ' ' + S.toLowerCase() })).ok, true);
  assert.match((await http('POST', '/api/dispatch/repolish', { slab: S })).error, /already been scanned/);
  assert.ok((await qcList()).includes(S)); assert.equal((await formsDispatch()).includes(S), false);
  ok('round ' + round + ': scanned, back on the Q.C. form, still not for dispatch');
}
assert.equal((await qc(S, 'A')).ok, true);
assert.equal((await qcList()).includes(S), false); assert.ok((await formsDispatch()).includes(S)); assert.equal((await check(S)).grade, 'A');
assert.equal((await qc(S, 'B')).ok, false); ok('graded A: ready for dispatch, and a further Q.C. entry is refused');
assert.match((await http('POST', '/api/dispatch/repolish', { slab: slab(50) })).error, /was not sent for repolish/);
assert.match((await http('POST', '/api/dispatch/repolish', { slab: 'NOSUCH123' })).error, /not in the records/);
rt.refresh();
assert.throws(() => masters.remove('QC_GRADE', 'Repolish Required', 'x'), /cannot be removed/); ok('Masters cannot remove it');

/* ---- dispatch ---- */
assert.match((await check(slab(3))).error, /already been dispatched in OLDU0000001/);
assert.match((await check(slab(155))).error, /not been through Q\.C\./);
assert.match((await check('ZZZ999999')).error, /not in the records/);
assert.equal((await check(slab(30))).grade, ''); ok('refused: gone, not graded, unknown; a Sample must be given a grade');
const send = (slabs: any[], container = 'TEST1234567', id = '') => http('POST', '/api/dispatch/submit', { id, container, slabs });
const rows = () => wb.tab('Dispatch Form')!.rows.length;
const before = rows();
assert.match((await send([{ slab: slab(40), grade: 'A' }, { slab: slab(40), grade: 'A' }])).error, /twice/);
assert.match((await send([{ slab: slab(40), grade: 'Z' }])).error, /Choose a grade/);
assert.match((await send([{ slab: slab(40), grade: 'A' }], ' ')).error, /container/);
assert.match((await send([{ slab: slab(40), grade: 'A' }, { slab: slab(3), grade: 'A' }])).error, /already been dispatched/);
assert.equal(rows(), before); ok('a load with anything wrong saves nothing');
const load = [{ slab: slab(40), grade: 'A' }, { slab: S, grade: 'A' }, { slab: slab(42), grade: 'B' }];
const first = await send(load, 'TEST1234567', 'x1'), twice = await send(load, 'TEST1234567', 'x1');
assert.deepEqual([first.ok, twice.ok, first.count, rows()], [true, true, 3, before + 3]);
const last = wb.tab('Dispatch Form')!.rows.at(-1)!; assert.deepEqual([last[2], last[3], last[4], last[5]].map(String), ['TEST1234567', slab(42), 'B', slab(42) && (42 % 7 ? 'changed' : '')]);
assert.equal((await formsDispatch()).includes(S), false); assert.equal(await ready(), 128); ok('a load is saved once, on the Dispatch Form tab, by the form\'s own writer');
const h = await http('GET', '/api/dispatch/history'); assert.deepEqual([h.loads[0].container, h.loads[0].slabs.length, h.loads[1].slabs.length], ['TEST1234567', 3, 20]); ok('history by container');
/* A slab sent to repolish after the forms app opened its list must not go out from there either. */
assert.equal((await qc(slab(151), 'Repolish Required')).ok, true);
const viaForms = await forms('api_submit', tok, 'dispatch', { container: 'F1', slabs: [{ slab: slab(151), grade: 'A' }] }, 'T9');
assert.equal(viaForms.ok, false); assert.equal(rows(), before + 3); ok('the forms app cannot dispatch it either: ' + viaForms.error);

/* ---- access ---- */
const mk = await http('POST', '/api/admin/users', { username: 'ravi', password: 'secret12', display: 'Ravi', role: 'operator', forms: ['qc'], dispatch: ['stock', 'nonsense'] });
if (mk.status === 409) await http('PATCH', '/api/admin/users/ravi', { dispatch: ['stock'], password: 'secret12' }); else assert.equal(mk.ok, true, mk.error);
let ravi = await signIn('ravi', 'secret12'); assert.ok(ravi.apps.includes('disp'));
const as = (m: string, u: string, b?: unknown) => http(m, u, b, ravi.store.sw_tok);
assert.deepEqual((await as('GET', '/api/dispatch/me')).screens, ['stock']);
assert.equal((await as('GET', '/api/dispatch/stock')).status, 200);
for (const [m, u] of [['GET', 'ready'], ['GET', 'history'], ['POST', 'check'], ['POST', 'submit'], ['GET', 'repolish'], ['POST', 'repolish'], ['GET', 'labels'], ['POST', 'labels']]) assert.equal((await as(m, '/api/dispatch/' + u, m === 'POST' ? {} : undefined)).status, 403, u);
assert.equal((await http('GET', '/api/dispatch/me', undefined, 'nope')).status, 401);
await http('PATCH', '/api/admin/users/ravi', { dispatch: [] });
assert.equal((await as('GET', '/api/dispatch/stock')).status, 403);
await http('PATCH', '/api/admin/users/ravi', { dispatch: ['stock'] });
assert.deepEqual((await http('GET', '/api/admin/users')).users.find((x: any) => x.username === 'ravi').dispatch, ['stock']); ok('each person only the screens ticked for them, at once');

/* Someone with no production forms still signs in to the screens they have, and to nothing else. */
await http('POST', '/api/admin/users', { username: 'mona', password: 'secret12', display: 'Mona', role: 'operator', forms: 'NONE', dispatch: ['stock'] });
const mona = await signIn('mona', 'secret12'); assert.deepEqual(mona.apps, ['disp'], JSON.stringify(mona));
assert.deepEqual((await http('GET', '/api/dispatch/me', undefined, mona.store.sw_tok)).screens, ['stock']);
assert.equal((await http('POST', '/api/run/api_submit', [mona.store.sw_tok, 'qc', { slab: slab(152), quality: 'Perfect', grade: 'A' }, 'M'])).ok, false);
await http('PATCH', '/api/admin/users/mona', { dispatch: [] }); assert.equal((await signIn('mona', 'secret12')).ok, false);
await http('PATCH', '/api/admin/users/mona', { dispatch: ['stock'] }); ok('an account with no forms opens its Dispatch screens only');

/* ---- the label printer ---- */
const L = '/api/dispatch/labels', labels = () => http('GET', L);
let l = await labels(); assert.deepEqual([l.printer.set, l.printer.on], [false, false]);
/* Everything Q.C. saved above waits, repolish included, and nothing that was refused. */
const repeat = l.waiting.filter((x: any) => x.slab === S).length; assert.equal(repeat, 3); assert.equal(l.waiting.length, 4); assert.equal(l.waiting[0].copies, 3);
const e1 = [tok, 'qc', { slab: slab(152), quality: 'Perfect', grade: 'A' }, 'SAME'];
const r1 = (await http('POST', '/api/run/api_submit', e1)).result, r2 = (await http('POST', '/api/run/api_submit', e1)).result;
assert.deepEqual([r1.ok, r2.ok, r1.labels.printer, (await labels()).waiting.length], [true, true, 'none', 5]); ok('labels wait with no printer; an entry the phone sent twice has them once');
const pull = async (key: string, page: string, done: string[] = [], opened = false, held = 0, per = 1) => (await app.inject({ method: 'POST', url: '/api/label-station', payload: { key, page, done, opened, held, per } })).json() as any;
assert.match((await pull('wrong', 'p')).stop, /not set/);
assert.equal((await as('POST', L + '/station', {})).status, 403);
const key1 = (await http('POST', L + '/station', {})).key;
const j1 = await pull(key1, 'w1', [], true); assert.equal(j1.jobs.length, 5); assert.equal((await labels()).printer.on, true);
assert.equal((await pull(key1, 'w1', [j1.jobs[0].id])).jobs.length, 4); ok('the computer takes them, and again those it has not said are printed');
const held = pull(key1, 'w1', j1.jobs.map((x: any) => x.id)), t0 = Date.now(); await new Promise((r) => setTimeout(r, 300));
const r3 = (await http('POST', '/api/run/api_submit', [tok, 'qc', { slab: slab(153), quality: 'Perfect', grade: 'A' }, 'N1'])).result; assert.equal(r3.labels.printer, 'on');
const j2 = await held; assert.deepEqual(j2.jobs.map((x: any) => x.slab), [slab(153)]); assert.ok(Date.now() - t0 < 3000); ok('a phone\'s entry reaches the waiting computer at once');
const h1 = pull(key1, 'w1', [j2.jobs[0].id]); await new Promise((r) => setTimeout(r, 200)); const h2 = pull(key1, 'w2', [], true); assert.match((await h1).stop, /another window/);
const key2 = (await http('POST', L + '/station', {})).key; assert.match((await h2).stop, /not set/); assert.match((await pull(key1, 'w1')).stop, /not set/); ok('two windows or two computers never both print');
assert.equal((await http('POST', L + '/print', { slabs: [slab(60), 'NOPE1'] })).ok, false); assert.equal((await http('POST', L + '/print', { slabs: [slab(60)], copies: 2 })).ok, true);
await wb.load(); rt.cache.clearData();
const j3 = await pull(key2, 'w3', [], true); assert.deepEqual(j3.jobs.map((x: any) => [x.slab, x.copies]), [[slab(60), 2]]); ok('a reprint waits its turn, and survives a restart');
const like = async (q: string) => { const r = await http('GET', L + '/like?q=' + q); return [r.total, ...r.slabs.map((x: any) => x.slab)]; };
assert.deepEqual(await like('a26l13001'), [1, 'A26L13001']); assert.equal((await like('A26L'))[0], 160); assert.equal((await like('A26L')).length, 9); assert.deepEqual(await like('LLLLL'), [0]); assert.deepEqual(await like(''), [0]);
assert.equal((await as('GET', L + '/like?q=A26')).status, 403); ok('slab numbers are offered from any part of them');
/* On A4 it keeps one slab and hears only of the next. */
const kept = pull(key2, 'w3', [], false, 1, 3); await new Promise((r) => setTimeout(r, 200)); assert.equal((await labels()).printer.per, 3);
const r4 = (await http('POST', '/api/run/api_submit', [tok, 'qc', { slab: slab(151), quality: 'Perfect', grade: 'A' }, 'N2'])).result; assert.equal(r4.ok, false);
await http('POST', L + '/print', { slabs: [slab(61)] }); assert.equal((await kept).jobs.length, 2); ok('on A4 the computer hears of each further slab while it waits for three');
await http('POST', L + '/clear', {}); assert.equal((await labels()).waiting.length, 0);
await http('POST', L + '/station/off', {}); assert.equal((await labels()).printer.set, false); assert.match((await pull(key2, 'w3')).stop, /not set/);

/* ---- stock verification ---- */
const st = await http('GET', '/api/dispatch/stock');
assert.equal(st.stock.total, 131); assert.equal(st.stock.repolish, 1); assert.equal(st.stock.groups.reduce((a: number, g: any) => a + g.total, 0), 131);
const id = (await http('POST', '/api/dispatch/stock/start', {})).check.id;
assert.match((await as('POST', '/api/dispatch/stock/start', {})).error, /already running/);
const scan = async (s: string, who = http) => (await who('POST', '/api/dispatch/stock/' + id + '/scan', { slab: s })).scan;
assert.equal((await scan(slab(60))).kind, 'found'); assert.equal((await scan(slab(60), as as any)).kind, 'again');
assert.equal((await scan(slab(151))).note, 'Marked Repolish Required.');
assert.match((await scan(slab(3))).note, /dispatched in OLDU/); assert.equal((await scan(slab(156))).kind, 'extra'); assert.equal((await scan('XX9999999')).kind, 'extra');
let v = await http('GET', '/api/dispatch/stock/' + id);
assert.deepEqual([v.total, v.found, v.extras.length, v.recent.length], [131, 2, 3, 5]); ok('scans counted; repeats not counted; extras set apart');
await send([{ slab: slab(60), grade: 'A' }, { slab: slab(61), grade: 'A' }], 'MIDWAY'); await qc(slab(156), 'A'); await scan(slab(62));
v = await http('GET', '/api/dispatch/stock/' + id);
assert.deepEqual([v.total, v.found, v.extras.length], [131, 4, 2]); ok('a slab loaded meanwhile is not missing; one graded meanwhile is not extra');
const g = v.groups.find((x: any) => x.found); const nums = await http('GET', '/api/dispatch/stock/' + id + '/slabs?show=missing&design=' + encodeURIComponent(g.design) + '&size=' + encodeURIComponent(g.size));
assert.equal(nums.slabs.length, g.total - g.found);
const fin = (await http('POST', '/api/dispatch/stock/' + id + '/finish', {})).check;
assert.deepEqual([fin.expected, fin.found, fin.missing, fin.extra], [131, 4, 127, 2]);
assert.match((await http('POST', '/api/dispatch/stock/' + id + '/scan', { slab: slab(70) })).error, /finished/);
v = await http('GET', '/api/dispatch/stock/' + id); assert.deepEqual([v.total, v.found], [131, 4]);
const recent = await http('GET', '/api/dispatch/stock?from=' + day(3).toISOString().slice(0, 10)); assert.ok(recent.stock.total > 0 && recent.stock.total < 60); ok('finished: totals and missing kept; a "from" day narrows the stock');

/* ---- everything survives a restart ---- */
await wb.load(); rt.cache.clearData();
v = await http('GET', '/api/dispatch/stock/' + id); assert.deepEqual([v.total, v.found, v.extras.length], [131, 4, 2]);
assert.equal((await http('GET', '/api/dispatch/repolish')).waiting.length, 1); ok('the same after reading it all back from the database');

/* ---- the Dispatch workbook in Raw data ---- */
const { dispatchSheets } = await import('../src/dispatch/sheets.js');
/* A verification kept in New Base, as before this workbook existed, is moved across once. */
const mainBook = 'newbase';
await commit(() => { for (const n of ['Stock Verifications', 'Stock Verification Scans', 'Stock Verification Missing']) { const t = wb.rawTab(n, 'dispatch'); if (t) wb.moveTab(t, mainBook); } });
assert.ok(wb.rawTab('Stock Verifications', mainBook) && !wb.rawTab('Stock Verifications', 'dispatch'));
v = await http('GET', '/api/dispatch/stock/' + id); assert.deepEqual([v.total, v.found], [131, 4]);     // still read from where it is
await dispatchSheets();
assert.ok(!wb.rawTab('Stock Verifications', mainBook), 'no longer in New Base');
assert.deepEqual(wb.tabsOf('dispatch').map((t: any) => t.name).sort(), ['Slabs', 'Stock Verification Missing', 'Stock Verification Scans', 'Stock Verifications']);
v = await http('GET', '/api/dispatch/stock/' + id); assert.deepEqual([v.total, v.found, v.extras.length], [131, 4, 2]);
ok('its own sheets are moved into a workbook "Dispatch", and the app reads them there');
/* Slabs: every slab and where it stands, worked out from the forms' sheets; nothing on it can be typed. */
const sl = wb.tab('Slabs', 'dispatch')!;
const stands = (num: string) => { for (let r = 2; r <= sl.rows.length; r++) if (String(sl.get(r, 1)) === num) return String(sl.get(r, 5)); return ''; };
assert.equal(sl.rows.length - 1, (await import('../src/dispatch/model.js')).items().size);
assert.deepEqual([stands(slab(3)), stands(slab(62)), sl.isComputed(2, 1), sl.isComputed(40, 5)], ['Dispatched', 'In stock', true, true]);
/* One edit in one place: a dispatch row removed from the form's sheet in New Base puts the slab back in stock here. */
await commit(() => { const d = wb.tab('Dispatch Form')!; for (let r = d.rows.length; r >= 2; r--) if (d.rows[r - 1].map(String).includes(slab(3))) { d.deleteRows(r, 1); break; } });
await dispatchSheets();
assert.equal(stands(slab(3)), 'In stock'); ok('Slabs is worked out live from the forms\' sheets');
/* A scan corrected on the sheet is what the app counts next. */
await commit(() => { const t = wb.tab('Stock Verification Scans', 'dispatch')!; for (let r = t.rows.length; r >= 2; r--) if (String(t.get(r, 1)) === id && String(t.get(r, 5)) === 'Found') { t.deleteRows(r, 1); break; } });
v = await http('GET', '/api/dispatch/stock/' + id); assert.equal(v.found, 3); ok('a verification sheet edited by hand is read at once');
console.log('ALL OK');
await app.close(); await pool.end(); process.exit(0);
