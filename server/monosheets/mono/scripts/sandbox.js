// ============================================================
//  Mono Scripts — what a script can reach
//  ------------------------------------------------------------
//  This file is NOT the security boundary. The boundary is where the code
//  runs: in a browser, only in the script worker (scriptWorker.js: its own
//  thread, no DOM, a Content-Security-Policy that blocks the network,
//  terminated at its time limit), never on the page; on the server, in a
//  locked-down child process. A script that gets past everything below is
//  still inside that worker, and the page takes nothing from it unchecked
//  (workerRuntime.js).
//
//  What this file does is the second line, inside the worker and in Node
//  (tests, the server's child), where user code shares a thread with Mono's
//  own runtime: it closes the doors that were standing open, so that
//  reaching that runtime takes real effort instead of one line.
//
//  1. An ALLOWLIST of names, not a denylist.
//     The runtime used to hide ~70 dangerous globals (fetch, document, ...)
//     by shadowing them. A browser has over a thousand, and the list missed
//     most: addEventListener (its events carry `view`, which is the window),
//     `event`, FontFace and RTCPeerConnection (both make network requests),
//     every global the app itself defines. Now user code is compiled inside
//     `with (scope)`, where `scope` answers for EVERY name that exists on the
//     page: the plain-JavaScript ones below and Mono's API resolve, and
//     everything else reads as undefined.
//     A name that exists nowhere still falls through and throws
//     ReferenceError, so a typo fails exactly as it did before.
//     Side effect: a script may now declare `const location`, `const parent`
//     or `const history` at top level. Those used to be a SyntaxError,
//     because the hidden names were parameters of the wrapper function.
//
//  2. Built-in objects are put back after every run.
//     `Array.prototype.map = ...` inside a script used to stay changed for
//     the whole app until the tab was reloaded - one careless script could
//     break the grid, and a careful one could leave a function behind for
//     Mono's own code to call later. snapshotIntrinsics() records every
//     built-in's properties before a run and restore() puts them back.
// ============================================================

/** Plain JavaScript a script may use. No DOM, no network, no timers (Apps
 *  Script has none either), no Proxy/Reflect, and no SharedArrayBuffer or
 *  Atomics: Atomics.wait() would block the page with no way to stop it. */
export const SAFE_GLOBALS = [
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Math', 'JSON', 'Date', 'RegExp',
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError',
  'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Iterator',
  'ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape',
  'Intl', 'TextEncoder', 'TextDecoder', 'NaN', 'Infinity', 'undefined',
];

function blockedEval() { throw new Error('eval is not available in Mono Scripts'); }

/**
 * The object user code is compiled `with`. `extra` adds names (Mono's API,
 * template variables) and wins over the built-ins, as a library identifier
 * that matches a service name shadows it in Apps Script.
 */
export function makeScope(extra = {}) {
  const table = Object.create(null);
  for (const n of SAFE_GLOBALS) if (n in globalThis) table[n] = globalThis[n];
  table.eval = blockedEval;                 // through the scope it is never a direct eval
  for (const k of Object.keys(extra)) table[k] = extra[k];
  return new Proxy(Object.create(null), {
    // "Yes, I have it" for anything the page has, so the lookup stops here
    // and never reaches the real global object.
    has: (_, k) => typeof k === 'string' && (k in table || k in globalThis),
    get: (_, k) => (typeof k === 'string' ? table[k] : undefined),   // Symbol.unscopables -> undefined
    // Assigning to a page global (`name = 'x'`, `onerror = f`) lands here and
    // goes nowhere near the page. Declared variables never reach this.
    set: (_, k, v) => { if (typeof k === 'string') table[k] = v; return true; },
    deleteProperty: () => true,
    defineProperty: () => true,
    getOwnPropertyDescriptor: () => undefined,
    ownKeys: () => [],
  });
}

/* ---------- built-ins ---------- */
function intrinsics() {
  const out = new Set();
  const add = (o) => { if (o && (typeof o === 'object' || typeof o === 'function')) out.add(o); };
  for (const n of SAFE_GLOBALS) {
    const v = globalThis[n];
    add(v); if (typeof v === 'function') add(v.prototype);
  }
  add(Function); add(Function.prototype);
  // The ones with no global name: function kinds, iterators, %TypedArray%.
  const proto = Object.getPrototypeOf;
  try { add(proto(async function () {})); add(proto(function* () {})); add(proto(async function* () {})); } catch {}
  try { add(proto(function* () {}).prototype); add(proto(async function* () {}).prototype); } catch {}
  try { add(proto([][Symbol.iterator]())); add(proto(proto([][Symbol.iterator]()))); } catch {}
  try { add(proto(new Map()[Symbol.iterator]())); add(proto(new Set()[Symbol.iterator]())); add(proto(''[Symbol.iterator]())); add(proto(/x/[Symbol.matchAll](''))); } catch {}
  try { add(proto(Int8Array)); add(proto(Int8Array).prototype); } catch {}
  return [...out];
}
let _list = null;
const own = Object.prototype.hasOwnProperty;      // captured now, before any script can replace it

/** Record every built-in's own properties. Returns restore(), which puts back
 *  anything changed and removes anything added. Cheap: ~70 objects. */
export function snapshotIntrinsics() {
  const list = _list || (_list = intrinsics());
  const saved = list.map((o) => { try { return Object.getOwnPropertyDescriptors(o); } catch { return null; } });
  return function restore() {
    let touched = 0;
    for (let i = 0; i < list.length; i++) {
      const o = list[i], was = saved[i]; if (!was) continue;
      let keys; try { keys = Reflect.ownKeys(o); } catch { continue; }
      for (const k of keys) {
        // hasOwn, not `in`: `was` is an ordinary object, so a key the script added
        // to Object.prototype would otherwise look like one that was always there.
        if (!own.call(was, k)) { try { if (delete o[k]) touched++; } catch {} continue; }
        const now = Object.getOwnPropertyDescriptor(o, k), w = was[k];
        if (now.value !== w.value || now.get !== w.get || now.set !== w.set || now.writable !== w.writable || now.enumerable !== w.enumerable || now.configurable !== w.configurable) {
          try { Object.defineProperty(o, k, w); touched++; } catch {}
        }
      }
      for (const k of Reflect.ownKeys(was)) if (!own.call(o, k)) { try { Object.defineProperty(o, k, was[k]); touched++; } catch {} }
    }
    return touched;
  };
}
