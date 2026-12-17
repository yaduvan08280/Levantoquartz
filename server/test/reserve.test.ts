import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SlabIndex } from '../src/slabs/model.js';
import { Sessions, Refusal, type Store } from '../src/slabs/sessions.js';
import { progress, type Reservation } from '../src/slabs/reserve.js';
import { plant, batchRow, qcRow } from './helpers.js';

const S36 = 'LQS - 3600*2080*36';
/* LQ-214/36: 001-004 grade A, 005-006 grade B.   LQ-265/36: 011-013 grade A */
const tabs = () => plant({
  batching: [...['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004', 'A26L16005', 'A26L16006'].map((s) => batchRow(s, 'LQ-214', S36)),
    ...['A26L16011', 'A26L16012', 'A26L16013'].map((s) => batchRow(s, 'LQ-265', S36))],
  qc: [...['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004', 'A26L16011', 'A26L16012', 'A26L16013'].map((s) => qcRow(s, 'A')), qcRow('A26L16005', 'B'), qcRow('A26L16006', 'B')]
});
function memory(): Store {
  const data: Record<string, Record<string, string>> = {};
  const sc = (s: string) => (data[s] = data[s] || {});
  return { get: (s, k) => (k in sc(s) ? sc(s)[k] : null), set: (s, k, v) => { sc(s)[k] = v; }, del: (s, k) => { delete sc(s)[k]; }, all: (s) => ({ ...sc(s) }) };
}
function world(list: Reservation[]) {
  const t = tabs();
  const s = new Sessions({ store: memory(), slabs: () => SlabIndex.build(t), now: () => 1_000_000, dispatchGrades: () => ['A', 'B', 'C'], epoch: () => 1, reservations: () => list });
  s.hello('Scanner 1', 'd1', 'op'); s.hello('Scanner 2', 'd2', 'op');
  const scan = (st: string, c: string) => s.scan(st, st === 'Scanner 1' ? 'd1' : 'd2', c);
  return { s, scan };
}
const res = (o: Partial<Reservation>): Reservation => ({ id: 'R1', refType: 'container', ref: 'CONT1', slabs: [], lines: [], by: 'office', at: 1, ...o });
const LINE_A = { design: 'LQ-214', size: S36, thickness: '36', grade: 'A' };

test('exact slabs reserved: only those numbers are accepted, and the scanner is told which', () => {
  const w = world([res({ slabs: ['A26L16001', 'A26L16002'] })]);
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'cont1' });
  const wrong = w.scan('Scanner 1', 'A26L16003');
  assert.deepEqual([wrong.colour, wrong.code, wrong.message], ['red', 'notreserved', 'Not reserved for CONT1']);
  assert.equal(wrong.hint, 'Scan A26L16001, A26L16002');
  assert.equal(w.scan('Scanner 1', 'A26L16001').colour, 'green');
  assert.equal(w.scan('Scanner 1', 'A26L16011').hint, 'Scan A26L16002');
  assert.equal(w.scan('Scanner 1', 'A26L16002').colour, 'green');
  assert.equal(w.scan('Scanner 1', 'A26L16004').hint, 'This load is complete');
  assert.equal(w.s.get(id)!.scans.length, 2);
});

test('quantities reserved: the right type up to the count, never more, never another type or grade', () => {
  const w = world([res({ lines: [{ ...LINE_A, qty: 2 }, { design: 'LQ-265', size: S36, thickness: '36', grade: 'A', qty: 1 }] })]);
  w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'CONT1' });
  assert.equal(w.scan('Scanner 1', 'A26L16001').colour, 'green');
  const wrongGrade = w.scan('Scanner 1', 'A26L16005');
  assert.equal(wrongGrade.code, 'notreserved', 'same design, grade B: not what was reserved');
  assert.match(wrongGrade.hint!, /1 more of LQ-214 .* grade A; 1 more of LQ-265/);
  assert.equal(w.scan('Scanner 1', 'A26L16002').colour, 'green');
  const over = w.scan('Scanner 1', 'A26L16003');
  assert.deepEqual([over.colour, over.code], ['red', 'full']);
  assert.match(over.message, /Enough already: 2 of LQ-214/);
  assert.equal(w.scan('Scanner 1', 'A26L16011').colour, 'green');
  assert.equal(w.scan('Scanner 1', 'A26L16012').code, 'full');
});

test('both ways in one reservation: numbered slabs do not use up the quantity', () => {
  const r = res({ slabs: ['A26L16001'], lines: [{ ...LINE_A, qty: 1 }] });
  const w = world([r]);
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'CONT1' });
  assert.equal(w.scan('Scanner 1', 'A26L16001').colour, 'green');
  assert.equal(w.scan('Scanner 1', 'A26L16002').colour, 'green', 'the one-of-type place is still free');
  assert.equal(w.scan('Scanner 1', 'A26L16003').code, 'full');
  const p = progress(r, w.s.get(id)!.scans);
  assert.deepEqual([p.done, p.total], [2, 2]);
});

test('the supervisor cannot bend a reserved load: no grade change, no adding by hand', () => {
  const w = world([res({ lines: [{ ...LINE_A, qty: 2 }] })]);
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'CONT1' });
  w.scan('Scanner 1', 'A26L16001');
  assert.throws(() => w.s.setGrade(id, 'A26L16001', 'B'), /reserved/);
  assert.equal(w.s.addByHand(id, 'A26L16005').code, 'notreserved');
  w.s.remove(id, 'A26L16001');                       // taking a wrong one back out is still allowed
  assert.equal(w.s.get(id)!.scans.length, 0);
});

test('a slab reserved by number is refused in every other load, and cannot go to repolish', () => {
  const w = world([res({ slabs: ['A26L16001'] })]);
  w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'OTHER9' });
  const r = w.scan('Scanner 1', 'A26L16001');
  assert.deepEqual([r.code, r.message], ['reserved', 'Reserved for CONT1']);
  assert.equal(w.scan('Scanner 1', 'A26L16002').colour, 'green', 'a load with no reservation is free, as before');
  const rp = w.s.start({ kind: 'repolish', stations: [], by: 'sup' });
  assert.equal(w.s.addByHand(rp.id, 'A26L16001').code, 'reserved');
  /* the same number as a container, but a domestic order: a different load */
  w.s.start({ kind: 'dispatch', stations: ['Scanner 2'], by: 'sup', refType: 'domestic', ref: 'CONT1' });
  assert.equal(w.scan('Scanner 2', 'A26L16001').code, 'reserved');
});

test('without any reservation nothing changes', () => {
  const w = world([]);
  const { id } = w.s.start({ kind: 'dispatch', stations: ['Scanner 1'], by: 'sup', refType: 'container', ref: 'CONT1' });
  assert.equal(w.scan('Scanner 1', 'A26L16005').colour, 'green');
  w.s.setGrade(id, 'A26L16005', 'A');
  assert.equal(w.s.get(id)!.scans[0].grade, 'A');
  assert.ok(Refusal);
});
