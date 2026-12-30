/**
 * A general, read-only way for the help chatbot to answer questions about any
 * form: which forms there are and what they hold (describeForms), and a query
 * over one form's rows (queryForm) — filter on any column, a date range or a
 * shift; group by columns, day, shift or month; count, or sum / average /
 * min / max a number column; or return the matching rows.
 *
 * What it can read depends on who asks:
 *   super admin, private chat   every tab of every workbook (the users list, the
 *                               marketing and tracker books included), money too
 *   admin, private chat         the forms' own tabs (FORM_DEFS) and Grade Alerts,
 *                               money columns (price, rate, amount, cost) too,
 *                               and the other apps' working tabs (customers,
 *                               visits, orders, containers ...; not their
 *                               users, logs or settings)
 *   everyone else, and groups   those forms, Grade Alerts and the submission log
 *                               (who filled which form), without money
 * Never, to anyone: password hashes, the set-password column, Telegram linking
 * codes, tokens and keys. They answer no plant question, and a copy in a chat
 * or at the AI provider is enough to take over an account or a bot. (Passwords
 * themselves are stored one-way and exist nowhere to be read.)
 *
 * Dates are the plant's shift days (Day 08:00–20:00, Night 20:00–08:00 of the
 * day it started), read from the form's Timestamp unless another date column
 * is named.
 */
import { rt, wb } from '../app.js';
import type { Tab } from '../store/workbook.js';
import { toDate, shiftOf, resolveDay, weekStart } from '../reports/data.js';
import type { Asker } from './tools.js';

const MONEY = /price|rate\b|amount|cost|value|payload|₹|\brs\b|invoice\s*total/i;
export const SECRET = /pass|hash|salt|token|secret|api\s*key|telegram\s*code|\btg\s*code|link\s*code|tg\s*link/i;
/** The super admin, in a private chat: everything but SECRET. */
export const fullAccess = (who: Asker) => !!who.super && !who.group;
/**
 * An admin, in a private chat, also reads the other apps' own data (Domestic
 * Marketing, Container Tracker, and any app added later): their working tabs,
 * not the tabs an app runs on. Who the apps' users are, their logs and their
 * settings stay with full access.
 */
const appsToo = (who: Asker) => who.role === 'admin' && !who.group;
const APP_MACHINERY = /^(users?|log|logs|config|settings)$/i;
/* A column that is not there for anyone, in any chat: not listed, not queryable. */
export const UNLISTED = /super\s*admin/i;
const MAX_ROWS = 60, MAX_GROUPS = 120;
const norm = (h: unknown) => String(h == null ? '' : h).replace(/\s+/g, ' ').trim();

interface FormInfo { key: string; title: string; tab: Tab }
/** The tabs this person may read, by key and title. */
function forms(who: Asker): FormInfo[] {
  if (fullAccess(who)) {
    /* "_" tabs are the apps' own machinery (layout settings), not data. */
    return wb.tabs.filter((t) => !t.name.startsWith('_')).sort((a, b) => (a.book === b.book ? a.position - b.position : a.book === 'newbase' ? -1 : 1))
      .map((t) => ({ key: t.book + ':' + t.name, title: t.book === 'newbase' ? t.name : t.name + ' (' + t.book + ')', tab: t }));
  }
  const defs: Record<string, any> = rt.global('FORM_DEFS') || {};
  const out: FormInfo[] = [];
  const seen = new Set<string>();
  const otherApps = (): FormInfo[] => (appsToo(who)
    ? wb.tabs.filter((t) => t.book !== 'newbase' && !t.name.startsWith('_') && !APP_MACHINERY.test(t.name.trim()))
      .sort((a, b) => (a.book === b.book ? a.position - b.position : a.book.localeCompare(b.book)))
      .map((t) => ({ key: t.book + ':' + t.name, title: t.name + ' (' + t.book + ')', tab: t }))
    : []);
  for (const d of Object.values(defs).sort((a: any, b: any) => (a.no || 0) - (b.no || 0)) as any[]) {
    if (!d || !d.tab || seen.has(d.tab)) continue;
    const t = wb.tab(d.tab);
    if (t) { out.push({ key: d.key, title: d.title || d.tab, tab: t }); seen.add(d.tab); }
  }
  const alertsName = String((rt.global('FORMS_ALERT') || {}).TAB || 'Grade Alerts');
  const al = wb.tab(alertsName);
  if (al && !seen.has(alertsName)) out.push({ key: 'gradeAlerts', title: 'Grade Alerts', tab: al });
  /* Who filled which form, and when: the forms app's own log. Its Payload column (every value typed, prices among them) is kept to admins like any money column. */
  const logName = String((rt.global('FORMS_CFG') || {}).LOG_TAB || '');
  const lg = logName ? wb.tab(logName) : null;
  if (lg && !seen.has(logName)) out.push({ key: 'submissionLog', title: logName, tab: lg });
  return [...out, ...otherApps()];
}
function findForm(who: Asker, name: unknown): FormInfo {
  const q = String(name || '').trim().toLowerCase().replace(/\s+form$/, '');
  const all = forms(who);
  const f = all.find((x) => x.key.toLowerCase() === q || x.title.toLowerCase().replace(/\s+form$/, '') === q || x.tab.name.toLowerCase() === q) ||
    all.find((x) => x.title.toLowerCase().includes(q) || x.key.toLowerCase().includes(q));
  if (!f) throw new Error('No form called "' + name + '". Forms: ' + all.map((x) => x.title).join(', '));
  return f;
}
const moneyOk = (who: Asker) => (who.role === 'admin' || !!who.super) && !who.group;
const allowed = (who: Asker, h: string) => !!h && !SECRET.test(h) && !UNLISTED.test(h) && (moneyOk(who) || !MONEY.test(h));
function columns(f: FormInfo, who: Asker): string[] {
  return (f.tab.rows[0] || []).map(norm).filter((h) => allowed(who, h));
}
function colIndex(f: FormInfo, who: Asker, name: unknown): number {
  const want = norm(name).toLowerCase();
  const head = (f.tab.rows[0] || []).map(norm);
  let i = head.findIndex((h) => h.toLowerCase() === want && !UNLISTED.test(h));
  if (i < 0) i = head.findIndex((h) => h.toLowerCase().includes(want) && !UNLISTED.test(h));
  if (i < 0) throw new Error('"' + f.title + '" has no column "' + name + '". Columns: ' + columns(f, who).join(', '));
  if (SECRET.test(head[i])) throw new Error('That column is never shared: passwords are stored one-way (nobody can read them; reset one under Users in the admin panel), and codes, tokens and keys stay on the server.');
  if (!moneyOk(who) && MONEY.test(head[i])) throw new Error('That column is for admins, in a private chat.');
  return i + 1;
}
/** Every tab this person may read, with the columns they may read in it: the whole of what a chat can reach. */
export function readable(who: Asker): { key: string; title: string; book: string; tab: Tab; columns: { header: string; col: number }[] }[] {
  return forms(who).map((f) => ({ key: f.key, title: f.title, book: f.tab.book, tab: f.tab,
    columns: (f.tab.rows[0] || []).map((h, i) => ({ header: norm(h), col: i + 1 })).filter((c) => allowed(who, c.header)) }));
}
const cellText = (t: Tab, r: number, c: number) => t.display(r, c);
const num = (v: unknown) => { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : null; };

/* -------------------------------------------------------------- forms -- */
export function describeForms(who: Asker, name?: unknown) {
  if (name) {
    const f = findForm(who, name);
    const cols = columns(f, who);
    const head = (f.tab.rows[0] || []).map(norm);
    /* A few common values per column, so filters can be spelt the way the data spells them. */
    const sample: Record<string, string[]> = {};
    for (const h of cols) {
      const c = head.indexOf(h) + 1;
      if (/time\s*stamp/i.test(h)) continue;
      const counts = new Map<string, number>();
      for (let r = 2; r <= f.tab.rows.length; r++) { const v = cellText(f.tab, r, c); if (v) counts.set(v, (counts.get(v) || 0) + 1); }
      if (counts.size && counts.size <= 40) sample[h] = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([v]) => v);
    }
    return { form: f.title, rows: Math.max(0, f.tab.rows.length - 1), columns: cols, common_values: sample };
  }
  return { forms: forms(who).map((f) => ({ form: f.title, rows: Math.max(0, f.tab.rows.length - 1) })),
    note: 'Call describe_forms with a form name to see its columns and common values.' };
}

/* -------------------------------------------------------------- query -- */
export interface QueryArgs {
  form: string;
  filters?: { column: string; op?: string; value?: unknown }[];
  from_day?: string; to_day?: string; shift?: string; date_column?: string;
  group_by?: string[];
  measure?: string; stat?: string; sort?: string;
  return_rows?: boolean; columns?: string[]; limit?: number;
}
const dayOf = (v: unknown) => resolveDay(v);
export function test(op: string, cell: string, value: unknown): boolean {
  const a = cell.trim().toLowerCase();
  const vals = (Array.isArray(value) ? value : [value]).map((x) => String(x == null ? '' : x).trim().toLowerCase());
  const v = vals[0] || '';
  switch (op) {
    case 'eq': return a === v;
    case 'ne': return a !== v;
    case 'contains': return a.includes(v);
    case 'not_contains': return !a.includes(v);
    case 'in': return vals.includes(a);
    case 'empty': return !a;
    case 'not_empty': return !!a;
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const x = num(cell), y = num(v);
      if (x == null || y == null) return false;
      return op === 'gt' ? x > y : op === 'gte' ? x >= y : op === 'lt' ? x < y : x <= y;
    }
    default: throw new Error('Unknown filter op "' + op + '". Use eq, ne, contains, not_contains, in, empty, not_empty, gt, gte, lt, lte.');
  }
}

/** The rows a query matches, and how to read them: shared by the chat answer and the custom reports, so they always agree. */
export interface Selection {
  title: string;
  /** What was run, in words, with the dates as resolved. */
  said: string;
  rows: number[];
  /** A grouping key: a column, or "@day", "@shift", "@week", "@month" of the row's date. */
  keyer: (g: string) => { label: string; key: (r: number) => string; time: boolean };
  /** A column's cell as shown, and as a number. Both check the asker may read the column. */
  text: (column: string) => { label: string; get: (r: number) => string };
  number: (column: string) => { label: string; get: (r: number) => number | null };
  defaultColumns: string[];
}
export function select(who: Asker, q: QueryArgs): Selection {
  const f = findForm(who, q.form);
  const t = f.tab;
  const head = (t.rows[0] || []).map(norm);
  const dateCol = q.date_column ? colIndex(f, who, q.date_column) : (head.findIndex((h) => /^time\s*stamp$/i.test(h)) + 1);
  const from = q.from_day ? dayOf(q.from_day) : '', to = q.to_day ? dayOf(q.to_day) : '';
  const shift = q.shift ? String(q.shift).toLowerCase().startsWith('n') ? 'Night' : 'Day' : '';
  if ((from || to || shift) && !dateCol) throw new Error('"' + f.title + '" has no Timestamp; name a date_column.');
  if (from && to && from > to) throw new Error('from_day (' + from + ') is after to_day (' + to + ').');
  const filters = (q.filters || []).map((x) => ({ c: colIndex(f, who, x.column), op: String(x.op || 'eq').toLowerCase(), value: x.value, name: x.column }));

  const rows: number[] = [];
  const dayOfRow = new Map<number, { day: string; shift: string }>();
  for (let r = 2; r <= t.rows.length; r++) {
    if (!(t.rows[r - 1] || []).some((v) => v !== '' && v != null)) continue;
    if (dateCol) {
      const d = toDate(t.get(r, dateCol));
      const s = d ? shiftOf(d) : null;
      if (s) dayOfRow.set(r, s);
      if (from || to || shift) {
        if (!s) continue;
        if (from && s.day < from) continue;
        if (to && s.day > to) continue;
        if (shift && s.shift !== shift) continue;
      }
    }
    if (filters.every((x) => test(x.op, cellText(t, r, x.c), x.value))) rows.push(r);
  }

  const said = [
    f.title,
    from && to ? (from === to ? 'on ' + from : from + ' to ' + to) : from ? 'from ' + from : to ? 'up to ' + to : '',
    shift ? shift + ' shift' : '',
    ...filters.map((x) => head[x.c - 1] + ' ' + x.op + (x.value !== undefined ? ' ' + JSON.stringify(x.value) : ''))
  ].filter(Boolean).join(', ');

  const dayKey = (r: number) => (dayOfRow.get(r) || { day: '' }).day;
  return {
    title: f.title, said, rows,
    keyer: (g) => {
      const k = String(g).toLowerCase().replace(/^@/, '');
      if (k === 'day') return { label: 'Day', key: dayKey, time: true };
      if (k === 'shift') return { label: 'Shift', key: (r) => (dayOfRow.get(r) || { shift: '' }).shift, time: false };
      if (k === 'week') return { label: 'Week starting', key: (r) => { const d = dayKey(r); return d ? weekStart(d) : ''; }, time: true };
      if (k === 'month') return { label: 'Month', key: (r) => dayKey(r).slice(0, 7), time: true };
      const c = colIndex(f, who, g);
      return { label: head[c - 1], key: (r) => cellText(t, r, c), time: /date|time/i.test(head[c - 1]) };
    },
    text: (column) => { const c = colIndex(f, who, column); return { label: head[c - 1], get: (r) => cellText(t, r, c) }; },
    number: (column) => { const c = colIndex(f, who, column); return { label: head[c - 1], get: (r) => num(t.get(r, c)) }; },
    defaultColumns: columns(f, who).slice(0, 8)
  };
}

export function queryForm(who: Asker, q: QueryArgs) {
  const f = findForm(who, q.form);
  const t = f.tab;
  const head = (t.rows[0] || []).map(norm);
  const sel = select(who, q);
  const { rows, said } = sel;

  const measureCol = q.measure ? colIndex(f, who, q.measure) : 0;
  const stat = String(q.stat || (measureCol ? 'sum' : 'count')).toLowerCase();
  const agg = (rs: number[]) => {
    if (!measureCol) return { count: rs.length };
    const xs = rs.map((r) => num(t.get(r, measureCol))).filter((x): x is number => x != null);
    const sum = xs.reduce((a, b) => a + b, 0);
    const v = stat === 'avg' ? (xs.length ? sum / xs.length : null) : stat === 'min' ? (xs.length ? Math.min(...xs) : null)
      : stat === 'max' ? (xs.length ? Math.max(...xs) : null) : sum;
    return { count: rs.length, [stat + '_' + head[measureCol - 1]]: v == null ? null : Math.round(v * 1000) / 1000, rows_with_a_number: xs.length };
  };

  const out: any = { query: said, rows_matched: rows.length, ...agg(rows) };

  if (q.group_by && q.group_by.length) {
    const keyers = q.group_by.map((g) => sel.keyer(g).key);
    const groups = new Map<string, number[]>();
    for (const r of rows) {
      const k = JSON.stringify(keyers.map((fn) => fn(r) || '(blank)'));
      groups.set(k, [...(groups.get(k) || []), r]);
    }
    const list = [...groups.entries()].map(([k, rs]) => ({ group: Object.fromEntries(q.group_by!.map((g, i) => [g, JSON.parse(k)[i]])), ...agg(rs) }));
    const timeLike = q.group_by.some((g) => /day|month|date|time/i.test(String(g)));
    /* By the figure asked for (the sum, the average), not by how many rows made it up. */
    const figure = (g: any): number => (measureCol ? g[stat + '_' + head[measureCol - 1]] ?? -Infinity : g.count);
    const how = String(q.sort || (timeLike ? 'label' : 'value_desc')).toLowerCase();
    list.sort((a: any, b: any) => how === 'label' ? JSON.stringify(a.group).localeCompare(JSON.stringify(b.group), undefined, { numeric: true })
      : how === 'value_asc' ? figure(a) - figure(b) : figure(b) - figure(a));
    out.groups = list.slice(0, MAX_GROUPS);
    if (list.length > MAX_GROUPS) out.note = list.length + ' groups; only the first ' + MAX_GROUPS + ' are shown here. For all of them use send_table (in the chat) or make_report (a file).';
  }

  if (q.return_rows) {
    const cols = (q.columns && q.columns.length ? q.columns.map((c) => colIndex(f, who, c)) : columns(f, who).slice(0, 8).map((h) => head.indexOf(h) + 1));
    const limit = Math.max(1, Math.min(MAX_ROWS, Number(q.limit) || MAX_ROWS));
    out.rows = rows.slice(-limit).map((r) => Object.fromEntries(cols.map((c) => [head[c - 1], cellText(t, r, c)])));
    if (rows.length > limit) out.rows_note = 'The last ' + limit + ' of ' + rows.length + ' rows are shown (newest last). To give the person all of them, use send_table (in the chat) or make_report (a file); never say the rest cannot be sent.';
  }
  return out;
}
