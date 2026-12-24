/**
 * Any question, over any data the asker may read.
 *
 * The specific tools answer what the plant asks every day. This answers the
 * rest: a relation nobody wired up (which supplier's bags went into the slabs
 * that graded C), another app's data, a tab added next month. Every tab the
 * asker may read becomes a table, with only the columns they may read, in a
 * throw-away SQLite database in memory, and the chatbot writes one SELECT
 * over them.
 *
 *   what can be reached   exactly query.ts's readable(who): the same tabs and
 *                         columns as every other tool, so a new form, tab or
 *                         app shows up here by itself, under the same rules
 *   ready tables          slabs and bags, which carry the plant's own rules
 *                         (latest Q.C. row, shift days, re-used bag numbers)
 *   read-only             the database is a copy made for the one query and
 *                         thrown away; one SELECT, nothing else
 *   in its own process    it runs in a short-lived child process that is
 *                         killed after a few seconds, so a runaway join can
 *                         neither hold up the app nor keep running (a worker
 *                         thread cannot be stopped in the middle of a query)
 *
 * The figures are real and the query really ran. HOW tables were related is
 * the chatbot's own reading, so each query is kept in the question log, and
 * the chatbot is told to say how it matched things.
 */
import { spawn } from 'node:child_process';
import { readSlabs, toDate, shiftOf, resolveDay } from '../reports/data.js';
import { bagLedger, BAG_STATE_LABEL } from '../reports/bags.js';
import { productionLine } from '../reports/line.js';
import { readable } from './query.js';
import type { Asker } from './tools.js';

type Value = string | number | null;
interface Col { name: string; header: string; numeric: boolean }
interface Table { name: string; title: string; about?: string; columns: Col[]; rows: () => Value[][]; count: number }

const snake = (s: string) => s.toLowerCase().replace(/[.']/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 56) || 'x';
function unique(name: string, used: Set<string>): string {
  let n = /^[0-9]/.test(name) ? 'c_' + name : name;
  for (let i = 2; used.has(n); i++) n = name + '_' + i;
  used.add(n);
  return n;
}
const pad = (n: number) => String(n).padStart(2, '0');
const stamp = (d: Date) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
const PLAIN_NUMBER = /^-?\d+(?:\.\d+)?$/;
function value(v: unknown): Value {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : stamp(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s === '' ? null : s;
}
/* A column of numbers compares and adds up as numbers; one that only looks
   like numbers here and there, or keeps leading zeros (a code), stays text. */
function isNumeric(values: Value[]): boolean {
  let n = 0, ok = 0;
  for (const v of values) {
    if (v == null) continue;
    n++;
    if (typeof v === 'number') ok++;
    else if (PLAIN_NUMBER.test(v.replace(/,/g, ''))) { if (/^-?0\d/.test(v)) return false; ok++; }
  }
  return n > 0 && ok / n >= 0.9;
}

const SLAB_COLS: [string, string, boolean][] = [['slab', 'Slab number', false], ['production_day', 'Production (shift) day, YYYY-MM-DD', false], ['shift', 'Production shift: Day / Night', false],
  ['batched_at', 'Batching time', false], ['design_code', 'Design code as batched', false], ['design', 'Design name', false], ['size', 'Size', false],
  ['qc_done', '1 when it has a Q.C. Final entry, else 0', true], ['grade', 'Final grade (latest Q.C. entry); empty while pending', false], ['qc_day', 'Q.C. (shift) day', false], ['qc_shift', 'Q.C. shift', false],
  ['dispatched', '1 when it is in the Dispatch Form, else 0', true], ['dispatch_day', 'Dispatch day', false], ['container', 'Container', false]];
const BAG_TABLE: [string, string, boolean][] = [['bag', 'Bag number (digits only)', false], ['material', 'Grit / Filler', false], ['supplier', 'Supplier code', false], ['received_day', 'Day received (Bag Form)', false],
  ['weight_kg', 'Weight when received', true], ['used_kg', 'Drawn by batching so far', true], ['left_kg', 'weight - used (negative: more drawn than it weighed)', true], ['used_pct', 'used / weight, percent', true],
  ['state', 'Unused / Partially consumed / Fully consumed / Extra consumed', false], ['entries', 'Batching entries that drew from it', true], ['first_used', 'First day drawn from', false], ['last_used', 'Last day drawn from', false]];

/** The tables this person can query. Built fresh each time: what exists and who may read it can change. */
function catalog(who: Asker): Table[] {
  const used = new Set<string>(['slabs', 'bags', 'processes']);
  const out: Table[] = [
    { name: 'slabs', title: 'Slabs (ready table)', about: 'One row per slab batched, with its latest Q.C. Final and its dispatch already joined, by the plant\'s rules. Prefer it for any slab question.',
      columns: SLAB_COLS.map(([name, header, numeric]) => ({ name, header, numeric })), count: -1,
      rows: () => readSlabs().map((s) => [s.slab, s.day, s.shift, stamp(s.ts), s.design, s.designName, s.size, s.qc ? 1 : 0, s.qc ? s.qc.grade : null, s.qc ? s.qc.day : null, s.qc ? s.qc.shift : null,
        s.dispatch ? 1 : 0, s.dispatch ? s.dispatch.day || null : null, s.dispatch ? s.dispatch.container || null : null]) },
    { name: 'bags', title: 'Bags (ready table)', about: 'One row per grit or filler bag received, with what batching has drawn from it already added up, as the dashboard has it. Prefer it for any bag or consumption question.',
      columns: BAG_TABLE.map(([name, header, numeric]) => ({ name, header, numeric })), count: -1,
      rows: () => bagLedger().bags.map((b) => [b.no, b.material, b.supplier || null, b.day || null, b.kg, Math.round(b.used * 1000) / 1000, Math.round(b.left * 1000) / 1000, Math.round(b.usedPct * 10) / 10,
        BAG_STATE_LABEL[b.state], b.draws, b.firstDraw || null, b.lastDraw || null]) }
  ];
  /* Filled in below, once each form's table has its name. */
  const tableOf = new Map<string, string>();
  out.push({ name: 'processes', title: 'Processes (ready table)',
    about: 'The plant\'s processes in the order the line runs, as on the dashboard: one row per form. JOIN it on the form\'s name and ORDER BY step whenever a result is by process, form or stage: never alphabetically.',
    columns: [{ name: 'step', header: 'Position: 1, 2, 3 ... along the production line, then the other forms', numeric: true }, { name: 'stage', header: 'The stage as the plant calls it (Oven In and Oven Out are both "Oven")', numeric: false },
      { name: 'form', header: 'The form\'s title, as the App Submission Log writes it in its Form column', numeric: false }, { name: 'tab', header: 'The form\'s tab', numeric: false },
      { name: 'table_name', header: 'Its table here, to query its rows', numeric: false }, { name: 'on_line', header: '1 = a stage a slab passes through; 0 = another form (bags, formulas, summaries ...)', numeric: true }],
    count: -1, rows: () => productionLine().map((x) => [x.step, x.stage, x.form, x.tab, tableOf.get(x.tab) || null, x.onLine ? 1 : 0]) });
  for (const f of readable(who)) {
    const t = f.tab;
    const name = unique((f.book === 'newbase' ? '' : snake(f.book) + '_') + snake(t.name), used);
    const colNames = new Set<string>(['_day', '_shift']);
    const cols = f.columns.filter((c) => c.header).map((c) => ({ ...c, name: unique(snake(c.header), colNames) }));
    const ts = cols.find((c) => /^time\s*stamp$/i.test(c.header));
    let data: Value[][] | null = null;
    const load = (): Value[][] => {
      if (data) return data;
      data = [];
      for (let r = 2; r <= t.rows.length; r++) {
        const row = t.rows[r - 1] || [];
        if (!row.some((v) => v !== '' && v != null)) continue;
        const out2: Value[] = cols.map((c) => value(t.get(r, c.col)));
        if (ts) {
          /* A Timestamp typed as text ("9/13/2026 0:00:53") reads as the date it is, like everywhere else. */
          const d = toDate(t.get(r, ts.col)), sh = d ? shiftOf(d) : null;
          if (d) out2[cols.indexOf(ts)] = stamp(d);
          out2.push(sh ? sh.day : null, sh ? sh.shift : null);
        }
        data.push(out2);
      }
      return data;
    };
    if (f.book === 'newbase') tableOf.set(t.name, name);
    let typed: Col[] | null = null;
    out.push({
      name, title: f.title, count: Math.max(0, t.rows.length - 1), rows: load,
      get columns() {
        if (typed) return typed;
        const rows = load();
        typed = cols.map((c, i) => ({ name: c.name, header: c.header, numeric: c !== ts && isNumeric(rows.map((r) => r[i])) }));
        if (ts) typed.push({ name: '_day', header: 'Shift day of the Timestamp, YYYY-MM-DD (a night belongs to the day it started)', numeric: false }, { name: '_shift', header: 'Day / Night', numeric: false });
        return typed;
      }
    });
  }
  return out;
}

/* --------------------------------------------------------------- schema -- */
/** What can be queried: the tables, or one table's columns with their kind and common values. */
export function dataSchema(who: Asker, table?: unknown) {
  const all = catalog(who);
  const q = String(table || '').trim().toLowerCase();
  if (!q) {
    return { tables: all.map((t) => ({ table: t.name, holds: t.title, ...(t.about ? { about: t.about } : {}), ...(t.count >= 0 ? { rows: t.count } : {}) })),
      note: 'Call data_schema with a table name for its columns. Query with sql_query (one SQLite SELECT).' };
  }
  const want = snake(q.replace(/\s+form$/, ''));
  const t = all.find((x) => x.name === q || x.name === snake(q)) || all.find((x) => x.title.toLowerCase() === q) || all.find((x) => x.name.includes(want) || x.title.toLowerCase().includes(q));
  if (!t) throw new Error('No table called "' + table + '". Tables: ' + all.map((x) => x.name).join(', ') + '.');
  const rows = t.rows();
  return { table: t.name, holds: t.title, ...(t.about ? { about: t.about } : {}), rows: rows.length,
    columns: t.columns.map((c, i) => {
      const counts = new Map<string, number>();
      let dateLike = 0, n = 0;
      for (const r of rows) { const v = r[i]; if (v == null) continue; n++; if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) dateLike++; if (counts.size <= 60) counts.set(String(v), (counts.get(String(v)) || 0) + 1); }
      const kind = c.numeric ? 'number' : n && dateLike / n > 0.8 ? 'date text' : 'text';
      const few = !c.numeric && counts.size <= 40 && kind === 'text';
      return { column: c.name, ...(snake(c.header) !== c.name || /[^a-z0-9 ]/i.test(c.header) ? { is: c.header } : {}), kind, ...(n < rows.length ? { filled: n } : {}),
        ...(few ? { values: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([v]) => v) } : n ? { e_g: String(rows.find((r) => r[i] != null)![i]).slice(0, 40) } : {}) };
    }) };
}

/* ---------------------------------------------------------------- query -- */
const CHILD = `
process.emitWarning = () => {};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let out;
  try {
    const job = JSON.parse(input);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    for (const t of job.tables) {
      db.exec('CREATE TABLE "' + t.name + '" (' + t.columns.map((c) => '"' + c.name + '" ' + (c.numeric ? 'NUMERIC' : 'TEXT COLLATE NOCASE')).join(', ') + ')');
      const ins = db.prepare('INSERT INTO "' + t.name + '" VALUES (' + t.columns.map(() => '?').join(',') + ')');
      db.exec('BEGIN');
      for (const r of t.rows) ins.run(...r);
      db.exec('COMMIT');
    }
    const st = db.prepare(job.sql);
    const arrays = typeof st.setReturnArrays === 'function' && typeof st.columns === 'function';
    let columns = null;
    if (arrays) { st.setReturnArrays(true); columns = st.columns().map((c) => c.name); }
    const rows = [];
    let total = 0;
    for (const row of st.iterate()) {
      if (!columns) columns = Object.keys(row);
      total++;
      if (rows.length < job.maxRows) rows.push((arrays ? row : columns.map((k) => row[k])).map((v) => (typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? null : v)));
      if (total >= 300000) break;
    }
    out = { columns: columns || [], rows, total };
  } catch (e) { out = { error: String((e && e.message) || e) }; }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
});
`;
const SQL_MS = 12000;

/** Strings, quoted names and comments blanked, to look at the statement's own words. */
const bare = (sql: string) => sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""').replace(/`[^`]*`/g, '``').replace(/\[[^\]]*\]/g, '[]').replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
const DAY_WORD = /\{(today(?:\s*[+-]\s*\d{1,4})?|yesterday|this_week_start|last_week_start|last_week_end|this_month_start|last_month_start|last_month_end|this_year_start)\}/gi;

export interface SqlResult { columns: string[]; rows: Value[][]; total: number; tables: string[]; sql: string }
/**
 * Run one SELECT over the tables this person may read. Days may be written
 * {today}, {yesterday}, {today-7}, {this_month_start} ... and are put in as
 * dates when it runs, so a saved or scheduled query stays current.
 */
export async function runSql(who: Asker, sqlIn: unknown, maxRows: number): Promise<SqlResult> {
  let sql = String(sqlIn || '').trim().replace(/;\s*$/, '');
  if (!sql) throw new Error('Give the query as "sql": one SELECT.');
  if (sql.length > 6000) throw new Error('That query is too long.');
  sql = sql.replace(DAY_WORD, (_, d) => "'" + resolveDay(d) + "'");
  const words = bare(sql);
  if (!/^\s*(select|with)\b/i.test(words)) throw new Error('Only a SELECT (or WITH ... SELECT) can be run: this reads data and never changes it.');
  if (/;/.test(words)) throw new Error('One statement only: no ";".');
  const banned = /\b(attach|detach|pragma|vacuum|insert|update|delete|drop|alter|create|replace\s+into|reindex|load_extension|savepoint|begin|commit)\b/i.exec(words);
  if (banned) throw new Error('"' + banned[1] + '" is not allowed: only reading with SELECT.');
  const all = catalog(who);
  const tables = all.filter((t) => new RegExp('\\b' + t.name + '\\b', 'i').test(sql));
  if (!tables.length) throw new Error('The query names no table you can read. Tables: ' + all.map((t) => t.name).join(', ') + '. (data_schema lists them with their columns.)');
  const data = tables.map((t) => ({ name: t.name, columns: t.columns.map((c) => ({ name: c.name, numeric: c.numeric })), rows: t.rows() }));
  if (typeof who.onSql === 'function') who.onSql(sql);

  const res = await new Promise<{ columns?: string[]; rows?: Value[][]; total?: number; error?: string }>((resolve) => {
    let done = false, out = '';
    const finish = (v: any) => { if (!done) { done = true; clearTimeout(timer); try { child.kill('SIGKILL'); } catch { /* gone already */ } resolve(v); } };
    /* A bare node with nothing of the app in it: no database password, no tokens, no network set-up. */
    const child = spawn(process.execPath, ['--max-old-space-size=512', '-e', CHILD], { stdio: ['pipe', 'pipe', 'ignore'], env: { TZ: process.env.TZ || 'Asia/Kolkata' } });
    const timer = setTimeout(() => finish({ error: 'The query ran for over ' + SQL_MS / 1000 + ' seconds and was stopped. A join is probably missing its condition, or is matching far too many rows: make it narrower.' }), SQL_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; if (out.length > 64 * 1024 * 1024) finish({ error: 'The result is too large. Narrow the query.' }); });
    child.on('error', (e) => finish({ error: String(e && e.message || e) }));
    child.on('close', () => { try { finish(out ? JSON.parse(out) : { error: 'The query could not be run.' }); } catch { finish({ error: 'The query could not be run.' }); } });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify({ tables: data, sql, maxRows }));
  });
  if (res.error) {
    const e = res.error;
    throw new Error(/node:sqlite|Cannot find module/i.test(e) ? 'Queries are not available on this server (it needs Node 22.13 or later).'
      : e + (/no such column/i.test(e) ? '. Call data_schema with the table\'s name for its columns.' : /no such table/i.test(e) ? '. Tables: ' + all.map((t) => t.name).join(', ') + '.' : ''));
  }
  const tidy = (v: Value): Value => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 10000) / 10000 : v);
  return { columns: res.columns || [], rows: (res.rows || []).map((r) => r.map(tidy)), total: res.total || 0, tables: tables.map((t) => t.title), sql };
}
