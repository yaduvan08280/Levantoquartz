/*
 * Added to the forms page as it is served. When a Q.C. Final entry has been
 * saved, that slab's three barcode labels are printed, and a small panel
 * stays to print them again.
 *
 * It listens for the page's own save call and the answer to it, and changes
 * neither: an entry is saved whether or not anything can be printed.
 */
(function () {
  'use strict';
  function close() { var o = document.getElementById('qcLabels'); if (o) o.parentNode.removeChild(o); }

  function offer(slab) {
    close();
    var L = window.SlabLabels, phone = L.isPhone();
    var box = document.createElement('div');
    box.id = 'qcLabels'; box.setAttribute('role', 'status');
    box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(88px + env(safe-area-inset-bottom));z-index:99999;background:#232220;color:#F4F0E5;' +
      'border-radius:18px;padding:16px;width:min(94vw,400px);box-sizing:border-box;box-shadow:0 14px 44px rgba(0,0,0,.38);font:500 13.5px/1.45 Inter,system-ui,sans-serif';
    var head = document.createElement('b');
    head.style.cssText = 'display:block;font-size:15px;margin-bottom:2px';
    head.textContent = 'Labels for ' + slab;
    var msg = document.createElement('div');
    msg.style.cssText = 'color:#A9A597;margin-bottom:12px';
    msg.textContent = phone ? 'Tap to print the three labels.' : 'Three labels sent to the print window.';
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px';
    function button(text, main) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = text;
      b.style.cssText = 'flex:1;min-height:44px;border-radius:22px;cursor:pointer;font:600 13.5px Inter,system-ui,sans-serif;border:1px solid ' +
        (main ? '#F2C14E;background:#F2C14E;color:#232220' : '#4A463E;background:none;color:#F4F0E5');
      row.appendChild(b);
      return b;
    }
    var again = button(phone ? 'Print 3 labels' : 'Print again', true);
    button('Close', false).onclick = close;
    function print() {
      L.print([slab], L.COPIES).then(function () { if (phone) { msg.textContent = 'Three labels sent to print.'; again.textContent = 'Print again'; } },
        function (e) { msg.textContent = 'Could not print: ' + ((e && e.message) || e); });
    }
    again.onclick = print;
    box.appendChild(head); box.appendChild(msg); box.appendChild(row);
    document.body.appendChild(box);
    if (!phone) print();
  }

  var inner = window.fetch;
  var watched = function (input, init) {
    var p = inner.apply(this, arguments);
    try {
      if (typeof input === 'string' && /\/api\/run\/api_submit(\?|$)/.test(input) && init && typeof init.body === 'string') {
        var a = JSON.parse(init.body);
        if (a && a[1] === 'qc' && a[2] && a[2].slab) {
          var slab = String(a[2].slab).replace(/\s+/g, '').toUpperCase();
          p.then(function (r) { return r.clone().json(); }).then(function (j) { if (j && j.ok && j.result && j.result.ok) offer(slab); }).catch(function () {});
        }
      }
    } catch (e) { /* never in the way of a save */ }
    return p;
  };
  watched.__lev = inner.__lev;                              // the phone shell looks for its own mark
  window.fetch = watched;
})();
