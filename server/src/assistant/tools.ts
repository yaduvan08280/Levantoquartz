/**
 * What the assistant can look up. Read-only, every one: the assistant answers
 * questions about the plant, it never changes a record. (The report tools at
 * the end keep a person's saved layouts and the schedules, which are settings
 * of the chatbot itself, not plant data: customreports.ts.)
 *
 * Each tool returns compact JSON. Dates are the plant's shift days (Day
 * 08:00–20:00, Night 20:00–08:00 belonging to the day it started), as in the
 * reports. Who may use which tool is decided here, from the asker's role and
 * whether the chat is a group (anyone in it reads the answer).
 */
import { rt, wb } from '../app.js';
import { readSlabs, currentShiftDay, addDays, toDate, resolveDay, type Slab } from '../reports/data.js';
import { costDays } from '../reports/costing.js';
import { slabListPdf, buildReport, dayLabel, type ReportKind } from '../reports/build.js';
import { describeForms, queryForm, fullAccess } from './query.js';
import { buildCustom, rememberLast, findSaved, savedNames, saveReport, deleteSaved, addSchedule, updateSchedule, schedules, publicSchedule } from './customreports.js';
import { SLAB_DIMS, BAG_COLS, readTable, type DataSpec, type DataTable } from './reportdata.js';
import { fmt } from '../reports/custom.js';
import { dataSchema, runSql } from './sql.js';
import { lineSummary } from '../reports/line.js';
import { fontNames, PRESET_NAMES, CHART_KINDS } from '../reports/custom.js';
import { pool } from '../db.js';
import { formatDate } from '../store/values.js';

export interface Asker {
  username: string; display: string; role: string; group: boolean;
  /** A super admin: in a private chat they may read everything (query.ts, fullAccess). */
  super?: boolean;
  /** The conversation this question belongs to: pictures sent in it and the last report made in it are found by this. */
  chatKey?: string;
  /** Send a file (PDF or Excel, by its name) into the chat the question came from. Resolves to '' or what went wrong. */
  sendFile?: (file: Buffer, filename: string, caption: string) => Promise<string>;
  /** Send text into that chat as it is: lists go this way, straight from the data. */
  sendText?: (text: string) => Promise<void>;
  /** Set by a tool that sent a list itself: what it was, for the conversation's memory. */
  sent?: string[];
  /** A picture that came with the question (or just before it): what it shows, if it could be read. */
  picture?: { text?: string; problem?: string; before?: boolean };
  /** Told each query a tool runs, for the question log. */
  onSql?: (sql: string) => void;
  /** Set by a tool: something the conversation should remember that is not shown (a report's spec, to change it later). The latest one replaces the one before. */
  keep?: string;
}

/*
 * Lists are not retyped by the model. Asked to copy fourteen lines it will now
 * and then drop one, and then "correct" totals that were right. A list tool
 * sends the list into the chat itself, exactly as the data has it, and tells
 * the model only what was sent, so its own answer is one short line.
 */
const SENT_NOTE = 'The full list is ALREADY in the chat, sent straight from the data. Do not repeat, retype or summarise it line by line. ' +
  'Answer with at most one short sentence (for example the total), or nothing at all.';
async function sendList(who: Asker, text: string, summary: string): Promise<string | null> {
  if (!who.sendText) return null;
  await who.sendText(text);
  (who.sent = who.sent || []).push(summary);
  return json({ sent_to_chat: true, what: summary, note: SENT_NOTE });
}
const shortDay = (d: string) => dayLabel(d).replace(/ \d{4} /, ' ');      // "1 Dec (Tue)"

const MAX_ROWS = 60;
const when = (d: Date | null) => (d ? formatDate(d, 'dd MMM yyyy HH:mm') : null);
/** "yesterday", "today", "2026-12-21", "this_month_start" ... -> a shift day. */
const dayOf = (v: unknown) => resolveDay(v);
const json = (v: unknown) => JSON.stringify(v);

/* ------------------------------------------------------------- slabs -- */
/** Every form row that mentions this slab, form by form, oldest stage first. */
function slabStatus(slabIn: string) {
  const slab = slabIn.trim().toUpperCase();
  if (!slab) throw new Error('Which slab number?');
  const defs: Record<string, any> = rt.global('FORM_DEFS') || {};
  const forms = Object.values(defs).filter((d: any) => d && d.tab).sort((a: any, b: any) => (a.no || 0) - (b.no || 0));
  const out: any[] = [];
  for (const d of forms) {
    const t = wb.tab(d.tab);
    if (!t) continue;
    const head = (t.rows[0] || []).map((h) => String(h == null ? '' : h).trim());
    const slabCols = head.map((h, i) => (/slab\s*(number|no)/i.test(h) ? i + 1 : 0)).filter(Boolean);
    const tsCol = head.findIndex((h) => /^time\s*stamp$/i.test(h)) + 1;
    if (!slabCols.length) continue;
    for (let r = 2; r <= t.rows.length; r++) {
      const hit = slabCols.some((c) => String(t.get(r, c) || '').toUpperCase().split(/[\s,;]+/).includes(slab));
      if (!hit) continue;
      const fields: Record<string, string> = {};
      head.forEach((h, i) => {
        if (!h || i + 1 === tsCol || slabCols.includes(i + 1)) return;
        const v = t.display(r, i + 1);
        if (v !== '' && v.length <= 200) fields[h] = v;
      });
      out.push({ form: d.title || d.tab, at: tsCol ? when(toDate(t.get(r, tsCol))) : null, fields });
    }
  }
  if (!out.length) return { slab, found: false, note: 'No form mentions this slab. Check the number (e.g. LQ-1234, A105).' };
  return { slab, found: true, entries: out.slice(0, 30) };
}

/* -------------------------------------------------------- production -- */
function groupCount(list: Slab[], key: (s: Slab) => string) {
  const m = new Map<string, number>();
  for (const s of list) m.set(key(s), (m.get(key(s)) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_ROWS).map(([k, n]) => ({ k, n }));
}
function production(dayIn: unknown) {
  const day = dayOf(dayIn);
  const list = readSlabs().filter((s) => s.day === day);
  const grades = { A: 0, B: 0, C: 0, other: 0, pending: 0 };
  for (const s of list) {
    if (!s.qc) grades.pending++;
    else if (s.qc.abc) grades[s.qc.abc]++;
    else grades.other++;
  }
  return {
    production_day: day, slabs: list.length,
    by_shift: { Day: list.filter((s) => s.shift === 'Day').length, Night: list.filter((s) => s.shift === 'Night').length },
    qc: grades,
    by_design_and_size: groupCount(list, (s) => s.designName + ' | ' + s.size).map((x) => ({ design_and_size: x.k, slabs: x.n }))
  };
}
function polished(dayIn: unknown) {
  const day = dayOf(dayIn);
  const list = readSlabs().filter((s) => s.qc && s.qc.day === day);
  const by = (shift: string) => {
    const l = list.filter((s) => s.qc!.shift === shift);
    const g = { A: 0, B: 0, C: 0, other: 0 };
    for (const s of l) if (s.qc!.abc) g[s.qc!.abc]++; else g.other++;
    return { slabs: l.length, ...g };
  };
  return { qc_day: day, note: 'Slabs that had Q.C. Final on this day, whatever day they were produced. "other" = A#, B#, C#, Sample, E.',
    Day: by('Day'), Night: by('Night'), by_design_and_size: groupCount(list, (s) => s.designName + ' | ' + s.size).map((x) => ({ design_and_size: x.k, slabs: x.n })) };
}
function pending() {
  const today = currentShiftDay();
  const waiting = readSlabs().filter((s) => !s.qc && s.day < today);
  /* Every day, however many: not through groupCount, which keeps the largest 60. */
  const m = new Map<string, number>();
  for (const s of waiting) m.set(s.day, (m.get(s.day) || 0) + 1);
  const days = [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return { waiting_for_qc: waiting.length, by_production_day: days.map(([day, slabs]) => ({ day, slabs })) };
}
function pendingText(p: ReturnType<typeof pending>): string {
  if (!p.waiting_for_qc) return 'Q.C. pending: none. Every slab produced before today has its Q.C. Final entry.';
  return 'Q.C. pending: ' + p.waiting_for_qc + ' slabs, by production day\n\n' +
    p.by_production_day.map((d) => '- ' + shortDay(d.day) + ': ' + d.slabs).join('\n') +
    '\n\nTotal: ' + p.waiting_for_qc + ' slabs on ' + p.by_production_day.length + (p.by_production_day.length === 1 ? ' day' : ' days');
}

/* -------------------------------------------------------- slab lists -- */
/*
 * One filter for both the list in chat and the PDF, so they always agree.
 * "pending" with no days given means what pending_qc counts: earlier
 * production days with no Q.C. Final entry (today's are still being made).
 */
export interface SlabFilter { qc?: string; grade?: string; from_day?: string; to_day?: string; shift?: string;
  qc_day?: string; qc_from_day?: string; qc_to_day?: string; design?: string; size?: string;
  dispatch?: string; dispatch_from_day?: string; dispatch_to_day?: string;
  reached?: string[]; not_reached?: string[] }

/* Which stage forms each slab appears on: slab -> form keys. Read fresh per question. */
export const STAGES = ['resin', 'mixer', 'pressing', 'ovenIn', 'ovenOut', 'vacuum', 'trolley', 'calibration', 'qc', 'dispatch'];
function stageMap(): Map<string, Set<string>> {
  const defs: Record<string, any> = rt.global('FORM_DEFS') || {};
  const out = new Map<string, Set<string>>();
  for (const key of STAGES) {
    const d = defs[key]; const t = d && d.tab ? wb.tab(d.tab) : null;
    if (!t) continue;
    const head = (t.rows[0] || []).map((h) => String(h == null ? '' : h).replace(/\s+/g, ' ').trim());
    const cols = head.map((h, i) => (/slab\s*(number|no)/i.test(h) ? i + 1 : 0)).filter(Boolean);
    for (let r = 2; r <= t.rows.length; r++) for (const c of cols)
      for (const tok of String(t.get(r, c) || '').toUpperCase().split(/[\s,;]+/)) {
        if (!tok) continue;
        const set = out.get(tok) || new Set<string>(); set.add(key); out.set(tok, set);
      }
  }
  return out;
}
const span = (what: string, from: string, to: string) =>
  from && to ? (from === to ? what + ' ' + dayLabel(from) : what + ' ' + dayLabel(from) + ' to ' + dayLabel(to)) : from ? what + ' from ' + dayLabel(from) : to ? what + ' up to ' + dayLabel(to) : '';
export function pickSlabs(f: SlabFilter): { slabs: Slab[]; said: string } {
  const today = currentShiftDay();
  const from = f.from_day ? dayOf(f.from_day) : '', to = f.to_day ? dayOf(f.to_day) : '';
  const qcDay = f.qc_day ? dayOf(f.qc_day) : '';
  const qcFrom = qcDay || (f.qc_from_day ? dayOf(f.qc_from_day) : ''), qcTo = qcDay || (f.qc_to_day ? dayOf(f.qc_to_day) : '');
  const dFrom = f.dispatch_from_day ? dayOf(f.dispatch_from_day) : '', dTo = f.dispatch_to_day ? dayOf(f.dispatch_to_day) : '';
  for (const [a, b, what] of [[from, to, 'production days'], [qcFrom, qcTo, 'Q.C. days'], [dFrom, dTo, 'dispatch days']])
    if (a && b && a > b) throw new Error('The ' + what + ' are the wrong way round: ' + a + ' is after ' + b + '.');
  const qc = String(f.qc || (f.grade || qcFrom || qcTo ? 'done' : 'any')).toLowerCase();
  if (!['pending', 'done', 'any'].includes(qc)) throw new Error('"qc" is pending, done or any, not "' + f.qc + '".');
  const grade = String(f.grade || '').toUpperCase();
  const design = String(f.design || '').trim().toLowerCase(), size = String(f.size || '').replace(/\s+/g, '').toLowerCase();
  const dispatch = String(f.dispatch || (dFrom || dTo ? 'done' : 'any')).toLowerCase();
  const shift = f.shift ? (String(f.shift).toLowerCase().startsWith('n') ? 'Night' : 'Day') : '';
  if (!['pending', 'done', 'any'].includes(dispatch)) throw new Error('"dispatch" is pending, done or any, not "' + f.dispatch + '".');
  const reached = (f.reached || []).map(String), notReached = (f.not_reached || []).map(String);
  const noStage = [...reached, ...notReached].filter((k) => !STAGES.includes(k));
  if (noStage.length) throw new Error('There is no stage "' + noStage[0] + '". Stages: ' + STAGES.join(', ') + '.');
  const stages = reached.length || notReached.length ? stageMap() : null;
  const slabs = readSlabs().filter((s) => {
    if (from && s.day < from) return false;
    if (to && s.day > to) return false;
    if (shift && s.shift !== shift) return false;
    if (qc === 'pending' && (s.qc || (!from && !to && s.day >= today))) return false;
    if (qc === 'done' && !s.qc) return false;
    if (qcFrom && (!s.qc || s.qc.day < qcFrom)) return false;
    if (qcTo && (!s.qc || s.qc.day > qcTo)) return false;
    if (grade) {
      if (!s.qc) return false;
      if (grade === 'OTHER' ? !!s.qc.abc : s.qc.grade.toUpperCase() !== grade) return false;
    }
    if (design && !(s.design.toLowerCase().includes(design) || s.designName.toLowerCase().includes(design))) return false;
    if (size && !s.size.replace(/\s+/g, '').toLowerCase().includes(size)) return false;
    if (dispatch === 'done' && !s.dispatch) return false;
    if (dispatch === 'pending' && s.dispatch) return false;
    if (dFrom && (!s.dispatch || !s.dispatch.day || s.dispatch.day < dFrom)) return false;
    if (dTo && (!s.dispatch || !s.dispatch.day || s.dispatch.day > dTo)) return false;
    if (stages) {
      const has = stages.get(s.slab.toUpperCase()) || new Set<string>();
      if (!reached.every((k) => has.has(k))) return false;
      if (notReached.some((k) => has.has(k))) return false;
    }
    return true;
  });
  const said = [
    qc === 'pending' ? 'Q.C. pending' : qc === 'done' ? 'Q.C. done' : '',
    grade ? 'grade ' + grade : '', span('Q.C. on', qcFrom, qcTo).replace(/^Q\.C\. on from/, 'Q.C. from').replace(/^Q\.C\. on up to/, 'Q.C. up to'),
    span('produced', from, to), shift ? shift + ' shift' : '',
    design ? 'design "' + f.design + '"' : '', size ? 'size "' + f.size + '"' : '',
    dispatch === 'done' ? 'dispatched' : dispatch === 'pending' ? 'not dispatched yet' : '',
    span('dispatched on', dFrom, dTo).replace(/^dispatched on from/, 'dispatched from').replace(/^dispatched on up to/, 'dispatched up to'),
    reached.length ? 'reached ' + reached.join(' + ') : '', notReached.length ? 'not yet at ' + notReached.join(' / ') : ''
  ].filter(Boolean).join(', ') || 'All slabs';
  return { slabs, said };
}
const MAX_LISTED = 1500;
/** The same list as text for the chat: day by day, then design and size, every number. */
function slabsText(f: SlabFilter): { text: string; count: number; said: string } {
  const { slabs, said } = pickSlabs(f);
  if (!slabs.length) return { text: said + ': no slabs.', count: 0, said };
  const byDay = new Map<string, Slab[]>();
  for (const s of slabs) byDay.set(s.day, [...(byDay.get(s.day) || []), s]);
  const blocks = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, list]) => {
    const g = new Map<string, string[]>();
    for (const s of list) { const k = s.designName + ' | ' + s.size; g.set(k, [...(g.get(k) || []), s.slab]); }
    return shortDay(d) + ' - ' + list.length + (list.length === 1 ? ' slab' : ' slabs') + '\n' +
      [...g.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, nums]) => k + ' (' + nums.length + '): ' + nums.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ')).join('\n');
  });
  return { text: said + ' - ' + slabs.length + ' slabs\n\n' + blocks.join('\n\n') + '\n\nTotal: ' + slabs.length + ' slabs', count: slabs.length, said };
}
const MAX_IN_CHAT = 300;                  // more than this goes as a PDF, never as a wall of messages

/** How many, for any filter: the totals people actually ask about, no slab numbers. */
function countSlabs(f: SlabFilter) {
  const { slabs, said } = pickSlabs(f);
  const qc = { done: 0, pending: 0, A: 0, B: 0, C: 0, other: 0 };
  let dispatched = 0;
  for (const s of slabs) {
    if (s.qc) { qc.done++; if (s.qc.abc) qc[s.qc.abc]++; else qc.other++; } else qc.pending++;
    if (s.dispatch) dispatched++;
  }
  const byDesign = new Map<string, { slabs: number; dispatched: number; qc_pending: number }>();
  for (const s of slabs) {
    const k = s.designName + ' | ' + s.size, e = byDesign.get(k) || { slabs: 0, dispatched: 0, qc_pending: 0 };
    e.slabs++; if (s.dispatch) e.dispatched++; if (!s.qc) e.qc_pending++;
    byDesign.set(k, e);
  }
  const days = new Map<string, number>();
  for (const s of slabs) days.set(s.day, (days.get(s.day) || 0) + 1);
  return {
    filter: said, slabs: slabs.length, qc, dispatched, not_dispatched: slabs.length - dispatched,
    by_design_and_size: [...byDesign.entries()].sort((a, b) => b[1].slabs - a[1].slabs).slice(0, 40).map(([k, v]) => ({ design_and_size: k, ...v })),
    production_days: days.size,
    ...(days.size <= 62 ? { by_production_day: [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, n]) => ({ day, slabs: n })) } : {}),
    note: 'Counts only. Do not list slab numbers unless the person asks for the numbers.'
  };
}

function listSlabs(f: SlabFilter) {
  const { slabs, said } = pickSlabs(f);
  const byDay = new Map<string, Map<string, string[]>>();
  let shown = 0;
  for (const s of [...slabs].sort((a, b) => a.day.localeCompare(b.day) || a.slab.localeCompare(b.slab, undefined, { numeric: true }))) {
    if (shown >= MAX_LISTED) break;
    const d = byDay.get(s.day) || new Map<string, string[]>();
    const k = s.designName + ' | ' + s.size;
    d.set(k, [...(d.get(k) || []), s.slab]);
    byDay.set(s.day, d);
    shown++;
  }
  return {
    filter: said, count: slabs.length,
    ...(shown < slabs.length ? { note: 'Only the first ' + shown + ' are listed. Offer send_pdf for the full list.' } : {}),
    by_production_day: [...byDay.entries()].map(([day, m]) => ({ day, slabs: [...m.values()].reduce((n, l) => n + l.length, 0),
      groups: [...m.entries()].map(([design_and_size, list]) => ({ design_and_size, slabs: list })) }))
  };
}

/* ----------------------------------------------------------- costing -- */
function costing(dayIn: unknown) {
  const day = dayOf(dayIn);
  const slabs = costDays(new Set([day]));
  const costed = slabs.filter((s) => s.hasFormula);
  const sum = (f: (s: (typeof slabs)[number]) => number) => Math.round(costed.reduce((n, s) => n + f(s), 0) * 10) / 10;
  const formula = sum((s) => s.formula), actual = sum((s) => s.full);
  return {
    production_day: day, slabs: slabs.length, costed: costed.length,
    not_costed_no_formula: slabs.length - costed.length,
    cost_by_formula_rs: Math.round(formula), actual_cost_rs: Math.round(actual),
    over_formula_pct: formula ? Math.round((actual - formula) / formula * 1000) / 10 : null,
    extra_kg: { resin: sum((s) => s.x.RESIN), grit: sum((s) => s.x.GRIT), filler: sum((s) => s.x.FILLER),
      white_paste: sum((s) => s.x.WHITEPASTE), hardener: sum((s) => s.x.HARDENER), silane: sum((s) => s.x.SILANE) },
    note: 'Over +2% against the formula is the plant\'s red line. Extras are kg over the formula; negative = less used.'
  };
}

/* ------------------------------------------------------------- forms -- */
function formHelp(name: unknown) {
  const defs: Record<string, any> = rt.global('FORM_DEFS') || {};
  const all = Object.values(defs).filter((d: any) => d && d.title).sort((a: any, b: any) => (a.no || 0) - (b.no || 0));
  const q = String(name || '').trim().toLowerCase();
  if (!q) return { forms: all.map((d: any) => d.title) };
  const d: any = all.find((x: any) => x.key.toLowerCase() === q || x.title.toLowerCase() === q) ||
    all.find((x: any) => x.title.toLowerCase().includes(q) || x.key.toLowerCase().includes(q));
  if (!d) return { error: 'No form called "' + name + '".', forms: all.map((x: any) => x.title) };
  return {
    form: d.title,
    sections: (d.sections || []).map((s: any) => ({
      title: s.title,
      ...(s.showWhen ? { shown_when: s.showWhen.field + ' = ' + s.showWhen.eq } : {}),
      fields: (s.fields || []).map((f: any) => ({
        label: f.label, type: f.type, ...(f.required ? { required: true } : {}),
        ...(f.showWhen ? { shown_when: f.showWhen.field + ' = ' + f.showWhen.eq } : {}),
        ...(Array.isArray(f.options) ? { options: f.options.length > 25 ? [...f.options.slice(0, 25), '… ' + (f.options.length - 25) + ' more'] : f.options } : {}),
        ...(f.help ? { help: f.help } : {})
      }))
    }))
  };
}

/* -------------------------------------------------- a table as text -- */
/**
 * Any table the reports can read, as lines for a phone chat: every row,
 * exactly as the data has it.
 *
 * A table with more than one naming column (process, then shift, then person)
 * reads far better grouped than as a flat grid: each name once, as a heading,
 * with what belongs under it indented, and its subtotal when the figures add
 * up. The order is the table's own.
 */
function tableText(t: DataTable, title: string, layout?: string): string {
  const cell = (row: (string | number | null)[], i: number) => { const v = fmt(row[i], t.percentColumns.includes(i)); return v === '' ? '-' : v; };
  const values = t.columns.map((_, i) => i).filter((i) => i >= t.labels);
  const grouped = String(layout || '').toLowerCase() !== 'table' && t.labels >= 2 && values.length >= 1 && t.rows.length > 1;
  const head = [title || '', t.scope, t.note || ''];
  const foot = t.rows.length + (t.rows.length === 1 ? ' line' : ' lines') + (t.matched !== t.rows.length ? ' (' + t.matched + ' matched)' : '');
  if (!t.rows.length) return [...head, '', 'Nothing matches.'].filter((l, i) => l !== '' || i > 2).join('\n');
  if (!grouped) {
    const line = (row: (string | number | null)[]) => row.map((_, i) => cell(row, i)).join(' | ');
    return [...head, '', t.columns.join(' | '), ...t.rows.map(line), ...(t.total ? ['', line(t.total)] : []), '', foot].filter((l, i) => l !== '' || i > 2).join('\n');
  }
  const single = values.length === 1;
  const sums = t.additive === true;
  const figures = (row: (string | number | null)[]) => values.map((i) => (single ? '' : t.columns[i] + ' ') + cell(row, i)).join(', ');
  const subtotal = (rows: (string | number | null)[][]) => (sums
    ? values.map((i) => (single ? '' : t.columns[i] + ' ') + fmt(Math.round(rows.reduce((n, r) => n + (typeof r[i] === 'number' ? (r[i] as number) : 0), 0) * 1000) / 1000, t.percentColumns.includes(i))).join(', ') : '');
  const lines: string[] = [];
  /* Depth by depth: the rows that share a name, in the order they first appear. */
  const walk = (rows: (string | number | null)[][], depth: number) => {
    const leaf = depth === t.labels - 1;
    const pad = '  '.repeat(depth);
    if (leaf) { for (const r of rows) lines.push(pad + cell(r, depth) + ': ' + figures(r)); return; }
    const groups = new Map<string, (string | number | null)[][]>();
    for (const r of rows) { const k = cell(r, depth); const g = groups.get(k); if (g) g.push(r); else groups.set(k, [r]); }
    for (const [name, g] of groups) {
      if (depth === 0 && lines.length) lines.push('');
      const sub = subtotal(g);
      lines.push(pad + name + (sub ? ' - ' + sub : ''));
      walk(g, depth + 1);
    }
  };
  walk(t.rows, 0);
  const order = t.columns.slice(0, t.labels).join(' > ') + ' : ' + values.map((i) => t.columns[i]).join(', ');
  const all = sums ? 'Total: ' + subtotal(t.rows) : '';
  return [...head, '(' + order + ')', '', ...lines, '', ...(all ? [all] : []), foot].filter((l, i) => l !== '' || i > 2).join('\n');
}
const TABLE_MAX_LINES = 600, TABLE_MAX_CHARS = 30000;

/* ------------------------------------------------------------- tools -- */
/** One tool: what the model is told (name, description, JSON Schema) and what runs. */
export interface Tool { name: string; description: string; inputSchema: Record<string, any>; run: (args: any) => Promise<string> }
const betaTool = (t: Tool): Tool => t;
const DAY_PROP = { day: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday". Default today.' } } as const;
export const FILTER_PROPS = {
  qc: { type: 'string', enum: ['pending', 'done', 'any'], description: 'pending = no Q.C. Final entry yet; done = has one. Default any (done when a grade or qc_day is given).' },
  grade: { type: 'string', enum: ['A', 'B', 'C', 'A#', 'B#', 'C#', 'Sample', 'E', 'other'], description: 'Final grade; "other" = anything but A, B, C.' },
  from_day: { type: 'string', description: 'First production day: YYYY-MM-DD, "today", "yesterday", "today-7", this_week_start, last_week_start, last_week_end, this_month_start, last_month_start, last_month_end, this_year_start.' },
  to_day: { type: 'string', description: 'Last production day. Same as from_day for a single day.' },
  shift: { type: 'string', enum: ['Day', 'Night'], description: 'Production shift.' },
  qc_day: { type: 'string', description: 'Only slabs that had Q.C. Final on this day.' },
  qc_from_day: { type: 'string', description: 'Q.C. Final done from this day ...' },
  qc_to_day: { type: 'string', description: '... to this day.' },
  dispatch_from_day: { type: 'string', description: 'Dispatched (Dispatch Form entry) from this day ...' },
  dispatch_to_day: { type: 'string', description: '... to this day.' },
  design: { type: 'string', description: 'Part of a design code or name, e.g. "LQ-273" or "carrara".' },
  size: { type: 'string', description: 'Part of a size, e.g. "3600*2080*36".' },
  dispatch: { type: 'string', enum: ['done', 'pending', 'any'], description: 'done = written in the Dispatch Form (gone out in a container); pending = not yet. Default any.' },
  reached: { type: 'array', items: { type: 'string', enum: STAGES }, description: 'Stages the slab HAS an entry for, e.g. ["ovenIn"].' },
  not_reached: { type: 'array', items: { type: 'string', enum: STAGES }, description: 'Stages it has NO entry for yet, e.g. ["ovenOut"]. In the oven now = reached ovenIn, not_reached ovenOut.' }
} as const;

/** The tools this person may use in this chat. */
export function toolsFor(who: Asker): Tool[] {
  const tools: Tool[] = [
    betaTool({
      name: 'slab_status',
      description: 'Everything entered about one slab, form by form (batching, resin, mixer, pressing, oven, calibration, Q.C. Final with grade and defects, dispatch), with times. Use for "where is slab X", "what grade did X get", "was X pressed".',
      inputSchema: { type: 'object', properties: { slab: { type: 'string', description: 'Slab number, e.g. LQ-1234 or A105' } }, required: ['slab'], additionalProperties: false },
      run: async ({ slab }) => json(slabStatus(slab))
    }),
    betaTool({
      name: 'production_day',
      description: 'Slabs produced (batched) on a production day: count, Day/Night split, Q.C. grades so far (A, B, C, other, pending) and counts by design and size.',
      inputSchema: { type: 'object', properties: DAY_PROP, additionalProperties: false },
      run: async ({ day }) => json(production(day))
    }),
    betaTool({
      name: 'qc_day',
      description: 'Slabs that had Q.C. Final (were polished and graded) on a day, per shift, with A / B / C counts and counts by design and size.',
      inputSchema: { type: 'object', properties: DAY_PROP, additionalProperties: false },
      run: async ({ day }) => json(polished(day))
    }),
    betaTool({
      name: 'pending_qc',
      description: 'Slabs produced on earlier days that still have no Q.C. Final entry, by production day.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const p = pending();
        return (await sendList(who, pendingText(p), 'pending Q.C. by production day: ' + p.waiting_for_qc + ' slabs on ' + p.by_production_day.length + ' days')) || json(p);
      }
    }),
    betaTool({
      name: 'count_slabs',
      description: 'HOW MANY slabs, for any filter: design (part of the code or name, as specific as the person said, e.g. "thassos white"), size, production day or range, Q.C. pending or done, grade, Q.C. day, dispatched or not, stages reached or not reached yet (work in progress, e.g. in the oven now). Returns totals with the Q.C. and grade split, dispatched / not dispatched, and a breakdown by design and size. Use this for every "kitne / how many / total" question, including over date ranges.',
      inputSchema: { type: 'object', properties: FILTER_PROPS, additionalProperties: false },
      run: async (f) => json(countSlabs(f))
    }),
    betaTool({
      name: 'list_slabs',
      description: 'The slab NUMBERS themselves. ONLY when the person explicitly asks for slab numbers or a list of slabs ("slab numbers bhejo", "list do"); never for "how many" questions, which are count_slabs. Same filters as count_slabs. Up to 300 numbers are sent into the chat; more than that, offer a PDF.',
      inputSchema: { type: 'object', properties: FILTER_PROPS, additionalProperties: false },
      run: async (f) => {
        if (who.sendText) {
          const t = slabsText(f);
          if (t.count > MAX_IN_CHAT) return json({ count: t.count, filter: t.said, sent_to_chat: false,
            note: 'Too many to send in chat (' + t.count + '). Tell the count and ask whether they want the numbers as a PDF (send_pdf, what = slab_list, same filters). Do not list numbers.' });
          return (await sendList(who, t.text, 'slab numbers (' + t.said + '): ' + t.count + ' slabs')) as string;
        }
        return json(listSlabs(f));
      }
    }),
    betaTool({
      name: 'send_pdf',
      description: 'Make a PDF and send it into this chat. what = "slab_list": the slab numbers for the same filters as list_slabs, date-wise by design and size. Or one of the reports for a day: "polishing" (Q.C. done that day), "production" (A/B/C/pending of a production day), "pending" (all pending Q.C., no day needed)' +
        (who.role === 'admin' && !who.group ? ', "costing" (cost vs formula and extras of a production day)' : '') + '.',
      inputSchema: { type: 'object', properties: {
        what: { type: 'string', enum: ['slab_list', 'polishing', 'production', 'pending', ...(who.role === 'admin' && !who.group ? ['costing'] : [])] },
        day: { type: 'string', description: 'For the reports: YYYY-MM-DD, "today" or "yesterday". Default yesterday.' },
        ...FILTER_PROPS
      }, required: ['what'], additionalProperties: false },
      run: async (a) => {
        if (!who.sendFile) return json({ error: 'Files cannot be sent in this chat.' });
        let b;
        if (a.what === 'slab_list') {
          const { slabs, said } = pickSlabs(a);
          b = slabListPdf(a.qc === 'pending' ? 'Pending Q.C. slab list' : 'Slab list', said, slabs);
        } else {
          const kind = String(a.what) as ReportKind;
          if (!['polishing', 'production', 'pending', 'costing'].includes(kind)) return json({ error: 'Unknown report.' });
          if (kind === 'costing' && !(who.role === 'admin' && !who.group)) return json({ error: 'Costing is for admins, in a private chat.' });
          b = buildReport(kind, a.day ? dayOf(a.day) : addDays(currentShiftDay(), -1));
        }
        const err = await who.sendFile(b.pdf, b.filename, b.caption);
        /* What the PDF itself says it holds, so the line about it carries its figures and not ones from earlier in the chat. */
        return json(err ? { error: 'The PDF could not be sent: ' + err } : { sent: b.filename, holds: b.caption, note: 'The PDF is in the chat now; just say so briefly. If you mention a figure, use the one in "holds".' });
      }
    }),
    betaTool({
      name: 'describe_forms',
      description: 'The forms whose data can be queried, and for one form its columns and the common values in each. Call it before query_form when unsure of a column name or how a value is spelt.',
      inputSchema: { type: 'object', properties: { form: { type: 'string', description: 'Form name, e.g. "Resin", "Pressing", "Bag", "Dispatch". Empty for the list.' } }, additionalProperties: false },
      run: async ({ form }) => json(describeForms(who, form))
    }),
    betaTool({
      name: 'query_form',
      description: 'Answer any question from one form\'s own rows: filter on any column, a date range (production / entry shift days) and shift; group by columns or "@day", "@shift", "@month"; count rows, or sum / avg / min / max a number column; or return the matching rows. E.g. resin used per supplier last week; slabs pressed per mould yesterday; bags received this month; containers dispatched today.',
      inputSchema: { type: 'object', properties: {
        form: { type: 'string', description: 'Form name, e.g. "Resin", "Mixer", "Bag", "Dispatch", "Grade Alerts".' },
        filters: { type: 'array', items: { type: 'object', properties: {
          column: { type: 'string' }, op: { type: 'string', enum: ['eq', 'ne', 'contains', 'not_contains', 'in', 'empty', 'not_empty', 'gt', 'gte', 'lt', 'lte'] },
          value: { description: 'A text or number; a list for "in".' } }, required: ['column'], additionalProperties: false } },
        from_day: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday" (shift days).' },
        to_day: { type: 'string' },
        shift: { type: 'string', enum: ['Day', 'Night'] },
        date_column: { type: 'string', description: 'A date column to use instead of Timestamp, e.g. "PRODUCTION DATE".' },
        group_by: { type: 'array', items: { type: 'string' }, description: 'Columns, or "@day", "@shift", "@month".' },
        measure: { type: 'string', description: 'A number column to add up (or average etc.).' },
        stat: { type: 'string', enum: ['count', 'sum', 'avg', 'min', 'max'] },
        return_rows: { type: 'boolean', description: 'Return the matching rows themselves, for YOU to read (up to 60, newest last). To show a person a list of rows, use send_table instead: it sends all of them.' },
        sort: { type: 'string', enum: ['value_desc', 'value_asc', 'label'], description: 'Order of the groups: by the figure (default, largest first) or by name.' },
        columns: { type: 'array', items: { type: 'string' }, description: 'Which columns to return with return_rows.' },
        limit: { type: 'number' }
      }, required: ['form'], additionalProperties: false },
      run: async (q) => json(queryForm(who, q))
    }),
    betaTool({
      name: 'form_help',
      description: 'How a form in the Slabworks forms app is filled: its sections, fields, which are required, when a section appears, and the allowed options. With no name, lists the forms.',
      inputSchema: { type: 'object', properties: { form: { type: 'string', description: 'Form name, e.g. "Batching" or "Q.C. Final". Leave empty for the list.' } }, additionalProperties: false },
      run: async ({ form }) => json(formHelp(form))
    })
  ];
  const chatKey = who.chatKey || 'user:' + who.username;
  const DATA_HELP = 'data = { source, ...filters, group_by, split_by, ... }. ' +
    'source "slabs": the plant\'s slabs with their Q.C. and dispatch; filters exactly as count_slabs (qc, grade, from_day, to_day, shift, qc_day, qc_from_day, qc_to_day, design, size, dispatch, dispatch_from_day, dispatch_to_day, reached, not_reached); group_by any of [' + Object.keys(SLAB_DIMS).join(', ') + ']; the value is the slab count. ' +
    'source "bags": every grit and filler bag received (Bag Form) with what batching consumed from it, as the dashboard shows it; filters: material (Grit | Filler), supplier, bag (number), state (unused | partial | full | over), from_day / to_day (received; or basis "consumption" = used in those days), and filters: [{ column, op, value }] on [' + Object.keys(BAG_COLS).join(', ') + '] (e.g. used_pct lt 10); group_by any of [material, supplier, state, day, week, month, shift]; the value is the bag count, or "measure" weight | used | left | used_pct with "stat". ' +
    'source = a form name ("Resin", "Bag", "Dispatch" ...): filters exactly as query_form (filters[], from_day, to_day, shift, date_column); group_by columns or "@day", "@week", "@month", "@shift"; value = row count, or "measure" (a number column) with "stat" sum | avg | min | max. ' +
    'source "sql": for anything those do not relate: { source: "sql", sql: one SELECT over the tables data_schema lists, what: what it works out, in plain words }; its leading text columns are the names and its number columns the figures; write days as {today}, {yesterday}, {today-7}, {this_month_start} ... so it stays current. Try the query with sql_query first. ' +
    'split_by: one more dimension across the top (e.g. group_by ["design"], split_by "grade"). rows: true gives the matching rows themselves (columns: [...], sort: "column" or "column desc", top: N). No group_by and no rows = one number. ' +
    'Also: sort "label" | "value_desc" | "value_asc" for groups; top: N; total: false; percent: true (a share-% column); headers: [...] to rename the columns in order. ' +
    'Days: YYYY-MM-DD, or relative: today, yesterday, today-7, this_week_start, last_week_start, last_week_end, this_month_start, last_month_start, last_month_end, this_year_start.';
  tools.push(betaTool({
    name: 'production_line',
    description: 'The plant\'s processes in the order the line runs, exactly as the dashboard\'s "Production line" shows them (which stage follows which, which forms make up a stage), then the other forms. This is what "process", "stage" or "line" means here. Look at it whenever an answer is by process, form or stage, and keep to this order; in a query, JOIN the ready table processes and ORDER BY its step.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => json({ ...lineSummary(), note: 'In sql_query: table processes (step, stage, form, tab, table_name, on_line). "form" is spelt as the App Submission Log spells it.' })
  }));
  tools.push(betaTool({
    name: 'data_schema',
    description: 'Everything that can be queried with sql_query: every form and tab this person may read, in every app (the forms, and where they may, Domestic Marketing, Container Tracker and anything added later), plus the ready tables slabs and bags. With no table: the list. With a table: its columns, their kind, and example values. Always look here before writing a query; never guess a table or column name.',
    inputSchema: { type: 'object', properties: { table: { type: 'string', description: 'A table name from the list, or part of a form\'s name. Empty for the list.' } }, additionalProperties: false },
    run: async ({ table }) => json(dataSchema(who, table))
  }));
  tools.push(betaTool({
    name: 'sql_query',
    description: 'Answer ANY question the other tools do not: relate any tables to each other, in any way, with one read-only SQLite SELECT (joins, GROUP BY, subqueries, WITH, window functions). Tables and columns come from data_schema. Rules of this data: text compares without regard to case; every table that has a timestamp also has _day (the shift day, YYYY-MM-DD; a night belongs to the day it started) and _shift (Day / Night): filter days on _day; dates are text YYYY-MM-DD HH:MM:SS; write days as {today}, {yesterday}, {today-7}, {this_month_start}, {last_month_start}, {last_month_end}; for slab and bag questions use the ready tables slabs and bags, which already apply the plant\'s rules. Give each result column a clear name with AS. Returns up to 100 rows for you to read, and how many there are in all; to give the person a long result use send_table or make_report with data { source: "sql", sql, what }. If a join comes back empty or far from what each table alone suggests, look at the join columns\' values in both tables (they may be written differently) and fix the query before answering.',
    inputSchema: { type: 'object', properties: {
      sql: { type: 'string', description: 'One SELECT (or WITH ... SELECT).' },
      what: { type: 'string', description: 'What it works out, in plain words.' }
    }, required: ['sql'], additionalProperties: false },
    run: async ({ sql, what }) => {
      const r = await runSql(who, sql, 100);
      return json({ ...(what ? { what } : {}), read_from: r.tables, columns: r.columns, rows: r.rows, rows_in_all: r.total,
        ...(r.total > r.rows.length ? { note: 'Only the first ' + r.rows.length + ' are here. Add GROUP BY / LIMIT, or give the person all of them with send_table or make_report (source "sql").' } : {}),
        ...(r.total === 0 ? { check: 'No rows. If a join is involved, compare the join columns\' values in both tables before saying there is nothing.' } : {}) });
    }
  }));
  tools.push(betaTool({
    name: 'bags',
    description: 'Grit and filler bags and their consumption: each bag received (Bag Form) joined to what batching has drawn from it, exactly as the dashboard\'s Material > Bags page. Returns how many bags, their kilos received / consumed / left, and the split by material and state (unused, partially consumed, fully consumed = empty, extra consumed = more drawn than it weighed). Use for "kitne bags khali ho chuke" (state full), "kitne bags 10% se kam consume hue" (filters: used_pct lt 10), "bag 7004 ka kitna use hua" (bag: "7004"). Counts and totals only: for the bags themselves as a list use send_table (source "bags", rows: true), or make_report for a file. NEVER work this out with one query_form call per bag.',
    inputSchema: { type: 'object', properties: {
      material: { type: 'string', enum: ['Grit', 'Filler'] }, supplier: { type: 'string', description: 'Supplier code, e.g. QG1CV.' }, bag: { type: 'string', description: 'One bag number.' },
      state: { type: 'array', items: { type: 'string', enum: ['unused', 'partial', 'full', 'over'] } },
      from_day: { type: 'string', description: 'Received from this day (or used from, with basis "consumption").' }, to_day: { type: 'string' },
      basis: { type: 'string', enum: ['arrival', 'consumption'] },
      filters: { type: 'array', description: 'On weight, used, left (kg), used_pct, entries: [{ column, op: lt|lte|gt|gte|eq, value }].', items: { type: 'object' } }
    }, additionalProperties: false },
    run: async (a) => {
      const base: DataSpec = { ...a, source: 'bags' };
      const split = await readTable(who, { ...base, group_by: ['material'], split_by: 'state' });
      const kg = (measure: string) => readTable(who, { ...base, group_by: ['material'], measure, stat: 'sum' });
      const w = await kg('weight'), u = await kg('used'), l = await kg('left');
      const rows = (t: DataTable) => [...t.rows, ...(t.total ? [t.total] : [])].map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i]])));
      const few = split.matched > 0 && split.matched <= 12 ? await readTable(who, { ...base, rows: true }) : null;
      return json({ covers: split.scope, bags: split.matched, ...(split.note ? { note: split.note } : {}),
        bags_by_material_and_state: rows(split), received_kg: rows(w), consumed_kg: rows(u), difference_kg: rows(l),
        ...(few ? { the_bags: rows({ ...few, total: undefined }) } : { hint: 'For the bags themselves, call send_table with source "bags", rows: true and the same filters.' }) });
    }
  }));
  tools.push(betaTool({
    name: 'send_table',
    description: 'Send a table or a full list into this chat as text, straight from the data: every row, however many, never retyped by you. When the person wants it "X wise, then Y wise, then who / how many" give the name columns in exactly that order: it is then shown grouped, X as headings, Y under each, with subtotals (with source "sql" set total: true when the figures add up, and ORDER BY the first column\'s natural order: for processes, forms or stages that is processes.step, never the alphabet). Use it WHENEVER the person wants a list of rows or more than about ten lines of figures in the chat (all bags with their consumption, every row of a form, a day-by-day table). Too long for a chat (over ' + TABLE_MAX_LINES + ' lines), it goes as a PDF instead. ' + DATA_HELP,
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', description: 'A short heading for the list. No figures.' },
      data: { type: 'object', description: 'What to read: see the tool description.' },
      layout: { type: 'string', enum: ['grouped', 'table'], description: 'grouped (default when there are two or more name columns): each name once as a heading with what belongs to it underneath, in the order of the columns (e.g. process, then shift, then person) and with subtotals. table: one flat line per row.' }
    }, required: ['data'], additionalProperties: false },
    run: async ({ title, data, layout }) => {
      if (!data || typeof data !== 'object') return json({ error: 'Give "data": { source, ... }.' });
      const t = await readTable(who, data as DataSpec);
      const heading = String(title || '').trim().slice(0, 120);
      const text = tableText(t, heading, layout);
      if (who.sendText && t.rows.length <= TABLE_MAX_LINES && text.length <= TABLE_MAX_CHARS) {
        const sent = await sendList(who, text, (heading || 'table') + ' (' + t.scope + '): ' + t.rows.length + ' lines');
        return sent as string;
      }
      if (!who.sendFile) return json({ lines: t.rows.length, sent_to_chat: false, note: 'Too long to send here.' });
      const b = await buildCustom(who, { title: heading || 'List', orientation: t.columns.length > 6 ? 'landscape' : 'portrait', blocks: [{ type: 'table', data }] }, chatKey);
      const err = await who.sendFile(b.file, b.filename, b.caption);
      if (err) return json({ error: 'The list could not be sent: ' + err });
      (who.sent = who.sent || []).push('a PDF of ' + t.rows.length + ' lines (' + t.scope + ')');
      return json({ sent_as_pdf: b.filename, lines: t.rows.length, covers: t.scope, note: 'Too long for chat messages, so it is in the chat as a PDF. Say so in one line; do not retype any of it.' });
    }
  }));
  tools.push(betaTool({
    name: 'make_report',
    description: 'Make a custom report file (PDF, or Excel) and send it into this chat: any mix of tables, charts, big figures, headings, text and pictures, with the person\'s own title, column headers, colours, fonts and logo. YOU NEVER TYPE A NUMBER: each table, chart and figure carries "data" saying what to read, and the server reads it when the file is made. ' +
      DATA_HELP + ' Relative days keep a report current when it is made again. ' +
      'Returns what each block covered. On an error, fix the spec and call again. To change a report already made, send the whole spec again with the change.',
    inputSchema: { type: 'object', properties: {
      saved: { type: 'string', description: 'Instead of a spec: the name of a report saved with my_reports, made again with fresh data.' },
      title: { type: 'string' },
      subtitle: { type: 'string', description: 'A line under the title. No typed figures; may use {today}, {yesterday}, {last_month_start} ... or a {name} from values.' },
      format: { type: 'string', enum: ['pdf', 'excel'], description: 'Default pdf. Excel holds the tables and figures (a chart\'s numbers as a table).' },
      orientation: { type: 'string', enum: ['portrait', 'landscape'], description: 'landscape for wide tables.' },
      page: { type: 'string', enum: ['a4', 'a3', 'letter'] },
      theme: { type: 'object', description: 'The look. All optional.', properties: {
        preset: { type: 'string', enum: PRESET_NAMES },
        accent: { type: 'string', description: 'Main colour (header band, table headers, bars): hex like #1f5fa8 or a name (navy, teal, maroon, gold ...).' },
        header_text: { type: 'string' }, text: { type: 'string' }, heading: { type: 'string' }, background: { type: 'string', description: 'Page colour.' },
        zebra: { type: 'string', description: 'Alternate row colour, or "none".' }, grid: { type: 'string' },
        palette: { type: 'array', items: { type: 'string' }, description: 'Chart colours, in order.' },
        font: { type: 'string', enum: fontNames() }, title_font: { type: 'string', enum: fontNames() },
        font_size: { type: 'string', enum: ['small', 'normal', 'large', 'xlarge'] }, title_size: { type: 'number' },
        table_style: { type: 'string', enum: ['grid', 'striped', 'plain'] }, title_align: { type: 'string', enum: ['left', 'center'] },
        header_style: { type: 'string', enum: ['bar', 'band', 'plain'], description: 'band = a full colour band behind the title.' }
      } },
      logo: { type: 'string', description: '"company" for the company logo, or a picture the person sent in this chat: "1" = the newest, "2" the one before.' },
      logo_position: { type: 'string', enum: ['left', 'right'] },
      header_right: { type: 'string', description: 'Small text at the top right. Default "Levanto Quartz"; "" for none.' },
      footer: { type: 'string', description: 'Extra footer text.' },
      values: { type: 'object', description: 'Named single figures for use in text as {name}: name -> data (no group_by). Add "percent_of": data to get a percentage of another figure.' },
      blocks: { type: 'array', description: 'The report, top to bottom.', items: { type: 'object', properties: {
        type: { type: 'string', enum: ['heading', 'text', 'kpis', 'table', 'chart', 'image', 'page_break'] },
        text: { type: 'string', description: 'heading / text. A text block may NOT contain typed digits: write {name} from values.' },
        title: { type: 'string', description: 'table / chart: its own heading.' },
        data: { type: 'object', description: 'table / chart: what to read (see the tool description). Also: sort "label" | "value_desc" | "value_asc"; top: N; total: false to drop the total row; percent: true to add a share-% column; headers: [...] to rename the columns in order.' },
        kind: { type: 'string', enum: CHART_KINDS, description: 'chart: bar, hbar (many long names), stacked (with split_by), line (over time), pie, donut (one set of figures).' },
        show_values: { type: 'boolean' }, height: { type: 'number' },
        items: { type: 'array', description: 'kpis: [{ label, data, percent_of?, color? }] - each a single figure read from data.', items: { type: 'object' } },
        highlight: { type: 'array', description: 'table: colour cells by rule: [{ column, op: gt|gte|lt|lte|eq|ne|contains, value, color?, fill? }].', items: { type: 'object' } },
        image: { type: 'string', description: 'image: "company", or "1" (newest picture sent in this chat), "2" ...' },
        width: { type: 'number', description: 'image: share of the page width, 0.1 to 1.' },
        align: { type: 'string', enum: ['left', 'center', 'right'] }, caption: { type: 'string' },
        color: { type: 'string' }, bold: { type: 'boolean' }, italic: { type: 'boolean' }, size: { type: 'number' }
      }, required: ['type'] } }
    }, additionalProperties: false },
    run: async (a) => {
      if (!who.sendFile) return json({ error: 'Files cannot be sent in this chat.' });
      const spec = a && a.saved ? findSaved(who, a.saved) : a;
      const b = await buildCustom(who, spec, chatKey);
      const err = await who.sendFile(b.file, b.filename, b.caption);
      if (err) return json({ error: 'The report was made but could not be sent: ' + err });
      rememberLast(chatKey, b.spec);
      (who.sent = who.sent || []).push('report "' + b.spec.title + '" (' + b.filename + ')');
      who.keep = '[The spec of the report just sent, to change and send again with make_report: ' + JSON.stringify({ ...b.spec, images: undefined }) + ']';
      return json({ sent: b.filename, covered: b.summary, note: 'The file is in the chat. Say so in one short line with what it covers; do not restate its figures.' });
    }
  }));
  tools.push(betaTool({
    name: 'my_reports',
    description: 'This person\'s saved report layouts. save: keep the report last made in this chat under a name, to ask for it again later with fresh data (make_report with saved = name). list: what they have saved. delete: remove one.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['save', 'list', 'delete'] }, name: { type: 'string' } }, required: ['action'], additionalProperties: false },
    run: async ({ action, name }) => {
      if (action === 'save') return json(await saveReport(who, chatKey, name));
      if (action === 'delete') return json(await deleteSaved(who, name));
      return json({ saved: savedNames(who) });
    }
  }));
  if (fullAccess(who)) {
    tools.push(betaTool({
      name: 'schedule_report',
      description: 'Put a report on a clock: it is made fresh and sent on Telegram to the chosen people at the time given (India time). Make the report in this chat first (make_report) so the person has seen it; then schedule it. Use relative days in the report (yesterday, last_month_start ...) so each sending covers the right period.',
      inputSchema: { type: 'object', properties: {
        name: { type: 'string', description: 'A short name for this schedule.' },
        report: { type: 'string', description: '"last" (the report last made in this chat, the default) or the name of one saved with my_reports.' },
        to: { type: 'array', items: { type: 'string' }, description: 'Who receives it: names or usernames, "me", or a role: "admins", "supervisors", "operators", "everyone".' },
        time: { type: 'string', description: 'HH:MM, 24-hour, India time.' },
        repeat: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
        weekdays: { type: 'array', items: { type: 'string' }, description: 'For weekly: e.g. ["monday", "thursday"].' },
        month_day: { type: 'string', description: 'For monthly: 1 to 31, or "last".' }
      }, required: ['name', 'to', 'time'], additionalProperties: false },
      run: async (a) => json(await addSchedule(who, chatKey, a))
    }));
    tools.push(betaTool({
      name: 'scheduled_reports',
      description: 'The reports on a clock. action list: all of them, with who gets each, when, and how the last sending went. pause / resume / remove one; send_now: make and send one now; change: new recipients (to), time, repeat, weekdays, month_day or name.',
      inputSchema: { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'pause', 'resume', 'remove', 'send_now', 'change'] },
        which: { type: 'string', description: 'The schedule\'s name.' },
        to: { type: 'array', items: { type: 'string' } }, time: { type: 'string' }, repeat: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
        weekdays: { type: 'array', items: { type: 'string' } }, month_day: { type: 'string' }, name: { type: 'string', description: 'A new name.' }
      }, required: ['action'], additionalProperties: false },
      run: async (a) => (a.action === 'list' ? json({ scheduled: schedules().map(publicSchedule) }) : json(await updateSchedule(who, a)))
    }));
  }
  if (fullAccess(who)) {
    tools.push(betaTool({
      name: 'change_log',
      description: 'The admin panel\'s change log, newest first: who added or changed users, settings, masters, raw data, imports and backups, and when. Filters: days, who did it, action (e.g. "user", "import", "data.edit").',
      inputSchema: { type: 'object', properties: { from_day: { type: 'string' }, to_day: { type: 'string' }, actor: { type: 'string', description: 'Username' },
        action: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false },
      run: async (a) => json(await changeLog(a))
    }));
  }
  /* Money: admins only, and never in a group, where everyone reads the answer. */
  if (who.role === 'admin' && !who.group) {
    tools.push(betaTool({
      name: 'costing_day',
      description: 'Cost of a production day: cost by formula against actual production cost (Rs), % over the formula, and extra kg of resin, grit, filler, white paste, hardener and silane.',
      inputSchema: { type: 'object', properties: DAY_PROP, additionalProperties: false },
      run: async ({ day }) => json(costing(day))
    }));
  }
  return tools;
}

/** Shown to the model so it can say what it cannot do here, rather than guess. */
export function limitsFor(who: Asker): string {
  if (fullAccess(who)) return 'Full access: every tab, the users list and the change log may be read; only passwords, codes, tokens and keys are never shared. Reports can be scheduled from this chat.';
  const never = ' Recurring reports cannot be set up in this chat; any report can be made now.';
  if (who.role === 'admin' && !who.group) return 'Domestic Marketing and Container Tracker data can be read here (data_schema lists it).' + never;
  return (who.group ? 'Group chat: costing, money, the users list and the other apps\' data are not available here.' : 'Costing figures and the other apps\' data (Marketing, Container Tracker) are for admins only.') + never;
}

/* -------------------------------------------------------- change log -- */
/** A value shaped like a bot token or an API key: a secret wherever it turns up. Shared with the Claude connector. */
export const SECRETISH = /\b\d{6,}:[A-Za-z0-9_-]{30,}\b|\bsk-[A-Za-z0-9_-]{16,}|\bEAA[A-Za-z0-9]{20,}/;
/** The admin panel's change log (who changed users, settings, data, imports). Super admin only. */
async function changeLog(a: { from_day?: string; to_day?: string; actor?: string; action?: string; limit?: number }) {
  const where: string[] = [], args: unknown[] = [];
  if (a.from_day) { args.push(dayOf(a.from_day)); where.push('at >= ($' + args.length + "::date - interval '0 hours')"); }
  if (a.to_day) { args.push(dayOf(a.to_day)); where.push('at < ($' + args.length + "::date + interval '1 day')"); }
  if (a.actor) { args.push(String(a.actor).toLowerCase()); where.push('lower(actor) = $' + args.length); }
  if (a.action) { args.push('%' + String(a.action).toLowerCase() + '%'); where.push('lower(action) like $' + args.length); }
  args.push(Math.max(1, Math.min(60, Number(a.limit) || 30)));
  const r = await pool.query('SELECT at, actor, action, tab, row_no, old_val, new_val, detail FROM audit_log' +
    (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY id DESC LIMIT $' + args.length, args);
  /* Cell edits on the users tab can hold a typed password or a hash; anything
     shaped like a bot token or an API key is a secret wherever it turns up. */
  const usersTab = String((rt.global('FORMS_CFG') || {}).USERS_TAB || 'App Users').toLowerCase();
  const secretish = new RegExp(SECRETISH.source, 'g');
  /* Which accounts hold wider rights is not said in a chat, to anyone. */
  const plain = (v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !/^super/i.test(k)).map(([k, x]) => [k, plain(x)])) : v);
  const clip = (v: unknown) => {
    const t = (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(plain(v))).replace(secretish, '(hidden)');
    return t.length > 300 ? t.slice(0, 300) + '…' : t;
  };
  return { entries: r.rows.map((x: any) => ({ at: when(new Date(x.at)), who: x.actor, action: x.action,
    ...(x.tab ? { tab: x.tab, row: x.row_no } : {}),
    ...(x.old_val || x.new_val ? (String(x.tab || '').toLowerCase() === usersTab ? { values: '(hidden: users tab)' } : { old: clip(x.old_val), new: clip(x.new_val) }) : {}),
    ...(x.detail ? { detail: clip(x.detail) } : {}) })) };
}

