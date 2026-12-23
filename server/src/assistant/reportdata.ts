/**
 * The figures of a custom report. A report never carries numbers of its own:
 * every table, chart and figure names WHAT to read (a DataSpec) and the server
 * reads it here, at the moment the report is made, with the same slab filter
 * and form query the chat answers use, under the same access rules. What comes
 * back says in words what was run (`scope`, with the dates as resolved), and
 * that line is printed under the block, so a wrong reading is visible.
 *
 *   source "slabs"   the plant's slabs (batching joined to Q.C. Final and
 *                    Dispatch), filtered as count_slabs filters them; grouped
 *                    by any of SLAB_DIMS; the value is always the slab count
 *   any form name    that form's rows, filtered as query_form filters them;
 *                    grouped by columns or @day / @week / @month / @shift; the
 *                    value is the row count, or a sum / avg / min / max
 *
 * With `split_by`, one more dimension becomes the columns (grade across the
 * top, designs down the side). With `rows`, the matching rows themselves.
 * With neither, one number.
 */
import { dayLabel } from '../reports/build.js';
import { weekStart, type Slab } from '../reports/data.js';
import { pickSlabs, type Asker, type SlabFilter } from './tools.js';
import { select, type QueryArgs } from './query.js';

export interface DataSpec extends SlabFilter {
  source: string;
  filters?: QueryArgs['filters']; date_column?: string;
  group_by?: string[]; split_by?: string;
  measure?: string; stat?: string;
  rows?: boolean; columns?: string[];
  sort?: string; top?: number;
  total?: boolean; percent?: boolean;
  headers?: string[];
}
export type Cell = string | number | null;
export interface DataTable {
  columns: string[];
  rows: Cell[][];
  total?: Cell[];
  /** How many leading columns are labels; the rest are values. */
  labels: number;
  /** The last value column is the row total of the ones before it (split tables). */
  hasTotalColumn: boolean;
  /** Value columns that hold a share in percent (not to be charted or summed). */
  percentColumns: number[];
  scope: string;
  matched: number;
  note?: string;
  /** Whether the first label is a time (days, weeks, months), so it reads left to right. */
  time: boolean;
}

export const MAX_TABLE_ROWS = 2500;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (k: string) => (/^\d{4}-\d{2}$/.test(k) ? MON[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4) : k);
const dayText = (k: string) => (/^\d{4}-\d{2}-\d{2}$/.test(k) ? dayLabel(k) : k);

/* ------------------------------------------------------------- dims -- */
interface Dim<T> { label: string; key: (x: T) => string; show?: (k: string) => string; time?: boolean; order?: (k: string) => number }
const GRADE_ORDER = ['A', 'B', 'C', 'A#', 'B#', 'C#', 'SAMPLE', 'E'];
const gradeRank = (k: string) => { const i = GRADE_ORDER.indexOf(k.toUpperCase()); return /pending/i.test(k) ? 99 : i < 0 ? 50 : i; };
const PENDING = 'Pending Q.C.', NOT_OUT = 'Not dispatched';

export const SLAB_DIMS: Record<string, Dim<Slab>> = {
  day: { label: 'Production day', key: (s) => s.day, show: dayText, time: true },
  week: { label: 'Week starting', key: (s) => weekStart(s.day), show: dayText, time: true },
  month: { label: 'Production month', key: (s) => s.day.slice(0, 7), show: monthLabel, time: true },
  shift: { label: 'Shift', key: (s) => s.shift, order: (k) => (k === 'Day' ? 0 : 1) },
  design: { label: 'Design', key: (s) => s.designName },
  design_code: { label: 'Design code', key: (s) => s.design },
  size: { label: 'Size', key: (s) => s.size },
  grade: { label: 'Grade', key: (s) => (s.qc ? s.qc.grade || '(no grade)' : PENDING), order: gradeRank },
  qc_status: { label: 'Q.C.', key: (s) => (s.qc ? 'Q.C. done' : PENDING), order: (k) => (k === PENDING ? 1 : 0) },
  qc_day: { label: 'Q.C. day', key: (s) => (s.qc ? s.qc.day : PENDING), show: dayText, time: true },
  qc_month: { label: 'Q.C. month', key: (s) => (s.qc ? s.qc.day.slice(0, 7) : PENDING), show: monthLabel, time: true },
  qc_shift: { label: 'Q.C. shift', key: (s) => (s.qc ? s.qc.shift : PENDING) },
  dispatch_status: { label: 'Dispatch', key: (s) => (s.dispatch ? 'Dispatched' : NOT_OUT), order: (k) => (k === NOT_OUT ? 1 : 0) },
  dispatch_day: { label: 'Dispatch day', key: (s) => (s.dispatch ? s.dispatch.day || '(no date)' : NOT_OUT), show: dayText, time: true },
  dispatch_month: { label: 'Dispatch month', key: (s) => (s.dispatch ? (s.dispatch.day || '').slice(0, 7) || '(no date)' : NOT_OUT), show: monthLabel, time: true },
  container: { label: 'Container', key: (s) => (s.dispatch ? s.dispatch.container || '(no container)' : NOT_OUT) }
};
/* The columns of a slab list, in the order they print. */
const SLAB_COLS: Record<string, { label: string; get: (s: Slab) => string }> = {
  slab: { label: 'Slab', get: (s) => s.slab },
  day: { label: 'Production day', get: (s) => dayLabel(s.day) },
  shift: { label: 'Shift', get: (s) => s.shift },
  design: { label: 'Design', get: (s) => s.designName },
  design_code: { label: 'Design code', get: (s) => s.design },
  size: { label: 'Size', get: (s) => s.size },
  grade: { label: 'Grade', get: (s) => (s.qc ? s.qc.grade : PENDING) },
  qc_day: { label: 'Q.C. day', get: (s) => (s.qc ? dayLabel(s.qc.day) : '') },
  qc_shift: { label: 'Q.C. shift', get: (s) => (s.qc ? s.qc.shift : '') },
  dispatch_day: { label: 'Dispatch day', get: (s) => (s.dispatch && s.dispatch.day ? dayLabel(s.dispatch.day) : '') },
  container: { label: 'Container', get: (s) => (s.dispatch ? s.dispatch.container : '') }
};
const dimName = (g: unknown) => String(g || '').trim().toLowerCase().replace(/^@/, '').replace(/[\s-]+/g, '_');
function slabDim(g: unknown): Dim<Slab> {
  const d = SLAB_DIMS[dimName(g)];
  if (!d) throw new Error('Slabs cannot be grouped by "' + g + '". Use: ' + Object.keys(SLAB_DIMS).join(', ') + '.');
  return d;
}

/* ------------------------------------------------------------ pivot -- */
const round = (v: number) => Math.round(v * 1000) / 1000;
const pct1 = (part: number, whole: number) => (whole ? Math.round(part / whole * 1000) / 10 : null);
const blank = (k: string) => (k === '' ? '(blank)' : k);

function sortKeys<T>(keys: string[], d: Dim<T>): string[] {
  if (d.order) return keys.sort((a, b) => d.order!(a) - d.order!(b) || a.localeCompare(b, undefined, { numeric: true }));
  return keys.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/**
 * Group `items` by `dims` (down the side) and optionally `split` (across the
 * top); each cell is `agg` of the items in it. Totals are `agg` of everything
 * in the row or column, never a sum of rounded cells, so an average's total is
 * the true average.
 */
function pivot<T>(items: T[], dims: Dim<T>[], split: Dim<T> | null, agg: (xs: T[]) => number | null, valueLabel: string,
  o: { sort?: string; top?: number; total?: boolean; percent?: boolean; additive: boolean }): Omit<DataTable, 'scope' | 'matched'> {
  const groups = new Map<string, { keys: string[]; items: T[] }>();
  if (!dims.length) groups.set('[]', { keys: [], items: [] });      // one figure, even when nothing matches (0)
  for (const x of items) {
    const keys = dims.map((d) => blank(d.key(x)));
    const id = JSON.stringify(keys);
    const g = groups.get(id);
    if (g) g.items.push(x); else groups.set(id, { keys, items: [x] });
  }
  const splitKeys = split ? sortKeys([...new Set(items.map((x) => blank(split.key(x))))], split) : [];
  let list = [...groups.values()].map((g) => {
    const cells = split ? splitKeys.map((k) => agg(g.items.filter((x) => blank(split.key(x)) === k))) : [];
    return { keys: g.keys, cells, all: agg(g.items) };
  });

  /* Order: time reads oldest first; a ranked dimension (grade, shift) keeps its
     rank; anything else is biggest first, unless asked otherwise. */
  const first = dims[0];
  const byLabel = (a: typeof list[number], b: typeof list[number]) => {
    for (let i = 0; i < dims.length; i++) {
      const d = dims[i];
      const c = d.order ? d.order(a.keys[i]) - d.order(b.keys[i]) : 0;
      if (c) return c;
      const t = a.keys[i].localeCompare(b.keys[i], undefined, { numeric: true });
      if (t) return t;
    }
    return 0;
  };
  const sort = String(o.sort || (first && (first.time || first.order) ? 'label' : 'value_desc')).toLowerCase();
  if (sort === 'label') list.sort(byLabel);
  else if (sort === 'value_asc') list.sort((a, b) => (a.all ?? 0) - (b.all ?? 0) || byLabel(a, b));
  else list.sort((a, b) => (b.all ?? 0) - (a.all ?? 0) || byLabel(a, b));

  let note = '';
  const top = Number(o.top) > 0 ? Math.floor(Number(o.top)) : 0;
  if (top && list.length > top) {
    /* The cut is said, and the total below still covers everything. */
    note = 'Top ' + top + ' of ' + list.length + ' shown' + (o.additive && o.total !== false ? '; the total covers all ' + list.length : '') + '.';
    list = list.slice(0, top);
  }
  if (list.length > MAX_TABLE_ROWS) {
    note = (note ? note + ' ' : '') + 'The first ' + MAX_TABLE_ROWS + ' of ' + list.length + ' lines are shown.';
    list = list.slice(0, MAX_TABLE_ROWS);
  }

  const grand = agg(items);
  const show = (d: Dim<T>, k: string) => (d.show ? d.show(k) : k);
  const columns = dims.map((d) => d.label);
  const percentColumns: number[] = [];
  const rows: Cell[][] = [];
  if (split) {
    columns.push(...splitKeys.map((k) => show(split, k)), 'Total');
    for (const g of list) rows.push([...g.keys.map((k, i) => show(dims[i], k)), ...g.cells.map((v) => (v == null ? null : round(v))), g.all == null ? null : round(g.all)]);
  } else {
    columns.push(valueLabel);
    if (o.percent && o.additive) { columns.push('Share %'); percentColumns.push(dims.length + 1); }
    for (const g of list) rows.push([...g.keys.map((k, i) => show(dims[i], k)), g.all == null ? null : round(g.all),
      ...(o.percent && o.additive ? [pct1(g.all ?? 0, grand ?? 0)] : [])]);
  }
  let total: Cell[] | undefined;
  if (o.total !== false && dims.length) {
    total = ['Total', ...dims.slice(1).map(() => '')];
    if (split) total.push(...splitKeys.map((k) => { const v = agg(items.filter((x) => blank(split.key(x)) === k)); return v == null ? null : round(v); }), grand == null ? null : round(grand));
    else { total.push(grand == null ? null : round(grand)); if (o.percent && o.additive) total.push(grand ? 100 : null); }
  }
  return { columns, rows, total, labels: dims.length, hasTotalColumn: !!split, percentColumns, note: note || undefined, time: !!(first && first.time) };
}

function rename(t: DataTable, headers?: string[]): DataTable {
  if (Array.isArray(headers)) headers.forEach((h, i) => { if (i < t.columns.length && String(h || '').trim()) t.columns[i] = String(h).trim().slice(0, 60); });
  return t;
}

/* ------------------------------------------------------------ slabs -- */
const SLAB_ONLY = ['qc', 'grade', 'qc_day', 'qc_from_day', 'qc_to_day', 'design', 'size', 'dispatch', 'dispatch_from_day', 'dispatch_to_day', 'reached', 'not_reached'] as const;
function slabTable(d: DataSpec): DataTable {
  /* A filter meant for a form would do nothing here, and the figures would be wrong without a sign of it. */
  if ((d.filters && d.filters.length) || d.date_column) throw new Error('The "slabs" source is filtered with its own keys (' + SLAB_ONLY.join(', ') + ', from_day, to_day, shift), not with "filters" or "date_column".');
  const { slabs, said } = pickSlabs(d);
  if (d.rows) {
    const names = (d.columns && d.columns.length ? d.columns : ['slab', 'day', 'shift', 'design', 'size', 'grade']).map(dimName);
    const cols = names.map((n) => { const c = SLAB_COLS[n]; if (!c) throw new Error('A slab list has no column "' + n + '". Use: ' + Object.keys(SLAB_COLS).join(', ') + '.'); return c; });
    const sorted = [...slabs].sort((a, b) => a.day.localeCompare(b.day) || a.slab.localeCompare(b.slab, undefined, { numeric: true }));
    const shown = sorted.slice(0, MAX_TABLE_ROWS);
    return rename({ columns: cols.map((c) => c.label), rows: shown.map((s) => cols.map((c) => c.get(s))), labels: cols.length, hasTotalColumn: false, percentColumns: [],
      scope: 'Slabs: ' + said, matched: slabs.length, time: false,
      note: slabs.length > shown.length ? 'The first ' + shown.length + ' of ' + slabs.length + ' slabs are listed.' : undefined }, d.headers);
  }
  if (d.measure || (d.stat && String(d.stat).toLowerCase() !== 'count')) throw new Error('The "slabs" source only counts slabs. For a sum or average of a form column, use that form as the source.');
  const dims = (d.group_by || []).map(slabDim);
  const split = d.split_by ? slabDim(d.split_by) : null;
  const p = pivot(slabs, dims, split, (xs) => xs.length, 'Slabs', { sort: d.sort, top: d.top, total: d.total, percent: d.percent, additive: true });
  return rename({ ...p, scope: 'Slabs: ' + said, matched: slabs.length }, d.headers);
}

/* ------------------------------------------------------------- forms -- */
const STATS = ['count', 'sum', 'avg', 'min', 'max'];
function formTable(who: Asker, d: DataSpec): DataTable {
  const stray = SLAB_ONLY.filter((k) => d[k] !== undefined);
  if (stray.length) throw new Error('For a form, filter with "filters": [{ column, op, value }]. ' + stray.map((k) => '"' + k + '"').join(', ') + ' only work' + (stray.length === 1 ? 's' : '') + ' with source "slabs".');
  const sel = select(who, { form: d.source, filters: d.filters, from_day: d.from_day, to_day: d.to_day, shift: d.shift, date_column: d.date_column });
  if (d.rows) {
    const cols = (d.columns && d.columns.length ? d.columns : sel.defaultColumns).map((c) => sel.text(c));
    const shown = sel.rows.slice(0, MAX_TABLE_ROWS);
    return rename({ columns: cols.map((c) => c.label), rows: shown.map((r) => cols.map((c) => c.get(r))), labels: cols.length, hasTotalColumn: false, percentColumns: [],
      scope: sel.said, matched: sel.rows.length, time: false,
      note: sel.rows.length > shown.length ? 'The first ' + shown.length + ' of ' + sel.rows.length + ' rows are listed.' : undefined }, d.headers);
  }
  const m = d.measure ? sel.number(d.measure) : null;
  const stat = String(d.stat || (m ? 'sum' : 'count')).toLowerCase();
  if (!STATS.includes(stat)) throw new Error('Unknown stat "' + d.stat + '". Use count, sum, avg, min or max.');
  if (stat !== 'count' && !m) throw new Error('Name the number column to ' + stat + ' as "measure".');
  const agg = (rs: number[]): number | null => {
    if (stat === 'count' || !m) return rs.length;
    const xs = rs.map(m.get).filter((x): x is number => x != null);
    if (!xs.length) return stat === 'sum' ? 0 : null;
    const sum = xs.reduce((a, b) => a + b, 0);
    return stat === 'sum' ? sum : stat === 'avg' ? sum / xs.length : stat === 'min' ? Math.min(...xs) : Math.max(...xs);
  };
  const toDim = (g: string): Dim<number> => {
    const k = sel.keyer(g);
    const n = dimName(g);
    return { label: k.label, key: k.key, time: k.time, show: n === 'month' ? monthLabel : n === 'day' || n === 'week' ? dayText : undefined };
  };
  const dims = (d.group_by || []).map(toDim);
  const split = d.split_by ? toDim(d.split_by) : null;
  const label = stat === 'count' || !m ? 'Rows' : (stat === 'sum' ? 'Total ' : stat === 'avg' ? 'Average ' : stat === 'min' ? 'Lowest ' : 'Highest ') + m.label;
  const additive = stat === 'count' || stat === 'sum';
  const p = pivot(sel.rows, dims, split, agg, label, { sort: d.sort, top: d.top, total: d.total, percent: d.percent, additive });
  let note = p.note;
  if (m && stat !== 'count') {
    const withNumber = sel.rows.filter((r) => m.get(r) != null).length;
    if (withNumber < sel.rows.length) note = (note ? note + ' ' : '') + (sel.rows.length - withNumber) + ' of ' + sel.rows.length + ' rows have no number in ' + m.label + ' and are left out of the ' + stat + '.';
  }
  return rename({ ...p, note, scope: sel.said + (m && stat !== 'count' ? ', ' + label.toLowerCase() : ''), matched: sel.rows.length }, d.headers);
}

/* ------------------------------------------------------------ public -- */
const isSlabs = (d: DataSpec) => /^slabs?$/i.test(String(d.source || '').trim());
export function readTable(who: Asker, d: DataSpec): DataTable {
  if (!d || typeof d !== 'object' || !String(d.source || '').trim()) throw new Error('Each table, chart and figure needs "data" with a "source": "slabs" or a form name.');
  return isSlabs(d) ? slabTable(d) : formTable(who, d);
}
/** One number: the count, or the sum / average of a form column, over everything the filter matches. */
export function readValue(who: Asker, d: DataSpec): { value: number | null; scope: string; label: string } {
  const t = readTable(who, { ...d, rows: false, group_by: [], split_by: undefined, percent: false });
  const v = t.rows.length ? t.rows[0][0] : null;
  return { value: typeof v === 'number' ? v : null, scope: t.scope, label: t.columns[0] || '' };
}
