/*
 * Added to the forms page as it is served. After a Q.C. Final entry is saved,
 * a person who has been given Print Stickers is offered that slab's set of
 * three labels. For everyone else this script does nothing at all.
 *
 * It watches the page's own save call and its answer; it changes neither.
 */
(function () {
  'use strict';
  var can = false, lastTok = null, loaded = null;
  function token() { try { return JSON.parse(localStorage.getItem('sw_tok') || 'null') || ''; } catch (e) { return ''; } }

  function check() {
    var t = token();
    if (t === lastTok) return;
    lastTok = t; can = false;
    if (!t) return;
    fetch('/api/slabs/me', { headers: { Authorization: 'Bearer ' + t } })
      .then(function (r) { return r.json(); })
      .then(function (j) { can = !!(j && j.ok && j.keys && j.keys.indexOf('stickers') !== -1); if (can) libs(); })
      .catch(function () { lastTok = null; });
  }

  function script(src) {
    return new Promise(function (ok, bad) {
      var s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = function () { bad(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }
  function libs() {
    if (!loaded) loaded = script('/slabs/assets/vendor/qrcode.js').then(function () { return script('/slabs/assets/labels.js'); });
    return loaded;
  }

  function close() { var o = document.getElementById('slabOffer'); if (o) o.parentNode.removeChild(o); }

  function offer(slab) {
    close();
    var box = document.createElement('div');
    box.id = 'slabOffer';
    box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(84px + env(safe-area-inset-bottom));z-index:2147483000;' +
      'background:#121110;color:#fff;border-radius:16px;padding:14px;width:min(94vw,420px);box-shadow:0 10px 36px rgba(0,0,0,.4);font:16px system-ui,sans-serif';
    var title = document.createElement('div');
    title.style.cssText = 'font-weight:700;margin-bottom:4px';
    title.textContent = 'Labels for ' + slab;
    var msg = document.createElement('div');
    msg.style.cssText = 'color:#C9C5B7;font-size:14px;margin-bottom:12px';
    msg.textContent = 'Print the set of 3 labels for this slab?';
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px';
    function button(text, primary) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = text;
      b.style.cssText = 'flex:1;min-height:48px;border-radius:12px;font:600 16px system-ui,sans-serif;cursor:pointer;border:1px solid ' +
        (primary ? '#F2C14E;background:#F2C14E;color:#221a00' : '#4A463E;background:none;color:#fff');
      return b;
    }
    var yes = button('Print 3 labels', true), no = button('Not now', false);
    no.onclick = close;
    yes.onclick = function () {
      yes.disabled = true; yes.textContent = 'Sending…';
      var win = null;
      libs().then(function () {
        win = SlabLabels.reserveWindow();
        return fetch('/api/slabs/print', { method: 'POST', headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ slab: slab, source: 'qc', copies: 3 }) }).then(function (r) { return r.json(); });
      }).then(function (j) {
        if (!j || !j.ok) throw new Error((j && j.error) || 'Could not prepare the labels.');
        return SlabLabels.print([j.label], win);
      }).then(function () {
        msg.textContent = 'Sent to the print window. Reprint any time from Print Stickers.';
        yes.textContent = 'Print again'; yes.disabled = false; no.textContent = 'Done';
      }).catch(function (e) {
        if (win) { try { win.close(); } catch (x) {} }
        msg.textContent = String((e && e.message) || e);
        yes.textContent = 'Try again'; yes.disabled = false;
      });
    };
    row.appendChild(yes); row.appendChild(no);
    box.appendChild(title); box.appendChild(msg); box.appendChild(row);
    document.body.appendChild(box);
  }

  /* Watch the save call. The page's own handling of the answer is untouched. */
  var inner = window.fetch;
  window.fetch = function (input, init) {
    var p = inner.apply(this, arguments);
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (can && /\/api\/run\/api_submit(\?|$)/.test(url) && init && typeof init.body === 'string') {
        var args = JSON.parse(init.body);
        if (args && args[1] === 'qc' && args[2] && args[2].slab) {
          var slab = String(args[2].slab).replace(/\s+/g, '').toUpperCase();
          p.then(function (res) { return res.clone().json(); }).then(function (j) {
            if (j && j.ok && j.result && j.result.ok) offer(slab);
          }).catch(function () {});
        }
      }
    } catch (e) { /* never in the way of a save */ }
    return p;
  };

  check();
  setInterval(check, 3000);
})();
