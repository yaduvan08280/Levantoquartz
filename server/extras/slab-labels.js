/*
 * Slab labels: 75 mm x 15 mm, a barcode with the slab number written under it.
 *
 * Drawn in PRINTER DOTS. A label printer is 203 dots to the inch (8 per mm),
 * so a label is 600 x 120 dots and every bar is a whole number of dots wide:
 * nothing is left for the printer to round, which is what makes small
 * barcodes unreadable. The code is Code 128, which every scanner reads, and
 * holds the slab number and nothing else.
 *
 * window.SlabLabels.print(['A26L16001'], 3) prints three labels, one per page.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SlabLabels = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var W = 600, H = 120, MM_W = 75, MM_H = 15, COPIES = 3, PER_SHEET = 3;

  var C128 = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 ' +
    '123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 ' +
    '111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 ' +
    '231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 ' +
    '141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 ' +
    '124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 ' +
    '311141 411131 211412 211214 211232 2331112').split(' ');

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function clean(slab) { return String(slab == null ? '' : slab).replace(/\s+/g, '').toUpperCase(); }

  /** Bars (1) and gaps (0), one character per narrow width, in code set B. */
  function bars(text) {
    var vals = [104], sum = 104, out = '';
    for (var i = 0; i < text.length; i++) {
      var v = text.charCodeAt(i) - 32;
      if (v < 0 || v > 94) throw new Error('A barcode cannot hold the character "' + text.charAt(i) + '".');
      vals.push(v); sum += v * (i + 1);
    }
    vals.push(sum % 103, 106);
    vals.forEach(function (n) {
      for (var j = 0; j < C128[n].length; j++) out += new Array(Number(C128[n].charAt(j)) + 1).join(j % 2 ? '0' : '1');
    });
    return out;
  }

  /** One label as an SVG picture. */
  function svg(slab) {
    slab = clean(slab);
    if (!slab) throw new Error('No slab number to print.');
    var code = bars(slab);
    /* As wide as fits with the ten clear widths a scanner needs on each side; 0.375 mm bars for a normal number. */
    var dot = Math.min(3, Math.floor(W / (code.length + 20)));
    if (dot < 1) throw new Error(slab + ' is too long for this label.');
    var x = Math.floor((W - code.length * dot) / 2), d = '';
    for (var i = 0; i < code.length; i++) {
      if (code.charAt(i) !== '1') continue;
      var run = 1;
      while (code.charAt(i + run) === '1') run++;
      d += 'M' + (x + i * dot) + ' 6h' + (run * dot) + 'v70h-' + (run * dot) + 'z';
      i += run - 1;
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" class="slab-label" viewBox="0 0 ' + W + ' ' + H + '" width="' + MM_W + 'mm" height="' + MM_H + 'mm" fill="#000">' +
      '<path shape-rendering="crispEdges" d="' + d + '"/>' +
      '<text x="' + (W / 2) + '" y="113" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="40" font-weight="700" letter-spacing="' + (slab.length > 16 ? 0 : 4) + '">' + esc(slab) + '</text></svg>';
  }

  /**
   * What paper this computer prints on: 'roll', the label printer's own slips,
   * or 'sheet', a normal printer with A4 paper. On a test copy of the app
   * (localhost) it is A4 until someone chooses otherwise.
   */
  function paper(set) {
    try {
      if (set) localStorage.setItem('lev_paper', set);
      var v = localStorage.getItem('lev_paper');
      if (v === 'roll' || v === 'sheet') return v;
    } catch (e) { /* not kept on this computer */ }
    return /^(localhost|127\.|\[?::1)/.test(location.hostname) ? 'sheet' : 'roll';
  }

  /**
   * The page sent to the printer. On slips every label is a page of its own.
   * On A4 the labels keep their size, one under another with a line around
   * each to cut along, and three slabs share a sheet. `copies` is for every
   * slab, or a list with a number for each.
   */
  function page(slabs, copies, on) {
    var sheet = on === 'sheet', body = '';
    slabs.forEach(function (s, i) {
      var n = Math.max(1, Math.min(20, Number(Array.isArray(copies) ? copies[i] : copies) || COPIES));
      if (sheet && i && i % PER_SHEET === 0) body += '<div class="cut"></div>';
      body += '<div class="g">' + new Array(n + 1).join('<div class="l">' + svg(s) + '</div>') + '</div>';
    });
    var size = 'width:' + MM_W + 'mm;height:' + MM_H + 'mm;';
    var css = sheet
      ? '@page{size:A4;margin:10mm}.g{margin:1mm 1mm 8mm}.cut{break-after:page}.l{' + size + 'outline:.2mm dashed #999;margin-bottom:3mm;break-inside:avoid}'
      : '@page{size:' + MM_W + 'mm ' + MM_H + 'mm;margin:0}.l{' + size + 'overflow:hidden;break-after:page;break-inside:avoid}.g:last-child .l:last-child{break-after:auto}';
    return '<!doctype html><html><head><meta charset="utf-8"><title>Labels ' + esc(slabs.map(clean).slice(0, 3).join(' ')) + '</title>' +
      '<style>html,body{margin:0;padding:0;background:#fff}.l svg{display:block}' + css + '</style></head><body>' + body + '</body></html>';
  }

  /** A phone cannot reach the label printer: its labels go through the queue. */
  function isPhone() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  /** Opens the print window. Resolves once the labels have been handed over; what the person does there cannot be known. */
  function print(slabs, copies) {
    return new Promise(function (ok, bad) {
      var html = page(slabs, copies, paper());                     // throws here, before anything opens, if a number cannot be printed
      var old = document.getElementById('slabPrint');
      if (old) old.parentNode.removeChild(old);
      var f = document.createElement('iframe');
      f.id = 'slabPrint'; f.setAttribute('aria-hidden', 'true'); f.tabIndex = -1;
      f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
      document.body.appendChild(f);
      var w = f.contentWindow;
      w.document.open(); w.document.write(html); w.document.close();
      setTimeout(function () { try { w.focus(); w.print(); ok(); } catch (e) { bad(e); } }, 150);
    });
  }

  return { bars: bars, svg: svg, page: page, print: print, paper: paper, isPhone: isPhone, COPIES: COPIES, PER_SHEET: PER_SHEET };
});
