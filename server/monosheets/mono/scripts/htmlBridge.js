// ============================================================
//  Mono Scripts — google.script.run / google.script.host in a sandbox
//  ------------------------------------------------------------
//  Script-built dialogs and sidebars run in an <iframe sandbox> with no
//  allow-same-origin, so the page can't reach the workbook or the session.
//  This script, prepended to the page, gives it the Apps Script client API
//  and talks to the parent over postMessage. Rules from Google's guide
//  ("Parameters and return values"): Date and Function arguments fail;
//  undefined inside arrays becomes null; a <form> must be the only argument
//  and becomes { field: value }; at most 10 calls are in flight (the parent
//  queues the rest).
// ============================================================
/** location: for web apps, { parameter, parameters, hash } of the page's URL. */
export function bridgeSource(token, location) {
  return '<script>(' + client.toString() + ')(' + JSON.stringify(token) + ',' + JSON.stringify(location || null).replace(/</g, '\\u003c') + ');<\/script>';
}
function client(token, location) {
  let seq = 0; const pending = new Map();
  const post = (m) => parent.postMessage(Object.assign({ token }, m), '*');
  window.addEventListener('message', (e) => {
    const m = e.data || {}; if (m.token !== token || m.type !== 'result') return;
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    if (m.ok) { if (p.ok) p.ok(m.result, p.user); }
    else { const err = new Error(m.error || 'Script error'); if (p.fail) p.fail(err, p.user); else console.error(err); }
  });
  const check = (v, depth) => {
    if (depth > 64) throw new Error('Arguments are too deeply nested');
    if (v instanceof Date) throw new Error('Date is not a legal parameter');
    if (typeof v === 'function') throw new Error('Function is not a legal parameter');
    if (v && typeof v === 'object') {
      if (typeof Node !== 'undefined' && v instanceof Node) throw new Error('DOM elements are not legal parameters (except a lone form)');
      if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : check(x, depth + 1)));
      const o = {}; for (const k of Object.keys(v)) o[k] = check(v[k], depth + 1); return o;
    }
    return v;
  };
  const formToObject = (form) => new Promise((resolve) => {
    const out = {}; const files = [];
    for (const el of form.elements) {
      if (!el.name) continue;
      if (el.type === 'file') { const f = el.files && el.files[0]; if (f) files.push(new Promise((r) => { const fr = new FileReader(); fr.onload = () => { out[el.name] = { __monoBlob: { name: f.name, type: f.type, b64: String(fr.result).split(',')[1] || '' } }; r(); }; fr.readAsDataURL(f); })); continue; }
      if ((el.type === 'checkbox' || el.type === 'radio') && !el.checked) continue;
      out[el.name] = String(el.value);
    }
    Promise.all(files).then(() => resolve(out));
  });
  const runner = (ok, fail, user) => new Proxy({}, {
    get(_t, name) {
      if (name === 'withSuccessHandler') return (f) => runner(f, fail, user);
      if (name === 'withFailureHandler') return (f) => runner(ok, f, user);
      if (name === 'withUserObject') return (u) => runner(ok, fail, u);
      return (...args) => {
        const id = ++seq; pending.set(id, { ok, fail, user });
        const isForm = args.length === 1 && args[0] && args[0].tagName === 'FORM';
        Promise.resolve(isForm ? formToObject(args[0]).then((o) => [o]) : args.map((a) => check(a, 0)))
          .then((clean) => post({ type: 'run', id, fn: String(name), args: clean }))
          .catch((err) => { pending.delete(id); if (fail) fail(err, user); else console.error(err); });
      };
    },
  });
  window.google = window.google || {};
  window.google.script = {
    run: runner(null, null, undefined),
    host: { close: () => post({ type: 'close' }), setHeight: (h) => post({ type: 'size', height: h }), setWidth: (w) => post({ type: 'size', width: w }), editor: { focus: () => post({ type: 'focus' }) }, origin: window.location.origin },   // window.: the `location` parameter is null in dialogs
    url: { getLocation: (cb) => cb(location || { hash: '', parameter: {}, parameters: {} }) },
    history: { push() {}, replace() {}, setChangeHandler() {} },
  };
}
