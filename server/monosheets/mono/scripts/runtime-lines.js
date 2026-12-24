// ============================================================
//  Mono Scripts — source line numbers from V8 stack traces
//  ------------------------------------------------------------
//  User code is compiled with `new Function(...)` and tagged with
//  //# sourceURL=mono-script.js, so its frames read "mono-script.js:LINE".
//  The Function wrapper adds lines above the body; the exact count is
//  measured once with a probe rather than assumed.
// ============================================================
let _bodyOffset = null;
function bodyOffset() {
  if (_bodyOffset != null) return _bodyOffset;
  try { new Function('\nthrow new Error("probe")\n//# sourceURL=mono-probe.js')(); }   // eslint-disable-line no-new-func
  catch (e) { const m = /mono-probe\.js:(\d+)/.exec(String(e.stack)); _bodyOffset = m ? +m[1] - 2 : 2; }
  return _bodyOffset;
}
export const HEADER_LINES = 1;          // the "use strict" line the runtime prepends
/** Line in the joined source where `e` was thrown, or null. */
export function errorLine(e) {
  const m = /mono-script\.js:(\d+)/.exec(String(e && e.stack || ''));
  return m ? +m[1] - bodyOffset() - HEADER_LINES : null;
}
/** Innermost user-code line on the current stack (for the trace). */
export function callerLine() {
  // Called for every API call a script makes (each trace and change carries
  // its line), so it must be cheap. Formatting a whole stack as text was 30%
  // of a 10,000-setValue loop. On V8 the frames are read as objects instead
  // and nothing is formatted; elsewhere the text is searched as before.
  const E = Error, prev = E.prepareStackTrace;
  let sites;
  try { E.prepareStackTrace = structured; sites = new E().stack; } finally { E.prepareStackTrace = prev; }
  if (Array.isArray(sites)) {
    for (const f of sites) if (f.getScriptNameOrSourceURL() === 'mono-script.js') return f.getLineNumber() - bodyOffset() - HEADER_LINES;
    return null;
  }
  const m = /mono-script\.js:(\d+)/.exec(String(sites || ''));
  return m ? +m[1] - bodyOffset() - HEADER_LINES : null;
}
const structured = (_e, frames) => frames;
/** For the debugger: V8's 0-based line in mono-script.js for a line of the
 *  joined source, and back. The same offsets errorLine() uses. */
export const v8LineOf = (joinedLine) => joinedLine + bodyOffset() + HEADER_LINES - 1;
export const joinedLineOf = (v8Line0) => v8Line0 + 1 - bodyOffset() - HEADER_LINES;
