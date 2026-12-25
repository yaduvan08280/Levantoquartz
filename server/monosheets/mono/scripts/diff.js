// ============================================================
//  Mono Scripts — line diff for History (LCS, with a size guard)
// ============================================================
/** [{t:'='|'+'|'-', s:line}] turning `a` into `b`. */
export function lineDiff(a, b) {
  const A = String(a).split('\n'), B = String(b).split('\n');
  // trim the common head and tail first: most edits touch a few lines
  let lo = 0; while (lo < A.length && lo < B.length && A[lo] === B[lo]) lo++;
  let ha = A.length, hb = B.length; while (ha > lo && hb > lo && A[ha - 1] === B[hb - 1]) { ha--; hb--; }
  const a2 = A.slice(lo, ha), b2 = B.slice(lo, hb);
  const head = A.slice(0, lo).map((s) => ({ t: '=', s })), tail = A.slice(ha).map((s) => ({ t: '=', s }));
  if (a2.length * b2.length > 4e6) return [...head, ...a2.map((s) => ({ t: '-', s })), ...b2.map((s) => ({ t: '+', s })), ...tail];
  const n = a2.length, m = b2.length;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const mid = []; let i = 0, j = 0;
  while (i < n && j < m) {
    if (a2[i] === b2[j]) { mid.push({ t: '=', s: a2[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) mid.push({ t: '-', s: a2[i++] });
    else mid.push({ t: '+', s: b2[j++] });
  }
  while (i < n) mid.push({ t: '-', s: a2[i++] });
  while (j < m) mid.push({ t: '+', s: b2[j++] });
  return [...head, ...mid, ...tail];
}

/** Changes grouped into hunks (runs of changed lines), with a little context.
 *  [{ id, start (1-based line in a), removed:[...], added:[...], before:[...], after:[...] }] */
export function hunks(a, b, context = 2) {
  const d = lineDiff(a, b); const out = []; let line = 1, k = 0;
  while (k < d.length) {
    if (d[k].t === '=') { line++; k++; continue; }
    const h = { id: out.length, start: line, removed: [], added: [], before: [], after: [] };
    for (let c = Math.max(0, k - context); c < k; c++) if (d[c].t === '=') h.before.push(d[c].s);
    while (k < d.length && d[k].t !== '=') { if (d[k].t === '-') { h.removed.push(d[k].s); line++; } else h.added.push(d[k].s); k++; }
    for (let c = k; c < Math.min(d.length, k + context); c++) if (d[c].t === '=') h.after.push(d[c].s); else break;
    out.push(h);
  }
  return out;
}
/** `a` with only the accepted hunks (by id) of the change to `b` applied. */
export function applyHunks(a, b, accepted) {
  const ok = new Set(accepted); const d = lineDiff(a, b); const out = []; let id = -1, k = 0;
  while (k < d.length) {
    if (d[k].t === '=') { out.push(d[k].s); k++; continue; }
    id += 1; const take = ok.has(id);
    while (k < d.length && d[k].t !== '=') { if ((d[k].t === '+') === take) out.push(d[k].s); k++; }
  }
  return out.join('\n');
}
