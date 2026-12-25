// ============================================================
//  Mono Scripts web app host page (served by /macros/s/<id>/exec)
//  The app's HTML runs in a sandboxed iframe with no access to this origin;
//  its google.script.run calls arrive here by postMessage and go to the
//  server, which runs them as the person who deployed the app.
// ============================================================
import { bridgeSource } from './scripts/htmlBridge.js';

const cfg = JSON.parse(document.getElementById('cfg').textContent);
const frame = document.getElementById('app');
frame.srcdoc = bridgeSource(cfg.token, cfg.location) + cfg.html;
let inFlight = 0; const queue = [];
const reply = (m) => frame.contentWindow && frame.contentWindow.postMessage(Object.assign({ token: cfg.token, type: 'result' }, m), '*');
async function run(m) {
  inFlight += 1;
  try {
    const r = await fetch(cfg.runUrl, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Mono-Webapp': '1' }, body: JSON.stringify({ fn: m.fn, args: m.args || [] }) });
    const b = await r.json().catch(() => ({}));
    reply(r.ok && b.ok ? { id: m.id, ok: true, result: b.result } : { id: m.id, ok: false, error: b.error || 'The server refused (' + r.status + ')' });
  } catch (e) { reply({ id: m.id, ok: false, error: 'Could not reach the server: ' + e.message }); }
  inFlight -= 1; if (queue.length) run(queue.shift());
}
window.addEventListener('message', (e) => {
  if (e.source !== frame.contentWindow) return;
  const m = e.data || {};
  if (m.token !== cfg.token || m.type !== 'run') return;
  if (inFlight >= 10) queue.push(m); else run(m);          // Apps Script runs at most 10 at once
});
