import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Sessions, Refusal, type Store } from '../src/slabs/sessions.js';
import { SlabIndex, type SourceTabs } from '../src/slabs/model.js';
import { plant, batchRow, qcRow, dispatchRow, rinRow } from './helpers.js';

const SIZE = 'LQS - 3600*2080*36';

function memory(): Store & { data: Record<string, Record<string, string>> } {
  const data: Record<string, Record<string, string>> = {};
  const sc = (s: string) => (data[s] = data[s] || {});
  return {
    data,
    get: (s, k) => (k in sc(s) ? sc(s)[k] : null),
    set: (s, k, v) => { sc(s)[k] = v; },
    del: (s, k) => { delete sc(s)[k]; },
    all: (s) => ({ ...sc(s) })
  };
}

function world(tabs?: SourceTabs) {
  const t = tabs || plant({
    batching: ['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004', 'A26L16005', 'A26L16006', 'A26L16007'].map((s) => batchRow(s, 'LQ-214', SIZE)),
    qc: [qcRow('A26L16001', 'A'), qcRow('A26L16002', 'B'), qcRow('A26L16003', 'Sample'), qcRow('A26L16004', 'A'), qcRow('A26L16005', 'C'), qcRow('A26L16007', 'A')],
    dispatch: [dispatchRow('A26L16004', 'A', 'OLD1234567')],
    repolishIn: [rinRow('A26L16005')]
  });
  const clock = { now: 1_000_000 }, store = memory(), box = { epoch: 1 };
  const make = () => new Sessions({ store, slabs: () => SlabIndex.build(t), now: () => clock.now, dispatchGrades: () => ['A', 'B', 'C', 'E', 'A#', 'B#'], epoch: () => box.epoch });
  return { t, clock, store, box, make, s: make() };
}

test('a station ignores scans until a supervisor starts a session on it', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const r = w.s.scan('Scanner 1', 'dev1', 'A26L16001');
  assert.equal(r.code, 'waiting');
  assert.equal(r.colour, 'idle');
  assert.equal(w.s.list().length, 0);
});

test('a station name is one device at a time', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  assert.throws(() => w.s.hello('scanner  1', 'dev2', 'op2'), Refusal);
  w.clock.now += 25_000;                      // dev1 went away
  assert.equal(w.s.hello('Scanner 1', 'dev2', 'op2').device, 'dev2');
});

test('dispatch: green for a good slab, red for each reason in the brief', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const sess = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'bmou1406763' });
  assert.equal(sess.ref, 'BMOU1406763');
  const scan = (c: string) => w.s.scan('Scanner 1', 'dev1', c);
  let r = scan(' a26l16001 ');
  assert.deepEqual([r.colour, r.code, r.grade, r.design, r.thickness], ['green', 'ok', 'A', 'LQ-214', '36']);
  assert.equal(scan('A26L16001').code, 'twice');
  assert.equal(scan('A26L16004').code, 'dispatched');
  assert.equal(scan('A26L16005').code, 'repolish');
  assert.equal(scan('A26L16006').code, 'ungraded');
  assert.equal(scan('ZZZ').code, 'unknown');
  assert.equal(scan('  ').code, 'empty');
  for (const c of ['A26L16004', 'A26L16005', 'A26L16006', 'ZZZ']) assert.equal(scan(c).colour, 'red');
  r = scan('A26L16003');                         // graded Sample: accepted, grade left for the supervisor
  assert.equal(r.colour, 'green');
  assert.equal(w.s.get(sess.id)!.scans.length, 2);
  assert.equal(w.s.get(sess.id)!.scans[1].grade, '');
  assert.equal(w.s.get(sess.id)!.scans[1].wasGrade, 'Sample');
});

test('the supervisor can change a grade (dispatch grades only) or remove a scan', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  w.s.scan('Scanner 1', 'dev1', 'A26L16001'); w.s.scan('Scanner 1', 'dev1', 'A26L16003');
  assert.match(w.s.blockers(id)[0], /no dispatch grade/);
  assert.throws(() => w.s.setGrade(id, 'A26L16003', 'Sample'), Refusal);
  assert.throws(() => w.s.setGrade(id, 'A26L16003', 'C#'), Refusal);
  w.s.setGrade(id, 'A26L16003', 'B');
  w.s.setGrade(id, 'A26L16001', 'B');
  assert.deepEqual(w.s.blockers(id), []);
  assert.deepEqual(w.s.get(id)!.scans.map((x) => [x.slab, x.grade, x.wasGrade]), [['A26L16001', 'B', 'A'], ['A26L16003', 'B', 'Sample']]);
  w.s.remove(id, 'a26l16003');
  assert.equal(w.s.get(id)!.scans.length, 1);
  assert.equal(w.s.scan('Scanner 1', 'dev1', 'A26L16003').colour, 'green', 'a removed slab can be scanned again');
  assert.throws(() => w.s.remove(id, 'A26L16009'), Refusal);
});

test('two sessions on two stations run at once and cannot share a slab or a station', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op'); w.s.hello('Scanner 2', 'dev2', 'op2');
  const a = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  const b = w.s.start({ kind: 'dispatch', stations: ['Scanner 2'], by: 'sup', refType: 'domestic', ref: 'Order 77' });
  assert.equal(b.refType, 'domestic'); assert.equal(b.ref, 'Order 77');
  assert.throws(() => w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C2' }), /already scanning/);
  assert.throws(() => w.s.start({ kind: 'dispatch', stations: ['Scanner 9'], by: 'sup', refType: 'container', ref: 'C2' }), /not waiting/);
  assert.equal(w.s.scan('Scanner 1', 'dev1', 'A26L16001').colour, 'green');
  assert.equal(w.s.scan('Scanner 2', 'dev2', 'A26L16001').code, 'elsewhere');
  assert.equal(w.s.scan('Scanner 2', 'dev2', 'A26L16002').colour, 'green');
  assert.equal(w.s.get(a.id)!.scans.length, 1); assert.equal(w.s.get(b.id)!.scans.length, 1);
  assert.deepEqual(w.s.online().map((x) => [x.name, x.busy && x.busy.ref]), [['Scanner 1', 'C1'], ['Scanner 2', 'Order 77']]);
});

test('a session needs a reference and a station; one open session per container', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op'); w.s.hello('Scanner 2', 'dev2', 'op');
  assert.throws(() => w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: '  ' }), /container number/);
  assert.throws(() => w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'domestic', ref: '' }), /order ID/);
  assert.throws(() => w.s.start({ kind: 'dispatch', stations: [], by: 'sup', refType: 'container', ref: 'C1' }), /scanner/);
  w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  assert.throws(() => w.s.start({ kind: 'dispatch', stations: ['Scanner 2'], by: 'sup', refType: 'container', ref: 'c1' }), /already an open session/);
});

test('the session lives on the server: it survives a restart, scans and all', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  w.s.scan('Scanner 1', 'dev1', 'A26L16001'); w.s.scan('Scanner 1', 'dev1', 'A26L16002');
  w.s.setGrade(id, 'A26L16002', 'A');
  const again = w.make();                          // a new process, the same store
  const s = again.get(id)!;
  assert.deepEqual(s.scans.map((x) => [x.slab, x.grade]), [['A26L16001', 'A'], ['A26L16002', 'A']]);
  assert.equal(s.ref, 'C1'); assert.deepEqual(s.stations, ['Scanner 1']);
  /* the station comes back and is scanning for the same session without anyone touching anything */
  again.hello('Scanner 1', 'dev1', 'op');
  assert.equal(again.scan('Scanner 1', 'dev1', 'A26L16007').colour, 'green');
  assert.equal(again.get(id)!.scans.length, 3);
});

test('closing a session leaves nothing behind and locks the station', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  w.s.scan('Scanner 1', 'dev1', 'A26L16001');
  w.s.close(id);
  assert.equal(w.s.get(id), null);
  assert.deepEqual(w.store.data.slabsess, {}); assert.deepEqual(w.store.data.slabscan, {});
  assert.equal(w.s.scan('Scanner 1', 'dev1', 'A26L16002').code, 'waiting');
  assert.throws(() => w.s.close(id), Refusal);
});

test('Done is refused while a scanned slab has since been dispatched elsewhere', () => {
  const tabs = plant({ batching: [batchRow('A26L16001', 'LQ-214', SIZE), batchRow('A26L16002', 'LQ-214', SIZE)], qc: [qcRow('A26L16001', 'A'), qcRow('A26L16002', 'A')], dispatch: [] });
  const w = world(tabs);
  w.s.hello('Scanner 1', 'dev1', 'op');
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  w.s.scan('Scanner 1', 'dev1', 'A26L16001'); w.s.scan('Scanner 1', 'dev1', 'A26L16002');
  assert.deepEqual(w.s.blockers(id), []);
  tabs.dispatch!.rows.push(dispatchRow('A26L16002', 'A', 'MANUAL1'));   // the manual form got there first
  tabs.dispatch!.version++;
  assert.match(w.s.blockers(id).join(' '), /A26L16002 is now already dispatched/);
  w.s.remove(id, 'A26L16002');
  assert.deepEqual(w.s.blockers(id), []);
});

test('an empty session cannot be saved', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  assert.match(w.s.blockers(id)[0], /Nothing has been scanned/);
});

test('waiting screens hear about a change at once, and give up quietly otherwise', async () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const v = w.s.version;
  let woke = false;
  const p = w.s.wait(v, 5000).then(() => { woke = true; });
  w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  await p;
  assert.ok(woke && w.s.version > v);
  const t0 = Date.now();
  await w.s.wait(w.s.version, 40);
  assert.ok(Date.now() - t0 >= 30);
  await w.s.wait(w.s.version - 1, 5000);            // already behind: answers at once
});

test('a restore of the data underneath replaces what is in memory', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op');
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'C1' });
  for (const k of Object.keys(w.store.data.slabsess)) delete w.store.data.slabsess[k];
  w.box.epoch++;
  assert.equal(w.s.get(id), null);
});

test('Repolish In: only graded slabs still in the plant, by scanner or from the list, with or without a scanner', () => {
  const w = world();
  const { id } = w.s.start({ kind: 'repolish', stations: [], by: 'sup' });      // list only: no scanner needed
  assert.equal(w.s.addByHand(id, 'A26L16001').colour, 'green');
  assert.equal(w.s.addByHand(id, 'A26L16001').code, 'twice');
  assert.equal(w.s.addByHand(id, 'A26L16004').code, 'dispatched');
  assert.equal(w.s.addByHand(id, 'A26L16005').code, 'repolish', 'already in repolish');
  assert.equal(w.s.addByHand(id, 'A26L16006').code, 'ungraded');
  assert.equal(w.s.addByHand(id, 'NOPE').code, 'unknown');
  assert.equal(w.s.addByHand(id, 'A26L16003').colour, 'green', 'any grade can go to repolish, Sample included');
  assert.deepEqual(w.s.get(id)!.scans.map((x) => [x.slab, x.via, x.wasGrade]), [['A26L16001', 'list', 'A'], ['A26L16003', 'list', 'Sample']]);
  assert.deepEqual(w.s.blockers(id), []);
  assert.throws(() => w.s.setGrade(id, 'A26L16001', 'B'), Refusal, 'grades are not changed on the way into repolish');

  w.s.hello('Scanner 1', 'dev1', 'op');
  w.s.setStations(id, ['Scanner 1']);
  assert.equal(w.s.scan('Scanner 1', 'dev1', 'A26L16002').colour, 'green');
  assert.equal(w.s.get(id)!.scans[2].via, 'scanner');
});

test('a slab being sent to repolish cannot be loaded for dispatch at the same time - only within the same kind', () => {
  const w = world();
  w.s.hello('Scanner 1', 'dev1', 'op'); w.s.hello('Scanner 2', 'dev2', 'op');
  const a = w.s.start({ kind: 'repolish', stations: ['Scanner 1'], by: 'sup' });
  const b = w.s.start({ kind: 'repolish', stations: ['Scanner 2'], by: 'sup' });
  assert.equal(w.s.scan('Scanner 1', 'dev1', 'A26L16001').colour, 'green');
  assert.equal(w.s.scan('Scanner 2', 'dev2', 'A26L16001').code, 'elsewhere');
  assert.ok(a.id !== b.id);
});
