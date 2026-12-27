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
 *   source "bags"    the bag ledger (reports/bags.ts): each bag received with
 *                    what batching has drawn from it, as the dashboard has it
 *   source "sql"     one SELECT over any tables the asker may read (sql.ts),
 *                    for what nothing above relates
 *   any form name    that form's rows, filtered as query_form filters them;
 *                    grouped by columns or @day / @week / @month / @shift; the
 *                    value is the row count, or a sum / avg / min / max
 *
 * With `split_by`, one more dimension becomes the columns (grade across the
 * top, designs down the side). With `rows`, the matching rows themselves.
 * With neither, one number.
 */
import { dayLabel } from '../reports/build.js';
import { weekStart, resolveDay, type Slab } from '../reports/data.js';
import { bagLedger, BAG_STATE_LABEL, type Bag, type BagState } from '../reports/bags.js';
import { pickSlabs, type Asker, type SlabFilter } from './tools.js';
import { select, test, type QueryArgs } from './query.js';
import { runSql } from './sql.js';

export interface DataSpec extends SlabFilter {
  source: string;
  filters?: QueryArgs['filters']; date_column?: string;
  /** Source "sql" only: one SELECT over the tables data_schema lists, and what it works out, in plain words. */
  sql?: string; what?: string;
  /** Source "bags" only. */
  material?: string; supplier?: string; state?: string | string[]; bag?: string; basis?: string;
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
  /** The figures add up (counts, sums), so a subtotal of several lines means something. */
  additive?: boolean;
}

export const MAX_TABLE_ROWS = 2500;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (k: string) => (/^\d{4}-\d{2}$/.test(k) ? MON[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4) : k);
const dayText = (k: string) => (/^\d{4}-\d{2}-\d{2}$/.test(k) ? dayLabel(k) : k);

/* ------------------------------------------------------------- dims -- */
interface Dim<T> { label: string; key: (x: T) => string; show?: (k: string) => string; time?: boolean; order?: (k: string) => number }
const GRADE_ORDER = ['A', 'B', 'C', 'A#', 'B#', 'C#', 'SAMPLE', 'E', 'REPOLISH REQUIRED'];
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
const round2 = (v: number) => Math.round(v * 100) / 100;
const fmtKg = (v: number) => round2(v).toLocaleString('en-IN');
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
  return { columns, rows, total, labels: dims.length, hasTotalColumn: !!split, percentColumns, note: note || undefined, time: !!(first && first.time), additive: o.additive };
}

function rename(t: DataTable, headers?: string[]): DataTable {
  if (Array.isArray(headers)) headers.forEach((h, i) => { if (i < t.columns.length && String(h || '').trim()) t.columns[i] = String(h).trim().slice(0, 60); });
  return t;
}

/* ------------------------------------------------------------ slabs -- */
const BAG_ONLY = ['material', 'supplier', 'state', 'bag', 'basis'] as const;
const SLAB_ONLY = ['qc', 'grade', 'qc_day', 'qc_from_day', 'qc_to_day', 'design', 'size', 'dispatch', 'dispatch_from_day', 'dispatch_to_day', 'reached', 'not_reached'] as const;
function slabTable(d: DataSpec): DataTable {
  /* A filter meant for a form would do nothing here, and the figures would be wrong without a sign of it. */
  const notHere = BAG_ONLY.filter((k) => d[k] !== undefined);
  if (notHere.length) throw new Error(notHere.map((k) => '"' + k + '"').join(', ') + ' only work' + (notHere.length === 1 ? 's' : '') + ' with source "bags".');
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

/* -------------------------------------------------------------- bags -- */
interface BagCol { label: string; get: (b: Bag) => string | number; text?: (b: Bag) => string; percent?: boolean }
export const BAG_COLS: Record<string, BagCol> = {
  bag: { label: 'Bag number', get: (b) => b.no },
  material: { label: 'Material', get: (b) => b.material },
  supplier: { label: 'Supplier code', get: (b) => b.supplier },
  day: { label: 'Received', get: (b) => (b.day ? dayLabel(b.day) : ''), text: (b) => b.day },
  shift: { label: 'Shift', get: (b) => b.shift },
  weight: { label: 'Weight kg', get: (b) => round2(b.kg) },
  used: { label: 'Consumed kg', get: (b) => round2(b.used) },
  left: { label: 'Difference kg', get: (b) => round2(b.left) },
  used_pct: { label: 'Consumed %', get: (b) => Math.round(b.usedPct * 10) / 10, percent: true },
  state: { label: 'State', get: (b) => BAG_STATE_LABEL[b.state], text: (b) => b.state },
  entries: { label: 'Consumption entries', get: (b) => b.draws },
  first_used: { label: 'First used', get: (b) => (b.firstDraw ? dayLabel(b.firstDraw) : ''), text: (b) => b.firstDraw },
  last_used: { label: 'Last used', get: (b) => (b.lastDraw ? dayLabel(b.lastDraw) : ''), text: (b) => b.lastDraw }
};
const BAG_ALIAS: Record<string, string> = { bag_number: 'bag', number: 'bag', bag_no: 'bag', supplier_code: 'supplier', received: 'day', date: 'day', total_weight: 'weight', kg: 'weight',
  consumed: 'used', consumption: 'used', used_kg: 'used', consumed_kg: 'used', difference: 'left', remaining: 'left', balance: 'left', left_kg: 'left',
  consumed_pct: 'used_pct', used_percent: 'used_pct', percent: 'used_pct', consumed_percent: 'used_pct', pct: 'used_pct', status: 'state', draws: 'entries' };
function bagCol(n: unknown): { key: string; col: BagCol } {
  const k0 = dimName(n).replace(/_kg$/, '').replace(/%/g, 'pct'), key = BAG_COLS[k0] ? k0 : BAG_ALIAS[dimName(n)] || BAG_ALIAS[k0] || k0;
  const col = BAG_COLS[key];
  if (!col) throw new Error('Bags have no column "' + n + '". Columns: ' + Object.keys(BAG_COLS).join(', ') + '.');
  return { key, col };
}
function bagState(v: unknown): BagState {
  const s = String(v || '').toLowerCase();
  if (/unused|not\s*used|untouched|none/.test(s)) return 'unused';
  if (/part/.test(s)) return 'partial';
  if (/over|extra|excess/.test(s)) return 'over';
  if (/full|complete|finish|empty|khali/.test(s)) return 'full';
  throw new Error('A bag\'s "state" is unused, partial, full (fully consumed) or over (extra consumed), not "' + v + '".');
}
const BAG_DIMS: Record<string, Dim<Bag>> = {
  material: { label: 'Material', key: (b) => b.material },
  supplier: { label: 'Supplier code', key: (b) => b.supplier },
  state: { label: 'State', key: (b) => BAG_STATE_LABEL[b.state], order: (k) => Object.values(BAG_STATE_LABEL).indexOf(k) },
  day: { label: 'Received', key: (b) => b.day, show: dayText, time: true },
  week: { label: 'Week starting', key: (b) => (b.day ? weekStart(b.day) : ''), show: dayText, time: true },
  month: { label: 'Month received', key: (b) => b.day.slice(0, 7), show: monthLabel, time: true },
  shift: { label: 'Shift', key: (b) => b.shift }
};
const BAG_MEASURE = ['weight', 'used', 'left', 'used_pct'];
/** "used_pct", "used_pct desc", "-weight": which way to order a list of rows. */
function sortSpec(v: unknown): { name: string; desc: boolean } | null {
  const s = String(v || '').trim();
  if (!s || /^(label|value_desc|value_asc|value)$/i.test(s)) return null;
  const m = /^(-)?\s*(.*?)\s*(?:[\s,:]+(asc|desc|ascending|descending))?$/i.exec(s)!;
  return { name: m[2], desc: !!m[1] || /^desc/i.test(m[3] || '') };
}
function bagTable(d: DataSpec): DataTable {
  const stray = [...SLAB_ONLY, 'shift' as const, 'date_column' as const].filter((k) => d[k] !== undefined);
  if (stray.length) throw new Error('The "bags" source does not take ' + stray.map((k) => '"' + k + '"').join(', ') + '. Use material, supplier, state, bag, from_day / to_day, basis, and "filters": [{ column, op, value }] on ' + Object.keys(BAG_COLS).join(', ') + '.');
  const led = bagLedger();
  const from = d.from_day ? resolveDay(d.from_day) : '', to = d.to_day ? resolveDay(d.to_day) : '';
  if (from && to && from > to) throw new Error('from_day (' + from + ') is after to_day (' + to + ').');
  const byUse = /^consum|^use|^draw/i.test(String(d.basis || ''));
  const material = d.material ? (/fill/i.test(d.material) ? 'Filler' : /grit/i.test(d.material) ? 'Grit' : String(d.material)) : '';
  const supplier = String(d.supplier || '').trim().toUpperCase(), bagNo = String(d.bag || '').replace(/[^0-9]/g, '');
  const states = d.state ? (Array.isArray(d.state) ? d.state : [d.state]).map(bagState) : [];
  const filters = (d.filters || []).map((f) => {
    const { key, col } = bagCol(f.column);
    return { key, col, op: String(f.op || 'eq').toLowerCase(), value: key === 'state' && f.value != null ? (Array.isArray(f.value) ? f.value.map(bagState) : bagState(f.value)) : f.value };
  });
  const inRange = (day: string) => !!day && (!from || day >= from) && (!to || day <= to);
  const bags = led.bags.filter((b) => {
    if (material && b.material.toLowerCase() !== material.toLowerCase()) return false;
    if (supplier && b.supplier !== supplier) return false;
    if (bagNo && b.no !== bagNo) return false;
    if (states.length && !states.includes(b.state)) return false;
    if ((from || to) && !(byUse ? b.drawDays.some(inRange) : inRange(b.day))) return false;
    return filters.every((f) => test(f.op, String(f.col.text ? f.col.text(b) : f.col.get(b)), f.value));
  });
  const span = from && to ? (from === to ? dayLabel(from) : dayLabel(from) + ' to ' + dayLabel(to)) : from ? 'from ' + dayLabel(from) : to ? 'up to ' + dayLabel(to) : '';
  const scope = 'Bags (Bag Form, with what batching drew from each): ' + ([
    material, supplier ? 'supplier ' + supplier : '', bagNo ? 'bag ' + bagNo : '', states.length ? states.map((x) => BAG_STATE_LABEL[x].toLowerCase()).join(' or ') : '',
    span ? (byUse ? 'used ' : 'received ') + span : '',
    ...filters.map((f) => f.col.label + ' ' + f.op + (f.value !== undefined ? ' ' + JSON.stringify(f.value) : ''))
  ].filter(Boolean).join(', ') || 'all bags');
  /* Draws that name a bag the Bag Form does not have are no bag's consumption; said, so the totals are not misread. */
  const orphans = led.orphans.filter((o) => !material || o.material.toLowerCase() === material.toLowerCase());
  const orphanNote = orphans.length ? orphans.length + (orphans.length === 1 ? ' batching entry (' : ' batching entries (') + fmtKg(orphans.reduce((n, o) => n + o.kg, 0)) +
    ' kg) ' + (orphans.length === 1 ? 'names' : 'name') + ' a bag that is not in the Bag Form and ' + (orphans.length === 1 ? 'is' : 'are') + ' not counted here.' : '';

  if (d.rows) {
    const cols = (d.columns && d.columns.length ? d.columns : ['bag', 'material', 'supplier', 'day', 'weight', 'used', 'left', 'used_pct', 'state']).map(bagCol);
    const so = sortSpec(d.sort);
    let list = [...bags];
    if (so) {
      const c = bagCol(so.name).col;
      const v = (b: Bag) => (c.text ? c.text(b) : c.get(b));
      list.sort((a, b) => { const x = v(a), y = v(b); const k = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true }); return so.desc ? -k : k; });
    } else list.sort((a, b) => (b.ts ? b.ts.getTime() : 0) - (a.ts ? a.ts.getTime() : 0));       // newest first, as the dashboard lists them
    let note = '';
    const top = Number(d.top) > 0 ? Math.floor(Number(d.top)) : 0;
    if (top && list.length > top) { note = 'The first ' + top + ' of ' + list.length + ' bags are listed; the total covers those listed.'; list = list.slice(0, top); }
    if (list.length > MAX_TABLE_ROWS) { note = 'The first ' + MAX_TABLE_ROWS + ' of ' + list.length + ' bags are listed; the total covers those listed.'; list = list.slice(0, MAX_TABLE_ROWS); }
    const kg = list.reduce((n, b) => n + b.kg, 0), used = list.reduce((n, b) => n + b.used, 0);
    const totalOf: Record<string, Cell> = { weight: round2(kg), used: round2(used), left: round2(kg - used), used_pct: kg ? Math.round(used / kg * 1000) / 10 : null, entries: list.reduce((n, b) => n + b.draws, 0) };
    const total: Cell[] | undefined = d.total !== false && list.length && cols.some((c) => totalOf[c.key] !== undefined)
      ? cols.map((c, i) => (totalOf[c.key] !== undefined ? totalOf[c.key] : i === 0 ? 'Total (' + list.length + ' bags)' : '')) : undefined;
    return rename({ columns: cols.map((c) => c.col.label), rows: list.map((b) => cols.map((c) => c.col.get(b))), total, labels: cols.length, hasTotalColumn: false,
      percentColumns: cols.map((c, i) => (c.col.percent ? i : -1)).filter((i) => i >= 0), scope, matched: bags.length, time: false,
      note: [note, orphanNote].filter(Boolean).join(' ') || undefined }, d.headers);
  }
  const mKey = d.measure ? bagCol(d.measure).key : '';
  if (mKey && !BAG_MEASURE.includes(mKey)) throw new Error('For bags, "measure" is one of ' + BAG_MEASURE.join(', ') + '.');
  const stat = String(d.stat || (mKey ? 'sum' : 'count')).toLowerCase();
  if (!STATS.includes(stat)) throw new Error('Unknown stat "' + d.stat + '". Use count, sum, avg, min or max.');
  if (stat !== 'count' && !mKey) throw new Error('Name what to ' + stat + ' as "measure": ' + BAG_MEASURE.join(', ') + '.');
  const raw: Record<string, (b: Bag) => number> = { weight: (b) => b.kg, used: (b) => b.used, left: (b) => b.left, used_pct: (b) => b.usedPct };
  const agg = (xs: Bag[]): number | null => {
    if (stat === 'count') return xs.length;
    /* A percentage over several bags is their kilos used over their kilos received, not an average of percentages. */
    if (mKey === 'used_pct' && (stat === 'sum' || stat === 'avg')) { const w = xs.reduce((n, b) => n + b.kg, 0); return w ? xs.reduce((n, b) => n + b.used, 0) / w * 100 : null; }
    if (!xs.length) return stat === 'sum' ? 0 : null;
    const vs = xs.map(raw[mKey]), sum = vs.reduce((a, b) => a + b, 0);
    return stat === 'sum' ? sum : stat === 'avg' ? sum / vs.length : stat === 'min' ? Math.min(...vs) : Math.max(...vs);
  };
  const dim = (g: unknown) => { const x = BAG_DIMS[dimName(g) === 'received' ? 'day' : dimName(g)]; if (!x) throw new Error('Bags cannot be grouped by "' + g + '". Use: ' + Object.keys(BAG_DIMS).join(', ') + '.'); return x; };
  const label = stat === 'count' ? 'Bags' : (mKey === 'used_pct' ? '' : stat === 'sum' ? 'Total ' : stat === 'avg' ? 'Average ' : stat === 'min' ? 'Lowest ' : 'Highest ') + BAG_COLS[mKey].label;
  const p = pivot(bags, (d.group_by || []).map(dim), d.split_by ? dim(d.split_by) : null, agg, label,
    { sort: d.sort, top: d.top, total: d.total, percent: d.percent, additive: stat === 'count' || (stat === 'sum' && mKey !== 'used_pct') });
  return rename({ ...p, note: [p.note, orphanNote].filter(Boolean).join(' ') || undefined, scope: scope + (stat === 'count' ? '' : ', ' + label.toLowerCase()), matched: bags.length }, d.headers);
}

/* ------------------------------------------------------------- forms -- */
const STATS = ['count', 'sum', 'avg', 'min', 'max'];
function formTable(who: Asker, d: DataSpec): DataTable {
  const stray = [...SLAB_ONLY, ...BAG_ONLY].filter((k) => d[k] !== undefined);
  if (stray.length) throw new Error('For a form, filter with "filters": [{ column, op, value }]. ' + stray.map((k) => '"' + k + '"').join(', ') + ' only work' + (stray.length === 1 ? 's' : '') + ' with source "slabs".');
  const sel = select(who, { form: d.source, filters: d.filters, from_day: d.from_day, to_day: d.to_day, shift: d.shift, date_column: d.date_column });
  if (d.rows) {
    const cols = (d.columns && d.columns.length ? d.columns : sel.defaultColumns).map((c) => sel.text(c));
    const so = sortSpec(d.sort);
    let ordered = sel.rows;
    if (so) {
      /* By a column, as numbers when the column holds numbers. */
      const n = sel.number(so.name), t = sel.text(so.name);
      const numeric = sel.rows.length > 0 && sel.rows.filter((r) => n.get(r) != null).length >= sel.rows.length * 0.6;
      ordered = [...sel.rows].sort((a, b) => { const k = numeric ? (n.get(a) ?? -Infinity) - (n.get(b) ?? -Infinity) : t.get(a).localeCompare(t.get(b), undefined, { numeric: true }); return so.desc ? -k : k; });
    }
    const top = Number(d.top) > 0 ? Math.floor(Number(d.top)) : MAX_TABLE_ROWS;
    const shown = ordered.slice(0, Math.min(top, MAX_TABLE_ROWS));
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

/* --------------------------------------------------------------- sql -- */
const SQL_KEYS = ['source', 'sql', 'what', 'total', 'headers', 'rows', 'top'];
async function sqlTable(who: Asker, d: DataSpec): Promise<DataTable> {
  const stray = Object.keys(d).filter((k) => !SQL_KEYS.includes(k) && (d as any)[k] !== undefined);
  if (stray.length) throw new Error('With source "sql" everything is said in the query itself: drop ' + stray.map((k) => '"' + k + '"').join(', ') + ' and put it in the SELECT (WHERE, GROUP BY, ORDER BY, LIMIT).');
  const what = String(d.what || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!what) throw new Error('With source "sql", say in "what" what the query works out, in plain words (it is printed under the table).');
  const res = await runSql(who, d.sql, MAX_TABLE_ROWS);
  /* Leading columns of words are the labels; the figures follow. */
  const numeric = res.columns.map((_, i) => res.rows.some((r) => typeof r[i] === 'number') && res.rows.every((r) => r[i] == null || typeof r[i] === 'number'));
  let labels = numeric.findIndex((x) => x);
  if (labels < 0) labels = res.columns.length;                       // all words: a list
  else if (labels === 0 && res.columns.length > 1) labels = 1;       // a number that names the line (a bag, a row id), then figures
  /* A number that only names its line (a bag, an id) prints as it is, not as a quantity with separators. */
  for (const r of res.rows) for (let i = 0; i < labels; i++) if (typeof r[i] === 'number') r[i] = String(r[i]);
  const total: Cell[] | undefined = d.total === true && labels < res.columns.length && res.rows.length
    ? res.columns.map((_, i) => (i === 0 ? 'Total' : i < labels ? '' : Math.round(res.rows.reduce((n, r) => n + (typeof r[i] === 'number' ? (r[i] as number) : 0), 0) * 1000) / 1000)) : undefined;
  return rename({ columns: res.columns, rows: res.rows, total, labels, hasTotalColumn: false, percentColumns: [],
    scope: what + ' (worked out from ' + res.tables.filter((x) => !/^Processes \(/.test(x)).join(' + ') + ')', matched: res.total, time: false, additive: d.total === true,
    note: res.total > res.rows.length ? 'The first ' + res.rows.length + ' of ' + res.total + ' lines are shown.' : undefined }, d.headers);
}

/* ------------------------------------------------------------ public -- */
const isSlabs = (d: DataSpec) => /^slabs?$/i.test(String(d.source || '').trim());
export async function readTable(who: Asker, d: DataSpec): Promise<DataTable> {
  if (!d || typeof d !== 'object' || !String(d.source || '').trim()) throw new Error('Each table, chart and figure needs "data" with a "source": "slabs", "bags", a form name, or "sql".');
  const src = String(d.source).trim();
  if (/^(sql|query)$/i.test(src)) return sqlTable(who, d);
  if (d.sql !== undefined || d.what !== undefined) throw new Error('"sql" and "what" go with source "sql".');
  return isSlabs(d) ? slabTable(d) : /^bags?$/i.test(src) ? bagTable(d) : formTable(who, d);
}
/** One number: the count, or the sum / average of a form column, over everything the filter matches; or a query's single figure. */
export async function readValue(who: Asker, d: DataSpec): Promise<{ value: number | null; scope: string; label: string }> {
  if (/^(sql|query)$/i.test(String(d.source || '').trim())) {
    const t = await sqlTable(who, d);
    const v = t.rows.length ? t.rows[0].find((x) => typeof x === 'number') : null;
    if (t.rows.length > 1) throw new Error('a single figure needs a query that returns one row (it returned ' + t.matched + ').');
    return { value: typeof v === 'number' ? v : null, scope: t.scope, label: t.columns[t.columns.length - 1] || '' };
  }
  const t = await readTable(who, { ...d, rows: false, group_by: [], split_by: undefined, percent: false });
  const v = t.rows.length ? t.rows[0][0] : null;
  return { value: typeof v === 'number' ? v : null, scope: t.scope, label: t.columns[0] || '' };
}
