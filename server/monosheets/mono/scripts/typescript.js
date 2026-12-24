// ============================================================
//  Mono Scripts — TypeScript files (.ts)
//  The Mono server strips the types (Node's built-in stripper, which keeps
//  every line and column where it was), and the result is stored next to
//  the source with this hash, so stale output is never run.
// ============================================================
export const isTs = (f) => /\.ts$/i.test(String((f && f.name) || ''));
/** FNV-1a of the source: cheap, stable, enough to notice an edit. */
export function tsHash(src) { let h = 0x811c9dc5; const s = String(src ?? ''); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); }
/** The JavaScript to run for a file: TypeScript's compiled text when it is current. */
export function runnableSource(f) {
  if (!isTs(f)) return String(f.source || '');
  return f.compiled != null && f.compiledHash === tsHash(f.source) ? String(f.compiled) : null;
}
