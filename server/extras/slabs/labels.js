/*
 * Slab labels: 75 mm x 15 mm, one line — a code, the slab number, the grade.
 *
 * Drawn as SVG measured in PRINTER DOTS. The label printer is 203 dots to the
 * inch (8 per mm), so the label is 600 x 120 dots, and every bar and every QR
 * square is a whole number of dots wide: nothing is left for the printer to
 * round, which is what blurs a small code.
 *
 * The QR code holds the slab number and nothing else. At one error-correction
 * step below the maximum a nine-character number fits the smallest QR size
 * (21 x 21 squares), so each square can be 3 dots — 0.375 mm — inside an
 * 11 mm code. That is a large square for a code this small, which is what
 * lets a phone camera and a cheap scanner both read it off a slab edge.
 *
 * Works in the browser (window.SlabLabels) and in Node (tests).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SlabLabels = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var W = 600, H = 120;                 // dots: 75 mm x 15 mm at 203 dpi
  var MM_W = 75, MM_H = 15;
  var qrLib = (typeof qrcode !== 'undefined') ? qrcode : null;   // vendor/qrcode.js

  function use(lib) { qrLib = lib; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  /* ------------------------------------------------------------ QR -- */
  /** The code as rows of true/false, without the white border. */
  function qrModules(text) {
    if (!qrLib) throw new Error('The QR library is not loaded.');
    text = String(text);
    var qr = qrLib(0, 'Q');             // 0: the smallest size that holds the text
    qr.addData(text, /^[0-9A-Z $%*+\-.\/:]+$/.test(text) ? 'Alphanumeric' : 'Byte');
    qr.make();
    var n = qr.getModuleCount(), rows = [];
    for (var r = 0; r < n; r++) { var row = []; for (var c = 0; c < n; c++) row.push(!!qr.isDark(r, c)); rows.push(row); }
    return rows;
  }

  /** One path for all the dark squares; `m` dots per square, top-left at x, y. */
  function qrPath(rows, x, y, m) {
    var d = '';
    for (var r = 0; r < rows.length; r++) {
      for (var c = 0; c < rows.length; c++) {
        if (!rows[r][c]) continue;
        var run = 1;
        while (c + run < rows.length && rows[r][c + run]) run++;
        d += 'M' + (x + c * m) + ' ' + (y + r * m) + 'h' + (run * m) + 'v' + m + 'h-' + (run * m) + 'z';
        c += run - 1;
      }
    }
    return d;
  }

  /* ------------------------------------------------------ Code 128 -- */
  var C128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 ' +
    '123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 ' +
    '111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 ' +
    '231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 ' +
    '141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 ' +
    '124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 ' +
    '311141 411131 211412 211214 211232 2331112').split(' ');

  /** The symbol values for `text` in code set B: start, characters, check, stop. */
  function code128Values(text) {
    text = String(text);
    var vals = [104], sum = 104;
    for (var i = 0; i < text.length; i++) {
      var v = text.charCodeAt(i) - 32;
      if (v < 0 || v > 95) throw new Error('Code 128 cannot hold the character "' + text.charAt(i) + '".');
      vals.push(v);
      sum += v * (i + 1);
    }
    vals.push(sum % 103);
    vals.push(106);
    return vals;
  }

  /** Bars and gaps as a string of 1s (black) and 0s, one character per narrow width. */
  function code128Bars(text) {
    var out = '';
    code128Values(text).forEach(function (v) {
      var p = C128[v];
      for (var i = 0; i < p.length; i++) out += new Array(Number(p.charAt(i)) + 1).join(i % 2 ? '0' : '1');
    });
    return out;
  }

  function barsPath(bars, x, y, m, h) {
    var d = '';
    for (var i = 0; i < bars.length; i++) {
      if (bars.charAt(i) !== '1') continue;
      var run = 1;
      while (bars.charAt(i + run) === '1') run++;
      d += 'M' + (x + i * m) + ' ' + y + 'h' + (run * m) + 'v' + h + 'h-' + (run * m) + 'z';
      i += run - 1;
    }
    return d;
  }

  /* ---------------------------------------------------------- label -- */
  var FONT = "'Arial Narrow', 'Roboto Condensed', Arial, Helvetica, sans-serif";

  /* A text that is squeezed to `max` dots when it would run wider (fitText). */
  function textEl(x, y, size, max, anchor, value) {
    return '<text x="' + x + '" y="' + y + '" font-family="' + FONT + '" font-size="' + size + '" font-weight="700"' +
      ' text-anchor="' + anchor + '" data-max="' + max + '">' + esc(value) + '</text>';
  }

  /**
   * One label. kind 'qr' (the label in use) or 'code128' (for comparison).
   * `layout` describes where things were put, for tests.
   */
  function layoutOf(label) {
    var kind = label.kind === 'code128' ? 'code128' : 'qr';
    var slab = String(label.slab || ''), L = { kind: kind, w: W, h: H };
    if (kind === 'qr') {
      var rows = qrModules(slab), n = rows.length;
      var m = Math.max(1, Math.floor(88 / (n + 8)));          // 4 white squares each side, inside 11 mm
      var size = (n + 8) * m;
      L.code = { rows: rows, n: n, m: m, size: size, x: 8, y: Math.floor((H - size) / 2) };
      L.slab = { x: 8 + size + 14, y: 89, font: 80, max: 338 };
      L.rule = { x: 462 };
      L.grade = { x: 530, y: 91, font: 88, max: 122 };
    } else {
      var bars = code128Bars(slab), bm = 2;                      // 2 dots = 0.25 mm narrow bar
      L.code = { bars: bars, m: bm, x: 8 + 10 * bm, y: 12, h: 96, size: (bars.length + 20) * bm };
      var after = 8 + L.code.size + 6;
      var rest = W - after - 8;
      L.slab = { x: after, y: 80, font: 50, max: Math.max(60, rest - 78) };
      L.rule = { x: W - 80 };
      L.grade = { x: W - 42, y: 84, font: 62, max: 66 };
    }
    return L;
  }

  function labelSvg(label) {
    var L = layoutOf(label), body = '';
    if (L.kind === 'qr') {
      body += '<path d="' + qrPath(L.code.rows, L.code.x + 4 * L.code.m, L.code.y + 4 * L.code.m, L.code.m) + '"/>';
    } else {
      body += '<path d="' + barsPath(L.code.bars, L.code.x, L.code.y, L.code.m, L.code.h) + '"/>';
    }
    body += textEl(L.slab.x, L.slab.y, L.slab.font, L.slab.max, 'start', label.slab || '');
    if (label.grade) {
      body += '<rect x="' + L.rule.x + '" y="18" width="3" height="84"/>';
      body += textEl(L.grade.x, L.grade.y, L.grade.font, L.grade.max, 'middle', label.grade);
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" class="slab-label" data-kind="' + L.kind + '" viewBox="0 0 ' + W + ' ' + H + '"' +
      ' width="' + MM_W + 'mm" height="' + MM_H + 'mm" shape-rendering="crispEdges" fill="#000">' + body + '</svg>';
  }

  /** Squeeze any text that runs past its space. Needs a browser (measures the drawn text). */
  function fitText(doc) {
    var list = (doc || document).querySelectorAll('svg.slab-label text[data-max]');
    for (var i = 0; i < list.length; i++) {
      var t = list[i], max = Number(t.getAttribute('data-max'));
      try {
        t.removeAttribute('textLength'); t.removeAttribute('lengthAdjust');
        if (t.getComputedTextLength() > max) { t.setAttribute('textLength', String(max)); t.setAttribute('lengthAdjust', 'spacingAndGlyphs'); }
      } catch (e) { /* not drawn yet */ }
    }
  }

  var PRINT_CSS = '@page{size:' + MM_W + 'mm ' + MM_H + 'mm;margin:0}' +
    'html,body{margin:0;padding:0;background:#fff}' +
    '.label{width:' + MM_W + 'mm;height:' + MM_H + 'mm;overflow:hidden;page-break-after:always;break-after:page;page-break-inside:avoid}' +
    '.label:last-child{page-break-after:auto;break-after:auto}' +
    '.label svg{display:block;width:' + MM_W + 'mm;height:' + MM_H + 'mm}' +
    '@media screen{body{background:#d8d5cc;padding:14px}.label{background:#fff;margin:0 0 10px;box-shadow:0 0 0 1px #8d897d}}';

  /** Every label to print, in order: each entry repeated `copies` times, one label per page. */
  function pages(labels) {
    var out = [];
    (labels || []).forEach(function (l) {
      var n = Math.max(1, Math.min(20, Number(l.copies) || 1));
      for (var i = 0; i < n; i++) out.push(l);
    });
    return out;
  }

  function printDoc(labels, title) {
    return '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(title || 'Slab labels') + '</title>' +
      '<meta name="viewport" content="width=device-width, initial-scale=1"><style>' + PRINT_CSS + '</style></head><body>' +
      pages(labels).map(function (l) { return '<div class="label">' + labelSvg(l) + '</div>'; }).join('') + '</body></html>';
  }

  function isPhone() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  /**
   * A window to print in, opened while the tap is still "fresh". Phones only
   * print a page of its own, and browsers refuse to open one later, after
   * the server has answered. Returns null on a computer (not needed there).
   */
  function reserveWindow() {
    if (!isPhone()) return null;
    var w = null;
    try { w = window.open('', '_blank'); } catch (e) {}
    if (w) { try { w.document.write('<p style="font:16px sans-serif;padding:20px">Preparing the labels…</p>'); } catch (e) {} }
    return w;
  }

  /** Send labels to the print dialog. `win` is what reserveWindow() gave. */
  function print(labels, win) {
    var html = printDoc(labels);
    return new Promise(function (resolve, reject) {
      function go(w, done) {
        var d = w.document;
        d.open(); d.write(html); d.close();
        setTimeout(function () {
          try { fitText(d); w.focus(); w.print(); } catch (e) { reject(e); return; }
          resolve();
          if (done) setTimeout(done, 1500);
        }, 250);
      }
      if (win) { try { go(win, null); } catch (e) { reject(e); } return; }
      if (isPhone()) { reject(new Error('This browser blocked the print page. Allow pop-ups for this site and try again.')); return; }
      var old = document.getElementById('slabPrintFrame');
      if (old) old.parentNode.removeChild(old);
      var f = document.createElement('iframe');
      f.id = 'slabPrintFrame';
      f.setAttribute('aria-hidden', 'true');
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(f);
      try { go(f.contentWindow, null); } catch (e) { reject(e); }
    });
  }

  return {
    W: W, H: H, MM_W: MM_W, MM_H: MM_H,
    use: use, qrModules: qrModules, code128Values: code128Values, code128Bars: code128Bars,
    layoutOf: layoutOf, labelSvg: labelSvg, fitText: fitText, pages: pages, printDoc: printDoc,
    reserveWindow: reserveWindow, print: print, isPhone: isPhone
  };
});
