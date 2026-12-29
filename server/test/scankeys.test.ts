/* The scanner listener of the Store and Dispatch apps: what counts as a scan.
   The file itself touches no page, so it is tested here with the server. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ScanKeys, PAUSE, type ScanRules } from '../../store/src/scankeys.ts';

const store: ScanRules = { min: 8, label: /^LQ[IS][A-Z0-9]{12}$/, clean: (s) => s.trim().toUpperCase() };
const slabs: ScanRules = { min: 6, label: /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{6,16}$/, clean: (s) => s.replace(/\s+/g, '').toUpperCase() };
const LABEL = 'LQIAB12CD34EF56';

/** Sends a code key by key, `gap(i)` ms before each key after the first, then Enter (or lets the keys stop). */
function send(r: ScanKeys, at: number, code: string, gap: number | ((i: number) => number), o: { enter?: boolean; blind?: boolean } = {}) {
  let now = at, fresh = 0;
  for (let i = 0; i < code.length; i++) {
    if (i) now += typeof gap === 'number' ? gap : gap(i);
    if (r.begins(now)) fresh++;
    r.add(o.blind ? '' : code[i], now);
    if (o.blind) r.text(code[i], 'add');
  }
  if (o.enter === false) now += PAUSE; else { now += typeof gap === 'number' ? gap : gap(code.length); r.begins(now); }
  return { ...r.end(now), fresh, now };
}

test('on a cable or dongle: a few milliseconds a key is a scan, typing is not', () => {
  const r = new ScanKeys(store, () => false);
  assert.equal(send(r, 1000, LABEL.toLowerCase(), 4).code, LABEL, 'Caps Lock on: capitals arrive small');
  assert.equal(send(r, 5000, 'SOMETHINGELSE', 10).code, 'SOMETHINGELSE', 'that fast, anything is a scan: the server says what it is');
  assert.deepEqual(send(r, 9000, 'polishing pad', 140), { fresh: 1, now: 9000 + 13 * 140 }, 'a person typing in a search box');
  assert.equal(send(r, 20000, LABEL, 90).code, undefined, 'a label typed out at a keyboard on a computer is not a scan');
  assert.equal(send(r, 30000, 'LQI12', 4).code, undefined, 'too short to be a code');
  assert.equal(send(r, 40000, LABEL, 4, { enter: false }).code, LABEL, 'a scanner that sends no Enter: taken when the keys stop');
});

test('on a phone over Bluetooth: slow, uneven keys are still a scan when they spell a label', () => {
  const r = new ScanKeys(store, () => true);
  assert.equal(send(r, 1000, LABEL, 85).code, LABEL, '85 ms a key');
  assert.equal(send(r, 9000, LABEL, (i) => (i === 7 ? 280 : 70)).code, LABEL, 'one long pause in the middle does not split the code');
  assert.equal(send(r, 20000, LABEL, 180, { enter: false }).code, LABEL, 'no Enter');
  /* The pause that used to throw a code away: 110 ms without a key. */
  assert.equal(send(r, 30000, LABEL, (i) => (i % 4 ? 30 : 130)).code, LABEL);
  /* Slower than any scanner, or not a label: not taken, and the person is told why. */
  const slow = send(r, 40000, LABEL, 290);
  assert.deepEqual([slow.code, slow.miss && slow.miss.why], [undefined, 'slow']);
  const other = send(r, 60000, 'HELLOWORLD', 100);
  assert.deepEqual([other.code, other.miss && other.miss.why, other.miss && other.miss.text], [undefined, 'shape', 'HELLOWORLD']);
  assert.deepEqual(send(r, 80000, '9876543210', 150).miss, undefined, 'figures from the number pad are nobody\'s scanner');
  /* Two labels one after the other, the second while the first is still being looked up. */
  const a = send(r, 100000, LABEL, 60), b = send(r, a.now + PAUSE + 20, 'LQS000000000001', 60);
  assert.deepEqual([a.code, b.code, b.fresh], [LABEL, 'LQS000000000001', 1]);
});

test('a phone that passes the scanner through its on-screen keyboard: the text in the box is read', () => {
  const r = new ScanKeys(store, () => true);
  assert.equal(send(r, 1000, LABEL, 70, { blind: true }).code, LABEL);
  assert.equal(send(r, 9000, LABEL, 200, { blind: true }).code, undefined, 'thumbs on the on-screen keyboard');
  /* A word completed or swiped in arrives as one key and many characters. */
  r.begins(20000); r.add('', 20000); r.text(LABEL, 'add'); r.begins(20040);
  assert.deepEqual(r.end(20040), {});
  /* Composed letter by letter, the way some keyboards hand text over. */
  let now = 30000;
  for (let i = 1; i <= LABEL.length; i++) { r.begins(now); r.add('', now); r.text(LABEL.slice(0, i), 'compose'); now += 50; }
  r.text('', 'commit'); r.begins(now);
  assert.equal(r.end(now).code, LABEL);
});

test('slab numbers: the same rules with the Dispatch app\'s labels', () => {
  const phone = new ScanKeys(slabs, () => true), desk = new ScanKeys(slabs, () => false);
  assert.equal(send(phone, 1000, 'a26l10001', 90).code, 'A26L10001');
  assert.equal(send(desk, 1000, 'A26L10001', 5).code, 'A26L10001');
  assert.equal(send(desk, 9000, 'A26L10001', 90).code, undefined, 'typed at a computer: not a scan');
  assert.equal(send(phone, 9000, 'A26L10001', 260).code, undefined);
});

test('Enter right after a scan is the scanner\'s; the two apps listen in the same way', () => {
  const r = new ScanKeys(store, () => false);
  const s = send(r, 1000, LABEL, 4);
  assert.deepEqual([r.justScanned(s.now + 30), r.justScanned(s.now + 900)], [true, false]);
  assert.equal(fs.readFileSync(new URL('../../dispatch/src/scankeys.ts', import.meta.url), 'utf8'), fs.readFileSync(new URL('../../store/src/scankeys.ts', import.meta.url), 'utf8'));
});
