import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SlabIndex } from '../src/slabs/model.js';
import { dispatchList, latestGrades } from '../src/slabs/overlay.js';
import { plant, batchRow, qcRow, rinRow, rqcRow } from './helpers.js';

const SIZE = 'LQS - 3600*2080*36';
const ALLOWED = { A: true, B: true, C: true, E: true, 'A#': true, 'B#': true };
const base = {
  batching: ['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004'].map((s) => batchRow(s, 'LQ-214', SIZE)),
  qc: [qcRow('A26L16001', 'A'), qcRow('A26L16002', 'C'), qcRow('A26L16003', 'C'), qcRow('A26L16004', 'B')]
};
const asForm = () => ({ order: ['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004'], grade: { A26L16001: 'A', A26L16002: 'C', A26L16003: 'C', A26L16004: 'B' } as Record<string, string> });

test('with no repolish records the Dispatch form sees exactly what it saw before', () => {
  const ix = SlabIndex.build(plant(base));
  const f = asForm();
  assert.deepEqual(dispatchList(ix, f.order, f.grade, ALLOWED), ['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004']);
  assert.deepEqual(f.grade, asForm().grade);
  const q = { A26L16001: 'A', A26L16002: 'C' };
  latestGrades(ix, q);
  assert.deepEqual(q, { A26L16001: 'A', A26L16002: 'C' });
});

test('a slab waiting in repolish leaves the dispatch candidates', () => {
  const ix = SlabIndex.build(plant({ ...base, repolishIn: [rinRow('A26L16002')] }));
  const f = asForm();
  assert.deepEqual(dispatchList(ix, f.order, f.grade, ALLOWED), ['A26L16001', 'A26L16003', 'A26L16004']);
  assert.ok(!('A26L16002' in f.grade));
});

test('after Repolish QC the slab is a candidate again, with its new grade', () => {
  const ix = SlabIndex.build(plant({ ...base, repolishIn: [rinRow('A26L16002'), rinRow('A26L16003')],
    repolishQc: [rqcRow('A26L16002', 'A'), rqcRow('A26L16003', 'Sample')] }));
  const f = asForm();
  assert.deepEqual(dispatchList(ix, f.order, f.grade, ALLOWED), ['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004']);
  assert.equal(f.grade.A26L16002, 'A');
  assert.equal(f.grade.A26L16003, '', 'a grade that is never dispatched arrives with nothing pre-selected, as before');
  const q: Record<string, string> = { A26L16002: 'C', A26L16003: 'C', A26L16004: 'B' };
  latestGrades(ix, q);
  assert.deepEqual(q, { A26L16002: 'A', A26L16003: 'Sample', A26L16004: 'B' }, '"Grade Changed" is judged against the newest grading');
});
