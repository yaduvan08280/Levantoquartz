// ============================================================
//  Mono formula engine — pivot tables
//  ------------------------------------------------------------
//  =PIVOT_TABLE(source, rows, columns, values, [filters])
//    source   a range whose first row is the header
//    rows     "1,3"        source columns to group rows by (1 = first);
//                          "-1" sorts that group descending;
//                          "3@YEAR_MONTH" groups dates (Google's DateTimeGroupingRuleType)
//    columns  "2"          source columns to group columns by
//    values   "SUM:4, COUNTA:1"  summarize function : source column;
//                          "SUM:4%total" shows it as a share of the grand total
//                          (also %row, %column), like Sheets' "Show as"
//    filters  "2=Marble|Quartz; 3=x"  only rows whose shown text is listed
//  Any row/column group or value may carry options in braces, each value
//  URL-encoded so it can hold commas and semicolons:
//    1{name=Region;totals=off;repeat=off;limit=5;sort=0}
//      name     the header shown instead of the source column's
//      totals   off hides this group's totals (first row group: the Grand
//               Total row; second: the subtotals; first column group: the
//               Grand Total columns)
//      repeat   off shows each label once per block instead of on every row
//      limit    keep only the first N items of the group, after sorting
//      sort     order the items by pivot value number N (0 = first) instead
//               of by label; "sort=0@East" uses that value under one column
//      hist     min:max:size   group numbers into equal buckets
//      manual   {"Coast":["East","West"]}  listed items shown as one
//    SUM:4{name=Revenue}                    a value's own header
//    CALC:0{name=Margin;f==SUM(Price)/SUM(Qty)}   a calculated value: + - * /
//               ( ) over SUM/AVERAGE/... of source columns named by header
//  A pivot is a formula that spills, so it recalculates, saves, undoes and
//  syncs like any other formula; Data -> Pivot table and the script
//  PivotTable API write and read this formula.
// ============================================================
import { registry } from './registry.js';
import { ERR, err, isError } from './errors.js';
import { isArray, makeArray } from './values.js';

export const SUMMARIZE = ['SUM', 'COUNTA', 'COUNT', 'COUNTUNIQUE', 'AVERAGE', 'MAX', 'MIN', 'MEDIAN', 'PRODUCT', 'STDEV', 'STDEVP', 'VAR', 'VARP'];

// Google's DateTimeGroupingRuleType (all but UNSUPPORTED). Labels follow Sheets' style; not checked against it.
export const DATE_RULES = ['SECOND', 'MINUTE', 'HOUR', 'HOUR_MINUTE', 'HOUR_MINUTE_AMPM', 'DAY_OF_WEEK', 'DAY_OF_YEAR', 'DAY_OF_MONTH', 'DAY_MONTH', 'MONTH', 'QUARTER', 'YEAR', 'YEAR_MONTH', 'YEAR_QUARTER', 'YEAR_MONTH_DAY'];
export const SHOW_AS = { total: 'PERCENT_OF_GRAND_TOTAL', row: 'PERCENT_OF_ROW_TOTAL', column: 'PERCENT_OF_COLUMN_TOTAL' };
/* ---------- items and their {options} ---------- */
const enc = (v) => encodeURIComponent(String(v));
const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
/** "base{k=v;k2=v2}" -> { base, opts }. Values are URL-encoded. */
function splitOptions(text) {
  const m = /^([^{]*)(?:\{(.*)\})?\s*$/.exec(String(text)); const opts = {};
  if (m && m[2]) for (const part of m[2].split(';')) { const eq = part.indexOf('='); if (eq > 0) opts[part.slice(0, eq).trim()] = dec(part.slice(eq + 1)); }
  return { base: (m ? m[1] : String(text)).trim(), opts };
}
const joinOptions = (base, opts) => { const ks = Object.keys(opts).filter((k) => opts[k] != null && opts[k] !== ''); return base + (ks.length ? '{' + ks.map((k) => k + '=' + enc(opts[k])).join(';') + '}' : ''); };
/** One row/column group as data: { col (1-based), desc, rule, opts }. */
export function parseGroupItem(text) {
  const { base, opts } = splitOptions(text); const [c, rule] = base.split('@');
  return { col: Math.abs(parseInt(c, 10)), desc: c.trim().startsWith('-'), rule: rule ? rule.trim().toUpperCase() : null, opts };
}
export function formatGroupItem(g) { return joinOptions((g.desc ? '-' : '') + g.col + (g.rule ? '@' + g.rule : ''), g.opts || {}); }
/** One value as data: { fn, col (1-based), show, opts }. */
export function parseValueItem(text) {
  const { base, opts } = splitOptions(text);
  const m = /^([A-Za-z]+)\s*:\s*(\d+)\s*(?:%(total|row|column))?$/i.exec(base);
  if (!m) return null;
  return { fn: m[1].toUpperCase(), col: Number(m[2]), show: m[3] ? m[3].toLowerCase() : null, opts };
}
export function formatValueItem(v) { return joinOptions(v.fn + ':' + v.col + (v.show ? '%' + v.show : ''), v.opts || {}); }

const cols = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
  const it = parseGroupItem(x); const g = { col: it.col - 1, desc: it.desc }; const o = it.opts;
  if (it.rule != null) { if (!DATE_RULES.includes(it.rule)) throw new Error('PIVOT_TABLE date grouping must be one of ' + DATE_RULES.join(', ')); g.rule = it.rule; }
  if (o.name) g.name = o.name;
  if (o.totals === 'off') g.totals = false;
  if (o.repeat === 'off') g.repeat = false;
  if (o.limit != null) { const n = Number(o.limit); if (!(Number.isInteger(n) && n > 0)) throw new Error('PIVOT_TABLE limit must be a whole number above 0'); g.limit = n; }
  if (o.sort != null) { const [vi, ...key] = String(o.sort).split('@'); const n = Number(vi); if (!(Number.isInteger(n) && n >= 0)) throw new Error('PIVOT_TABLE sort names a value by number, from 0'); g.sortBy = n; if (key.length) g.sortKey = key.join('@'); }
  if (o.hist != null) { const [lo, hi, size] = String(o.hist).split(':').map(Number); if (!(size > 0) || !(hi > lo)) throw new Error('PIVOT_TABLE hist is min:max:size, with max above min and a size above 0'); g.hist = { lo, hi, size }; }
  if (o.manual != null) { let m; try { m = JSON.parse(o.manual); } catch { throw new Error('PIVOT_TABLE manual groups are JSON: {"Group":["item","item"]}'); } g.manual = new Map(); for (const [nm, list] of Object.entries(m || {})) for (const x of list || []) g.manual.set(String(x), nm); }
  return g;
});
/** Parse the text arguments. Throws Error with a readable message. */
export function parsePivotSpec(rows, columns, values, filters) {
  const spec = { rows: cols(rows), cols: cols(columns), values: [], filters: [] };
  for (const part of String(values ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const it = parseValueItem(part);
    if (!it) throw new Error('PIVOT_TABLE values look like "SUM:3, COUNTA:1" (add %total, %row or %column to show shares)');
    const extra = { ...(it.show ? { show: it.show } : {}), ...(it.opts.name ? { name: it.opts.name } : {}) };
    if (it.fn === 'CALC') {
      if (!it.opts.f) throw new Error('PIVOT_TABLE calculated values need a formula: CALC:0{f==SUM(Price)/SUM(Qty)}');
      spec.values.push({ fn: 'CALC', col: 0, formula: it.opts.f, calc: true, ...extra }); continue;
    }
    if (!SUMMARIZE.includes(it.fn)) throw new Error('PIVOT_TABLE does not know ' + it.fn + ' (use ' + SUMMARIZE.join(', ') + ')');
    spec.values.push({ fn: it.fn, col: it.col - 1, ...extra });
  }
  for (const part of String(filters ?? '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const eq = part.indexOf('='); if (eq < 1) throw new Error('PIVOT_TABLE filters look like "2=Marble|Quartz"');
    spec.filters.push({ col: Number(part.slice(0, eq)) - 1, visible: part.slice(eq + 1).split('|') });
  }
  for (const g of [...spec.rows, ...spec.cols, ...spec.values.filter((v) => !v.calc), ...spec.filters]) if (!(g.col >= 0)) throw new Error('PIVOT_TABLE columns are numbered from 1');
  return spec;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const shown = (v) => (v == null ? '' : isError(v) ? String(v.type || '#ERROR!') : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v));
/** Sheets' group order: numbers, then text (case-insensitive), then blanks. */
function cmpKey(a, b) {
  const ra = a === '' || a == null ? 2 : isNum(a) ? 0 : 1, rb = b === '' || b == null ? 2 : isNum(b) ? 0 : 1;
  if (ra !== rb) return ra - rb;
  if (ra === 0) return a - b;
  return String(a).localeCompare(String(b), undefined, { sensitivity: 'base' });
}
export function summarize(fn, list) {
  const nums = list.filter(isNum);
  const n = nums.length, sum = nums.reduce((a, b) => a + b, 0);
  const variance = (sample) => { if (n < (sample ? 2 : 1)) return err(ERR.DIV0); const m = sum / n; return nums.reduce((a, x) => a + (x - m) ** 2, 0) / (n - (sample ? 1 : 0)); };
  switch (fn) {
    case 'SUM': return sum;
    case 'COUNTA': return list.filter((v) => v !== '' && v != null).length;
    case 'COUNT': return n;
    case 'COUNTUNIQUE': return new Set(list.filter((v) => v !== '' && v != null).map((v) => (isNum(v) ? 'n' + v : 's' + shown(v)))).size;
    case 'AVERAGE': return n ? sum / n : err(ERR.DIV0);
    case 'MAX': return n ? Math.max(...nums) : 0;
    case 'MIN': return n ? Math.min(...nums) : 0;
    case 'MEDIAN': { if (!n) return err(ERR.NUM); const s = [...nums].sort((a, b) => a - b); return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; }
    case 'PRODUCT': return nums.reduce((a, b) => a * b, 1);
    case 'VAR': return variance(true); case 'VARP': return variance(false);
    case 'STDEV': { const v = variance(true); return isError(v) ? v : Math.sqrt(v); }
    case 'STDEVP': { const v = variance(false); return isError(v) ? v : Math.sqrt(v); }
    default: return err(ERR.VALUE);
  }
}

/* Date grouping: a sortable number per rule, and the label Sheets shows. */
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const p2 = (n) => String(n).padStart(2, '0');
function dateKey(rule, serial) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86400000));
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, q = Math.ceil(m / 3), dd = d.getUTCDate();
  switch (rule) {
    case 'YEAR': return y; case 'QUARTER': return q; case 'MONTH': return m; case 'YEAR_QUARTER': return y * 10 + q; case 'YEAR_MONTH': return y * 100 + m;
    case 'YEAR_MONTH_DAY': return y * 10000 + m * 100 + dd; case 'DAY_OF_MONTH': return dd; case 'DAY_OF_WEEK': return d.getUTCDay() + 1;
    case 'DAY_OF_YEAR': return Math.floor((Date.UTC(y, m - 1, dd) - Date.UTC(y, 0, 1)) / 86400000) + 1;
    case 'HOUR': return d.getUTCHours(); case 'MINUTE': return d.getUTCMinutes(); case 'SECOND': return d.getUTCSeconds();
    case 'HOUR_MINUTE': case 'HOUR_MINUTE_AMPM': return d.getUTCHours() * 60 + d.getUTCMinutes();
    case 'DAY_MONTH': return m * 100 + dd;
    default: return serial;
  }
}
function dateLabel(rule, k) {
  switch (rule) {
    case 'QUARTER': return 'Q' + k; case 'MONTH': return MON[k - 1]; case 'YEAR_QUARTER': return Math.floor(k / 10) + '-Q' + (k % 10);
    case 'YEAR_MONTH': return Math.floor(k / 100) + '-' + MON[(k % 100) - 1];
    case 'YEAR_MONTH_DAY': return Math.floor(k / 10000) + '-' + p2(Math.floor(k / 100) % 100) + '-' + p2(k % 100);
    case 'DAY_OF_WEEK': return DOW[k - 1]; case 'HOUR_MINUTE': return p2(Math.floor(k / 60)) + ':' + p2(k % 60);
    case 'HOUR_MINUTE_AMPM': { const h = Math.floor(k / 60); return ((h % 12) || 12) + ':' + p2(k % 60) + (h < 12 ? ' AM' : ' PM'); }
    case 'DAY_MONTH': return (k % 100) + '-' + MON[Math.floor(k / 100) - 1];
    default: return k;
  }
}

/* ---------- calculated values ---------- */
/** "=SUM(Price)/SUM(Qty)" over a set of source rows. A column is named by its
 *  header (quote it if it has spaces); a bare name means SUM of that column,
 *  as a calculated field summarised by SUM does in Sheets. */
function calcValue(formula, rows, header) {
  const src = String(formula).trim().replace(/^=/, '');
  let i = 0;
  const bad = (what) => new Error('PIVOT_TABLE calculated value "' + src + '": ' + what);
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const field = (nm) => { const k = header.findIndex((h) => shown(h).trim().toLowerCase() === nm.trim().toLowerCase()); if (k < 0) throw bad('no column is headed "' + nm + '"'); return k; };
  const name = () => {
    ws();
    if (src[i] === "'" || src[i] === '"') { const q = src[i++]; const s = i; while (i < src.length && src[i] !== q) i++; if (i >= src.length) throw bad('a quoted name is not closed'); return src.slice(s, i++); }
    const s = i; while (i < src.length && /[A-Za-z0-9_.]/.test(src[i])) i++;
    if (i === s) throw bad('unexpected ' + (i < src.length ? '"' + src[i] + '"' : 'end'));
    return src.slice(s, i);
  };
  const both = (a, b, f) => (isError(a) ? a : isError(b) ? b : f(a, b));
  let expr;
  const primary = () => {
    ws();
    if (src[i] === '(') { i++; const v = expr(); ws(); if (src[i] !== ')') throw bad('a bracket is not closed'); i++; return v; }
    if (/[0-9.]/.test(src[i] || '')) { const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?\d+)?/.exec(src.slice(i)); if (!m) throw bad('a number is malformed'); i += m[0].length; return Number(m[0]); }
    const quoted = src[i] === "'" || src[i] === '"';
    const nm = name(); ws();
    if (!quoted && src[i] === '(') {
      const fn = nm.toUpperCase(); if (!SUMMARIZE.includes(fn)) throw bad('does not know ' + fn + ' (use ' + SUMMARIZE.join(', ') + ')');
      i++; const col = field(name()); ws(); if (src[i] !== ')') throw bad('a bracket is not closed'); i++;
      return summarize(fn, rows.map((r) => r[col]));
    }
    const col = field(nm); return summarize('SUM', rows.map((r) => r[col]));
  };
  const unary = () => { ws(); if (src[i] === '-') { i++; const v = unary(); return isError(v) ? v : -v; } if (src[i] === '+') { i++; return unary(); } return primary(); };
  const term = () => { let v = unary(); for (;;) { ws(); const op = src[i]; if (op !== '*' && op !== '/') return v; i++; const w = unary(); v = both(v, w, (a, b) => (op === '*' ? a * b : b === 0 ? err(ERR.DIV0) : a / b)); } };
  expr = () => { let v = term(); for (;;) { ws(); const op = src[i]; if (op !== '+' && op !== '-') return v; i++; const w = term(); v = both(v, w, (a, b) => (op === '+' ? a + b : a - b)); } };
  const out = expr(); ws();
  if (i < src.length) throw bad('unexpected "' + src[i] + '"');
  return out;
}

/** The pivot as a 2-D array of values (header row first). */
export function pivotTable(table, spec) {
  if (!table.length || (!spec.rows.length && !spec.cols.length && !spec.values.length)) return [['']];   // a new, empty pivot
  const header = table[0];
  const width = header.length;
  for (const g of [...spec.rows, ...spec.cols, ...spec.values.filter((v) => !v.calc), ...spec.filters]) if (g.col >= width) throw new Error('PIVOT_TABLE column ' + (g.col + 1) + ' is outside the source range');
  for (const g of [...spec.rows, ...spec.cols]) if (g.sortBy != null && g.sortBy >= spec.values.length) throw new Error('PIVOT_TABLE sort names value ' + g.sortBy + ', but there ' + (spec.values.length === 1 ? 'is 1 value' : 'are ' + spec.values.length + ' values'));
  const name = (c) => shown(header[c]) || 'Column ' + (c + 1);
  let body = table.slice(1).filter((row) => row.some((v) => v !== '' && v != null));
  for (const f of spec.filters) body = body.filter((row) => f.visible.includes(shown(row[f.col])));
  // Histogram buckets: an index (so they sort), and the label shown for it.
  const bucket = (h, v) => (v < h.lo ? -1 : v >= h.hi ? Math.ceil((h.hi - h.lo) / h.size) : Math.floor((v - h.lo) / h.size));
  const bucketLabel = (h, k) => { const n = Math.ceil((h.hi - h.lo) / h.size); return k < 0 ? '< ' + h.lo : k >= n ? '≥ ' + h.hi : (h.lo + k * h.size) + ' - ' + Math.min(h.hi, h.lo + (k + 1) * h.size); };
  // One cell's group key. A grouped date or bucket becomes its sortable number here, and its label on output;
  // a manually grouped item becomes the group's name.
  const keyOne = (g, v) => {
    if (v == null) return ''; if (isError(v)) return shown(v);
    if (g.manual && g.manual.has(shown(v))) return g.manual.get(shown(v));
    if (g.hist && isNum(v)) return bucket(g.hist, v);
    return g.rule && isNum(v) ? dateKey(g.rule, v) : v;
  };
  const keyOf = (row, groups) => groups.map((g) => keyOne(g, row[g.col]));
  const label = (groups) => (k) => k.map((x, i) => { const g = groups[i]; if (!g || !isNum(x)) return x; return g.hist ? bucketLabel(g.hist, x) : g.rule ? dateLabel(g.rule, x) : x; });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const valName = (v) => v.name || (v.calc ? 'Calculated Field' : v.fn + ' of ' + name(v.col));
  const sum = (v, rows) => (v.calc ? calcValue(v.formula, rows, header) : summarize(v.fn, rows.map((r) => r[v.col])));
  // Unique keys of `groups` over `rows`, in order: by label, or - when a group
  // sorts by a value - by that value summed over the group's rows (optionally
  // only the rows under one item of the other dimension). Then limits.
  const uniq = (rows, groups, other) => {
    const m = new Map(); for (const r of rows) { const k = keyOf(r, groups); m.set(JSON.stringify(k), k); }
    const keys = [...m.values()];
    const agg = new Map();
    const valueAt = (k, i) => {
      const id = i + '|' + JSON.stringify(k.slice(0, i + 1)); if (agg.has(id)) return agg.get(id);
      const g = groups[i];
      let sub = rows.filter((r) => same(keyOf(r, groups.slice(0, i + 1)), k.slice(0, i + 1)));
      if (g.sortKey != null && other && other.length) sub = sub.filter((r) => label(other)(keyOf(r, other)).map(shown).join(' · ') === g.sortKey);
      const x = sum(spec.values[g.sortBy], sub); const n = isNum(x) ? x : -Infinity;
      agg.set(id, n); return n;
    };
    keys.sort((a, b) => {
      for (let i = 0; i < groups.length; i++) {
        const g = groups[i];
        const d = g.sortBy != null ? (valueAt(a, i) - valueAt(b, i)) || cmpKey(a[i], b[i]) : cmpKey(a[i], b[i]);
        if (d) return g.desc ? -d : d;
      }
      return 0;
    });
    if (!groups.some((g) => g.limit)) return keys;
    // keep the first N items of a limited group, within each item of the groups before it
    const seen = groups.map(() => new Map());
    return keys.filter((k) => groups.every((g, i) => {
      if (!g.limit) return true;
      const pre = JSON.stringify(k.slice(0, i)); let set = seen[i].get(pre); if (!set) seen[i].set(pre, set = new Set());
      const id = JSON.stringify(k[i]); if (set.has(id)) return true; if (set.size >= g.limit) return false; set.add(id); return true;
    }));
  };
  // A limit removes rows, not just labels: totals then add up to what is shown.
  for (const [groups, other] of [[spec.rows, spec.cols], [spec.cols, spec.rows]]) {
    if (!groups.some((g) => g.limit)) continue;
    const keep = new Set(uniq(body, groups, other).map((k) => JSON.stringify(k)));
    body = body.filter((r) => keep.has(JSON.stringify(keyOf(r, groups))));
  }
  const share = (x, d) => (isNum(x) && isNum(d) ? (d === 0 ? 0 : x / d) : x);
  const grand = spec.values.map((v) => sum(v, body));
  const colKeys = spec.cols.length ? uniq(body, spec.cols, spec.rows) : null;
  const colRows = colKeys ? colKeys.map((ck) => body.filter((r) => same(keyOf(r, spec.cols), ck))) : null;
  const colLabel = (k) => label(spec.cols)(k).map(shown).join(' · ');
  const colTotals = !(spec.cols.length && spec.cols[0].totals === false);
  /** One value cell: rows of this cell, all rows of its table row, the rows of its column. */
  const cell = (vi, rows, rowAll, colAll) => {
    const v = spec.values[vi]; const x = sum(v, rows);
    if (!v.show) return x;
    return share(x, v.show === 'total' ? grand[vi] : v.show === 'row' ? sum(v, rowAll) : sum(v, colAll));
  };
  // header
  const head = spec.rows.map((g) => g.name || name(g.col));
  if (colKeys) {
    for (const ck of colKeys) for (const v of spec.values) head.push(spec.values.length > 1 ? colLabel(ck) + ' - ' + valName(v) : colLabel(ck));
    if (colTotals) for (const v of spec.values) head.push(spec.values.length > 1 ? 'Total ' + valName(v) : 'Grand Total');
  } else for (const v of spec.values) head.push(valName(v));
  const cells = (rows) => {
    const out = [];
    if (colKeys) {
      colKeys.forEach((ck, ci) => { const sub = rows.filter((r) => same(keyOf(r, spec.cols), ck)); out.push(...spec.values.map((_, vi) => (sub.length ? cell(vi, sub, rows, colRows[ci]) : ''))); });
    }
    if (!colKeys || colTotals) out.push(...spec.values.map((_, vi) => cell(vi, rows, rows, body)));
    return out;
  };
  const out = [head];
  if (!spec.rows.length) { if (spec.values.length) out.push(cells(body)); return out; }
  const rowKeys = uniq(body, spec.rows, spec.cols);
  const pad = label(spec.rows);
  const data = [];                       // indexes in `out` of ordinary (non-total) rows, for repeat=off
  const grandRow = spec.rows[0].totals !== false;
  if (spec.rows.length > 1) {
    // subtotal after each outer group, like Sheets
    const subtotals = spec.rows[1].totals !== false;
    const outer = []; for (const k of rowKeys) if (!outer.length || !same(outer[outer.length - 1], [k[0]])) outer.push([k[0]]);
    for (const ok of outer) {
      const inBlock = body.filter((r) => same(keyOf(r, spec.rows.slice(0, 1)), ok));
      for (const rk of rowKeys.filter((k) => same(k[0], ok[0]))) {
        const rows = inBlock.filter((r) => same(keyOf(r, spec.rows), rk));
        data.push(out.length);
        if (spec.values.length) out.push([...pad(rk), ...cells(rows)]); else out.push(pad(rk));
      }
      if (spec.values.length && subtotals) out.push([shown(label(spec.rows.slice(0, 1))(ok)[0]) + ' Total', ...spec.rows.slice(1).map(() => ''), ...cells(inBlock)]);
    }
  } else {
    for (const rk of rowKeys) {
      const rows = body.filter((r) => same(keyOf(r, spec.rows), rk));
      data.push(out.length);
      out.push(spec.values.length ? [...pad(rk), ...cells(rows)] : pad(rk));
    }
  }
  // repeat=off: a label is shown once, at the top of its block, when everything to its left is unchanged too
  if (spec.rows.some((g) => g.repeat === false)) {
    const shownLabels = data.map((ri) => out[ri].slice(0, spec.rows.length));
    data.forEach((ri, n) => {
      if (!n || data[n - 1] !== ri - 1) return;          // first row, or a total row sits between: start the block again
      spec.rows.forEach((g, i) => { if (g.repeat === false && same(shownLabels[n].slice(0, i + 1), shownLabels[n - 1].slice(0, i + 1))) out[ri][i] = ''; });
    });
  }
  if (spec.values.length && grandRow) out.push(['Grand Total', ...spec.rows.slice(1).map(() => ''), ...cells(body)]);
  return out;
}

registry.register({
  name: 'PIVOT_TABLE', min: 2, max: 5, arrayAware: true,
  help: {
    syntax: 'PIVOT_TABLE(source, rows, [columns], [values], [filters])',
    desc: 'Builds a pivot table from source (header row first) and spills it. rows and columns name source columns by number ("1,3"; "-1" sorts descending), values pair a summary with a column ("SUM:4, COUNTA:1"), filters keep listed values ("2=North|South"). Data -> Pivot table writes this formula.',
  },
  fn: (a) => {
    const src = a[0];
    if (isError(src)) return src;
    const table = isArray(src) ? src.data : [[src]];
    let spec;
    try { spec = parsePivotSpec(a[1], a[2], a[3], a[4]); } catch (e) { return err(ERR.VALUE, e.message); }
    try { return makeArray(pivotTable(table, spec)); } catch (e) { return err(ERR.REF, e.message); }
  },
});

/* ---------- the formula as data (for the editor and the script API) ---------- */
// Split the call's arguments at top-level commas ("..." and '...' quoted).
function splitArgs(text) {
  const out = []; let cur = '', q = null, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { cur += ch; if (ch === q) { if (text[i + 1] === q) { cur += text[++i]; } else q = null; } continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '(') depth++; if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}
const unq = (s) => (s && s[0] === '"' ? s.slice(1, -1).replace(/""/g, '"') : s || '');
const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
/** { source: 'A1:D5', rows, cols, values, filters } from "=PIVOT_TABLE(...)", or null. */
export function readPivotFormula(raw) {
  const m = /^=\s*PIVOT_TABLE\s*\(([\s\S]*)\)\s*$/i.exec(String(raw || ''));
  if (!m) return null;
  const a = splitArgs(m[1]);
  return { source: a[0] || '', rows: unq(a[1]), cols: unq(a[2]), values: unq(a[3]), filters: unq(a[4]) };
}
export function writePivotFormula(p) {
  const args = [p.source, q(p.rows || ''), q(p.cols || ''), q(p.values || '')];
  if (p.filters) args.push(q(p.filters));
  return '=PIVOT_TABLE(' + args.join(', ') + ')';
}
