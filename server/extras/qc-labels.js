/*
 * Added to the forms page as it is served. A saved Q.C. Final entry puts that
 * slab's three barcode labels in the label printer's queue; the server does
 * that itself (routes/forms.ts). This only tells the person what became of
 * them: Q.C. is filled on a phone, the printer is somewhere else.
 */
(function () {
  'use strict';
  var timer = 0;
  function close() { clearTimeout(timer); var o = document.getElementById('qcLabels'); if (o) o.parentNode.removeChild(o); }

  function tell(slab, printer, ready, per) {
    close();
    var on = printer === 'on', part = on && ready > 0;    // part of a sheet: it prints with the next slabs
    var box = document.createElement('div');
    box.id = 'qcLabels'; box.setAttribute('role', 'status');
    box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(88px + env(safe-area-inset-bottom));z-index:99999;background:#232220;color:#F4F0E5;' +
      'border-radius:18px;padding:14px 16px;width:min(94vw,400px);box-sizing:border-box;box-shadow:0 14px 44px rgba(0,0,0,.38);font:500 13.5px/1.45 Inter,system-ui,sans-serif;display:flex;gap:12px;align-items:center';
    var text = document.createElement('div'); text.style.cssText = 'flex:1;min-width:0';
    var head = document.createElement('b'); head.style.cssText = 'display:block;font-size:15px';
    head.textContent = on && !part ? 'Labels for ' + slab + ' are printing' : 'Labels for ' + slab + ' are waiting';
    var msg = document.createElement('div'); msg.style.cssText = 'color:' + (on ? '#A9A597' : '#F2C14E');
    msg.textContent = part ? ready + ' of ' + per + ' slabs ready. They print when the sheet is full.' : on ? 'Three labels, at the label printer.' :
      printer === 'off' ? 'The label printer\'s computer is off. They print when it is on again.' :
      'No computer has been set as the label printer yet. They print once one is.';
    var b = document.createElement('button'); b.type = 'button'; b.textContent = 'OK'; b.onclick = close;
    b.style.cssText = 'flex:none;min-height:44px;min-width:56px;border-radius:22px;cursor:pointer;font:600 13.5px Inter,system-ui,sans-serif;border:1px solid #4A463E;background:none;color:#F4F0E5';
    text.appendChild(head); text.appendChild(msg); box.appendChild(text); box.appendChild(b);
    document.body.appendChild(box);
    if (on) timer = setTimeout(close, 6000);
  }

  var inner = window.fetch;
  var watched = function (input) {
    var p = inner.apply(this, arguments);
    if (typeof input === 'string' && /\/api\/run\/api_submit(\?|$)/.test(input)) {
      p.then(function (r) { return r.clone().json(); }).then(function (j) { var l = j && j.ok && j.result && j.result.labels; if (l) tell(l.slab, l.printer, l.ready, l.per); }).catch(function () {});
    }
    return p;
  };
  watched.__lev = inner.__lev;                              // the phone shell looks for its own mark
  window.fetch = watched;
})();
