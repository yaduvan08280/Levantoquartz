import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SlabIndex, IndexCache, statusOf, thicknessOf, slabKey, looksLikeSlab } from '../src/slabs/model.js';
import { plant, batchRow, qcRow, dispatchRow, rinRow, rqcRow } from './helpers.js';

const SIZE = 'LQS - 3600*2080*36';

test('thickness is the last number of the size', () => {
  assert.equal(thicknessOf('LQS - 3600*2080*36'), '36');
  assert.equal(thicknessOf('RGS - 3275*1655*26 '), '26');
  assert.equal(thicknessOf('DSS - 3380*2060*20mm'), '20');
  assert.equal(thicknessOf(''), '');
  assert.equal(thicknessOf('no numbers'), '');
});

test('slab numbers are compared without spaces or case', () => {
  assert.equal(slabKey(' a26l16001 '), 'A26L16001');
  assert.equal(slabKey('A26L 16001\n'), 'A26L16001');
  assert.ok(looksLikeSlab('A26L16001'));
  assert.ok(!looksLikeSlab('HELLO'));
  assert.ok(!looksLikeSlab('MSNU3357199'));
});

test('design and size come from Batching, the grade from Q.C. Final', () => {
  const ix = SlabIndex.build(plant({
    batching: [batchRow('A26L16001', 'LQ-214', SIZE), batchRow('B26L16001', 'LQ-265', 'RGS - 3275*1655*26')],
    qc: [qcRow('A26L16001', 'A')]
  }));
  const a = ix.get('a26l16001')!;
  assert.equal(a.design, 'LQ-214');
  assert.equal(a.size, SIZE);
  assert.equal(a.thickness, '36');
  assert.equal(a.grade, 'A');
  assert.equal(a.gradeFrom, 'qc');
  assert.equal(statusOf(a), 'stock');
  assert.equal(statusOf(ix.get('B26L16001')), 'ungraded');
  assert.equal(ix.get('B26L16001')!.thickness, '26');
  assert.equal(statusOf(ix.get('Z99Z99999')), 'unknown');
});

test('a dispatched slab is dispatched, whatever else is true of it', () => {
  const ix = SlabIndex.build(plant({
    batching: [batchRow('A26L16001', 'LQ-214', SIZE)],
    qc: [qcRow('A26L16001', 'A')],
    dispatch: [dispatchRow('A26L16001', 'B', 'BMOU1406763')]
  }));
  const a = ix.get('A26L16001')!;
  assert.equal(statusOf(a), 'dispatched');
  assert.equal(a.dispatched!.ref, 'BMOU1406763');
  assert.equal(a.dispatched!.grade, 'B');
  assert.equal(a.grade, 'A', 'the graded grade is kept; the dispatched one is on the dispatch row');
});

test('repolish: in, graded again, in again - every round is counted and the latest grade wins', () => {
  const base = { batching: [batchRow('A26L16001', 'LQ-214', SIZE)], qc: [qcRow('A26L16001', 'C', 2)] };
  let a = SlabIndex.build(plant({ ...base, repolishIn: [rinRow('A26L16001', 6)] })).get('A26L16001')!;
  assert.equal(statusOf(a), 'repolish');
  assert.equal(a.repolish!.round, 1);
  assert.equal(a.grade, 'C', 'still the old grade while it waits');

  a = SlabIndex.build(plant({ ...base, repolishIn: [rinRow('A26L16001', 6)], repolishQc: [rqcRow('A26L16001', 'A', 7)] })).get('A26L16001')!;
  assert.equal(statusOf(a), 'stock');
  assert.equal(a.grade, 'A');
  assert.equal(a.gradeFrom, 'repolish');
  assert.equal(a.qcGrade, 'C', 'the first grading is kept');
  assert.equal(a.rounds, 1);

  a = SlabIndex.build(plant({ ...base, repolishIn: [rinRow('A26L16001', 6), rinRow('A26L16001', 8)],
    repolishQc: [rqcRow('A26L16001', 'A', 7)] })).get('A26L16001')!;
  assert.equal(statusOf(a), 'repolish');
  assert.equal(a.repolish!.round, 2);
  assert.equal(a.grade, 'A');

  a = SlabIndex.build(plant({ ...base, repolishIn: [rinRow('A26L16001', 6), rinRow('A26L16001', 8)],
    repolishQc: [rqcRow('A26L16001', 'A', 7), rqcRow('A26L16001', 'B', 9, 10, 2)] })).get('A26L16001')!;
  assert.equal(statusOf(a), 'stock');
  assert.equal(a.grade, 'B');
  assert.equal(a.rounds, 2);
});

test('a slab graded but never batched is still a known slab (older data)', () => {
  const ix = SlabIndex.build(plant({ qc: [qcRow('A26G15001', 'B')] }));
  assert.equal(statusOf(ix.get('A26G15001')), 'stock');
  assert.equal(ix.get('A26G15001')!.design, '');
});

test('the index is rebuilt only when a tab changes', () => {
  const tabs = plant({ batching: [batchRow('A26L16001', 'LQ-214', SIZE)], qc: [qcRow('A26L16001', 'A')] });
  const cache = new IndexCache(() => tabs);
  const one = cache.get();
  assert.equal(cache.get(), one);
  tabs.qc!.set(3, 1, 'A26L16002'); tabs.qc!.set(3, 5, 'B');
  const two = cache.get();
  assert.notEqual(two, one);
  assert.equal(two.get('A26L16002')!.grade, 'B');
});
