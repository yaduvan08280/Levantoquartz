import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { browserScript } from './helpers.js';

const qrcode = browserScript('slabs/vendor/qrcode.js');
const jsQR = browserScript<any>('slabs/vendor/jsQR.js');
const L = browserScript<any>('slabs/labels.js', { qrcode });
const require = createRequire(import.meta.url);

/** Paint a label's QR the way the printer would (dots), with its white border, and read it back. */
function readBack(slab: string): string {
  const lay = L.layoutOf({ slab, grade: 'A' });
  const { rows, n, m, size } = lay.code;
  const px = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!rows[r][c]) continue;
    for (let y = 0; y < m; y++) for (let x = 0; x < m; x++) {
      const i = (((r + 4) * m + y) * size + (c + 4) * m + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }
  const got = jsQR(px, size, size);
  return got ? got.data : '';
}

test('the QR code holds the slab number and nothing else, and reads back', () => {
  for (const slab of ['A26L16001', 'B26L13069', 'A26G15001', 'B27A01110']) assert.equal(readBack(slab), slab);
});

test('a slab number fits the smallest QR size, 3 printer dots a square, inside 11 mm', () => {
  const lay = L.layoutOf({ slab: 'A26L16001', grade: 'A' });
  assert.equal(lay.code.n, 21);
  assert.equal(lay.code.m, 3);
  assert.equal(lay.code.size, 87, '21 squares + 4 white each side, 3 dots each');
  assert.ok(lay.code.size / 8 <= 11.01, 'not more than 11 mm at 8 dots per mm');
  assert.ok(lay.code.y >= 0 && lay.code.y + lay.code.size <= L.H, 'inside the 15 mm height');
});

test('the label is 75 x 15 mm and holds code, slab number and grade on one line', () => {
  const svg: string = L.labelSvg({ slab: 'A26L16001', grade: 'A#' });
  assert.match(svg, /width="75mm" height="15mm"/);
  assert.match(svg, /viewBox="0 0 600 120"/);
  assert.match(svg, />A26L16001<\/text>/);
  assert.match(svg, />A#<\/text>/);
  assert.equal((svg.match(/<text /g) || []).length, 2);
  const lay = L.layoutOf({ slab: 'A26L16001', grade: 'A#' });
  assert.ok(lay.slab.x > lay.code.x + lay.code.size, 'the number starts after the code');
  assert.ok(lay.slab.x + lay.slab.max < lay.rule.x, 'the number cannot run into the grade');
  assert.ok(lay.grade.x + lay.grade.max / 2 <= L.W, 'the grade stays on the label');
});

test('a label without a grade prints the number alone', () => {
  const svg: string = L.labelSvg({ slab: 'A26L16001', grade: '' });
  assert.equal((svg.match(/<text /g) || []).length, 1);
});

test('odd characters in a slab number cannot break the label', () => {
  const svg: string = L.labelSvg({ slab: 'A<1>&"', grade: '<b>' });
  assert.ok(!/<b>/.test(svg) && /&lt;b&gt;/.test(svg));
});

test('Code 128 bars match an independent encoder', () => {
  const CODE128B = require('jsbarcode/bin/barcodes/CODE128/CODE128B.js').default;
  for (const text of ['A26L16001', 'B26L13069', 'LQ-214 #7', 'a~z {|}']) {
    const theirs = new CODE128B(text, {}).encode().data;
    assert.equal(L.code128Bars(text), theirs, text);
  }
  assert.equal(L.code128Bars('A26L16001').length, 11 * 11 + 13, 'start + 9 characters + check, then the stop bars');
  assert.throws(() => L.code128Bars('é'));
});

test('a set of three is three pages, one label each', () => {
  const html: string = L.printDoc([{ slab: 'A26L16001', grade: 'A', copies: 3 }]);
  assert.equal((html.match(/class="label"/g) || []).length, 3);
  assert.match(html, /@page\{size:75mm 15mm;margin:0\}/);
  assert.equal(L.pages([{ slab: 'X', copies: 2 }, { slab: 'Y', copies: 1 }]).length, 3);
});
