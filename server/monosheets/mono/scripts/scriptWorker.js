// ============================================================
//  Mono Scripts — script worker entry (browser)
//  ------------------------------------------------------------
//  Loaded by the page as a module Worker. The Mono server sends this file
//  with its own Content-Security-Policy (src/app.js: connect-src 'none'), so
//  nothing in this thread can reach the network, whatever it gets hold of.
//
//  Before any script runs, everything a worker has beyond plain JavaScript
//  is removed from the global object: fetch, XMLHttpRequest, WebSocket,
//  indexedDB, caches, BroadcastChannel, navigator, importScripts, timers,
//  postMessage itself. Scripts are compiled against an allowlist of names
//  (sandbox.js) and should never see the global object at all; this is for
//  the script that finds a way to it anyway.
// ============================================================
import { createScriptWorker, makeCall, makeBridgeCall } from './workerCore.js';
import { _setStickyLock } from './runtime.js';
import { SAFE_GLOBALS } from './sandbox.js';

const post = self.postMessage.bind(self);
const timer = self.setTimeout.bind(self);
const XHR = self.XMLHttpRequest;                  // kept privately for the no-shared-memory bridge; gone from the global below
const nav = { language: self.navigator && self.navigator.language, userAgent: self.navigator && self.navigator.userAgent };   // Session.getActiveUserLocale()
let call = null;
const core = createScriptWorker({ post, call: () => call, later: (fn) => timer(fn, 0) });

self.addEventListener('message', (e) => {
  const m = e.data;
  if (m && m.t === 'init') { call = m.sab ? makeCall(m.sab, post) : m.bridge && XHR ? makeBridgeCall(m.bridge, post, XHR) : null; return; }
  if (m && m.t === 'job') core.handle(m);
});

// The block on Function constructors and eval never lifts in here.
_setStickyLock(true);

// What Mono's own code in this thread still needs by name.
const KEEP = new Set([...SAFE_GLOBALS, 'Function', 'eval', 'globalThis', 'self', 'console', 'queueMicrotask',
  'crypto', 'atob', 'btoa', 'URL', 'URLSearchParams', 'Proxy', 'Reflect', 'FinalizationRegistry']);
for (let o = self; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
  for (const k of Object.getOwnPropertyNames(o)) if (!KEEP.has(k)) { try { delete o[k]; } catch {} }
}
self.navigator = nav;

post({ t: 'ready' });
