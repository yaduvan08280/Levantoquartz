import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SlabIndex } from '../src/slabs/model.js';
import { stockReport, stockSets, setWords } from '../src/slabs/stock.js';
import { Sessions, Refusal, type Store } from '../src/slabs/sessions.js';
import { plant, batchRow, qcRow, dispatchRow, rinRow, at } from './helpers.js';

const S36 = 'LQS - 3600*2080*36', S26 = 'LQS - 3600*2080*26';
/* 214/36: 001 A, 002 A, 003 A (dispatched), 004 A (in repolish), 005 B     265/26: B01 A, B02 A      ungraded: 009 */
const tabs = () => plant({
  batching: [...['A26L16001', 'A26L16002', 'A26L16003', 'A26L16004', 'A26L16005', 'A26L16009'].map((s) => batchRow(s, 'LQ-214', S36)),
    batchRow('B26L16001', 'LQ-265', S26), batchRow('B26L16002', 'LQ-265', S26)],
  qc: [qcRow('A26L16001', 'A'), qcRow('A26L16002', 'A'), qcRow('A26L16003', 'A'), qcRow('A26L16004', 'A'), qcRow('A26L16005', 'B'),
    qcRow('B26L16001', 'A'), qcRow('B26L16002', 'A')],
  dispatch: [dispatchRow('A26L16003', 'A', 'OLD1', 5)],
  repolishIn: [rinRow('A26L16004')]
});
const SET = { design: 'LQ-214', size: S36, thickness: '36', grade: 'A' };
const scan = (slab: string, t = at(20).getTime()) => ({ slab, at: t, station: 'Scanner 1', via: 'scanner' });

test('in stock means graded and not dispatched; the sets and their counts', () => {
  const sets = stockSets(SlabIndex.build(tabs()));
  assert.deepEqual(sets.map((s) => [s.design, s.thickness, s.grade, s.count]), [['LQ-214', '36', 'A', 2], ['LQ-214', '36', 'B', 1], ['LQ-265', '26', 'A', 2]]);
});

test('open check: a table per design, size, thickness and grade - should be, scanned, difference', () => {
  const ix = SlabIndex.build(tabs());
  const r = stockReport(ix, { mode: 'open' }, [scan('A26L16001'), scan('B26L16001'), scan('B26L16002')]);
  assert.deepEqual(r.groups.map((g) => [g.design, g.grade, g.shouldBe, g.scanned, g.diff]),
    [['LQ-214', 'A', 2, 1, -1], ['LQ-214', 'B', 1, 0, -1], ['LQ-265', 'A', 2, 2, 0]]);
  assert.deepEqual(r.totals, { shouldBe: 5, matched: 3, missing: 2, extra: 0, repolish: 1, left: 0, older: 0 });
  assert.deepEqual(r.missing.map((x) => x.slab).sort(), ['A26L16002', 'A26L16005']);
});

test('extra: scanned but dispatched, never graded, or not a slab number at all', () => {
  const ix = SlabIndex.build(tabs());
  const r = stockReport(ix, { mode: 'open' }, [scan('A26L16003'), scan('A26L16009'), scan('WHAT')]);
  assert.deepEqual(r.extra.map((x) => [x.slab, x.why]).sort(), [['A26L16003', 'Recorded as dispatched in OLD1'], ['A26L16009', 'Never graded'], ['WHAT', 'Unknown number']]);
  assert.equal(r.totals.matched, 0);
});

test('slabs in repolish are listed on their own - never missing, scanned or not', () => {
  const ix = SlabIndex.build(tabs());
  let r = stockReport(ix, { mode: 'open' }, []);
  assert.deepEqual(r.repolish.map((x) => [x.slab, x.scanned]), [['A26L16004', false]]);
  assert.ok(!r.missing.some((x) => x.slab === 'A26L16004'));
  r = stockReport(ix, { mode: 'open' }, [scan('A26L16004')]);
  assert.deepEqual(r.repolish.map((x) => [x.slab, x.scanned]), [['A26L16004', true]]);
  assert.equal(r.totals.extra, 0);
});

test('by set: only that set is expected; a slab from another set is an extra', () => {
  const ix = SlabIndex.build(tabs());
  const r = stockReport(ix, { mode: 'set', set: SET }, [scan('A26L16001'), scan('A26L16005'), scan('B26L16001')]);
  assert.deepEqual(r.totals, { shouldBe: 2, matched: 1, missing: 1, extra: 2, repolish: 1, left: 0, older: 0 });
  assert.deepEqual(r.missing.map((x) => x.slab), ['A26L16002']);
  assert.match(r.extra.find((x) => x.slab === 'A26L16005')!.why, /Not in this set: LQ-214.*grade B/);
  assert.equal(r.groups.length, 1);
  assert.equal(setWords(SET), 'LQ-214 · LQS - 3600*2080*36 · 36 mm · grade A');
});

test('a slab dispatched during the check drops out of "should be"', () => {
  const t = tabs();
  const started = at(20).getTime();
  let r = stockReport(SlabIndex.build(t), { mode: 'set', set: SET }, [scan('A26L16001', started)]);
  assert.equal(r.totals.shouldBe, 2);
  /* 002 is loaded and dispatched while the check is still open: it was never scanned */
  t.dispatch!.rows.push([new Date(started + 600000), 'lucky', 'NEW1', 'A26L16002', 'A']);
  /* 001 was scanned first and then dispatched */
  t.dispatch!.rows.push([new Date(started + 900000), 'lucky', 'NEW1', 'A26L16001', 'A']);
  r = stockReport(SlabIndex.build(t), { mode: 'set', set: SET }, [scan('A26L16001', started)]);
  assert.deepEqual(r.totals, { shouldBe: 0, matched: 0, missing: 0, extra: 0, repolish: 1, left: 1, older: 0 });
  assert.match(r.left[0].why, /Dispatched during the check \(NEW1\)/);
});

/* ---- the session side of a stock check ---- */
function memory(): Store {
  const data: Record<string, Record<string, string>> = {};
  const sc = (s: string) => (data[s] = data[s] || {});
  return { get: (s, k) => (k in sc(s) ? sc(s)[k] : null), set: (s, k, v) => { sc(s)[k] = v; }, del: (s, k) => { delete sc(s)[k]; }, all: (s) => ({ ...sc(s) }) };
}
function live() {
  const t = tabs();
  const s = new Sessions({ store: memory(), slabs: () => SlabIndex.build(t), now: () => at(20).getTime(), dispatchGrades: () => ['A', 'B', 'C'], epoch: () => 1 });
  s.hello('Scanner 1', 'd1', 'op'); s.hello('Scanner 2', 'd2', 'op');
  return { t, s };
}

test('stock check session: the station says green for a slab that belongs, red for an extra, and takes two scanners', () => {
  const { s } = live();
  const { id } = s.start({ kind: 'stock', stations: ['Scanner 1', 'Scanner 2'], by: 'sup', stock: { mode: 'set', set: SET } });
  assert.equal(s.scan('Scanner 1', 'd1', 'A26L16001').colour, 'green');
  assert.equal(s.scan('Scanner 2', 'd2', 'A26L16001').code, 'twice');
  let r = s.scan('Scanner 2', 'd2', 'B26L16001');
  assert.deepEqual([r.colour, r.code], ['red', 'extra']); assert.match(r.message, /Not in this set/);
  r = s.scan('Scanner 1', 'd1', 'A26L16003');
  assert.deepEqual([r.colour, r.message], ['red', 'Recorded as dispatched in OLD1']);
  r = s.scan('Scanner 1', 'd1', 'A26L16004');
  assert.equal(r.colour, 'green'); assert.match(r.message, /In repolish/);
  assert.equal(s.get(id)!.scans.length, 4, 'extras are kept too: they are a finding');
  assert.deepEqual(s.blockers(id), []);
});

test('a slab with no sticker: one of the set\'s leftover numbers is assigned, and counts as found', () => {
  const { s, t } = live();
  const { id } = s.start({ kind: 'stock', stations: ['Scanner 1'], by: 'sup', stock: { mode: 'set', set: SET } });
  s.scan('Scanner 1', 'd1', 'A26L16001');
  assert.throws(() => s.assign(id, 'A26L16001'), /already been scanned/);
  assert.throws(() => s.assign(id, 'A26L16005'), /not one of this set/);
  assert.throws(() => s.assign(id, 'A26L16003'), /not one of this set/);
  const a = s.assign(id, 'a26l16002');
  assert.equal(a.via, 'assigned');
  const r = stockReport(SlabIndex.build(t), s.get(id)!.stock!, s.get(id)!.scans);
  assert.deepEqual(r.totals, { shouldBe: 2, matched: 2, missing: 0, extra: 0, repolish: 1, left: 0, older: 0 });
  assert.equal(r.matched.find((x) => x.slab === 'A26L16002')!.why, 'Assigned in stock check');
  const open = s.start({ kind: 'stock', stations: ['Scanner 2'], by: 'sup', stock: { mode: 'open' } });
  assert.throws(() => s.assign(open.id, 'A26L16005'), Refusal, 'only in a check of one set');
});

/* ---- the stock start date ---- */
/* gradings in helpers are on 2 Dec; one slab is graded again later, on 18 Dec */
const laterTabs = () => {
  const t = tabs();
  t.qc!.rows.push(qcRow('A26L16009', 'A', 18));           // 009 was ungraded: now graded on the 18th
  return t;
};
const FROM = at(10, 0).getTime();                          // stock counted from 10 Dec

test('with a stock start date only slabs graded on or after it are expected', () => {
  const ix = SlabIndex.build(laterTabs());
  assert.equal(stockSets(ix).reduce((n, s) => n + s.count, 0), 6, 'no date: everything graded and not dispatched');
  assert.deepEqual(stockSets(ix, FROM).map((s) => [s.design, s.grade, s.count]), [['LQ-214', 'A', 1]]);
  const r = stockReport(ix, { mode: 'open', from: FROM }, []);
  assert.deepEqual(r.totals, { shouldBe: 1, matched: 0, missing: 1, extra: 0, repolish: 1, left: 0, older: 0 });
  assert.deepEqual(r.missing.map((x) => x.slab), ['A26L16009'], 'the old ones are not "missing"');
});

test('an older slab that is really there is listed as found - not extra, not expected', () => {
  const ix = SlabIndex.build(laterTabs());
  const r = stockReport(ix, { mode: 'open', from: FROM }, [scan('A26L16001'), scan('A26L16009'), scan('A26L16003')]);
  assert.deepEqual(r.totals, { shouldBe: 1, matched: 1, missing: 0, extra: 1, repolish: 1, left: 0, older: 1 });
  assert.deepEqual(r.older.map((x) => [x.slab, x.why]), [['A26L16001', 'Graded before the stock start date']]);
  assert.equal(r.extra[0].slab, 'A26L16003', 'a dispatched slab is still an extra');
});

test('a slab graded again after repolish counts from that newer grading', () => {
  const t = tabs();
  t.repolishQc = plant({ repolishQc: [['A26L16004', at(15), 'qc1', 'Perfect', 'B', '', '', 1]] }).repolishQc;
  const ix = SlabIndex.build(t);
  assert.deepEqual(stockSets(ix, FROM).map((s) => [s.grade, s.count]), [['B', 1]]);
});

test('the date is fixed when a check starts; the station and assigning follow it', () => {
  const t = laterTabs();
  const s = new Sessions({ store: memory(), slabs: () => SlabIndex.build(t), now: () => at(20).getTime(), dispatchGrades: () => ['A', 'B', 'C'], epoch: () => 1 });
  s.hello('Scanner 1', 'd1', 'op');
  const { id } = s.start({ kind: 'stock', stations: ['Scanner 1'], by: 'sup', stock: { mode: 'set', set: SET, from: FROM } });
  const old = s.scan('Scanner 1', 'd1', 'A26L16001');
  assert.equal(old.colour, 'green'); assert.match(old.message, /Older stock/);
  assert.equal(s.scan('Scanner 1', 'd1', 'A26L16009').message, 'OK');
  assert.throws(() => s.assign(id, 'A26L16002'), /not one of this set/, 'an old number cannot be handed to an unlabelled slab');
  assert.equal(s.get(id)!.stock!.from, FROM);
});
