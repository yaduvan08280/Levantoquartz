/**
 * What the assistant can look up. Read-only, every one: the assistant answers
 * questions about the plant, it never changes a record.
 *
 * Each tool returns compact JSON. Dates are the plant's shift days (Day
 * 08:00–20:00, Night 20:00–08:00 belonging to the day it started), as in the
 * reports. Who may use which tool is decided here, from the asker's role and
 * whether the chat is a group (anyone in it reads the answer).
 */
import { rt, wb } from '../app.js';
import { readSlabs, currentShiftDay, addDays, toDate, type Slab } from '../reports/data.js';
import { costDays } from '../reports/costing.js';
import { formatDate } from '../store/values.js';

export interface Asker { username: string; display: string; role: string; group: boolean }

const MAX_ROWS = 60;
const when = (d: Date | null) => (d ? formatDate(d, 'dd MMM yyyy HH:mm') : null);
const isDay = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
/** "yesterday", "today", "2026-12-21" -> a shift day. */
function dayOf(v: unknown): string {
  const s = String(v || '').trim().toLowerCase();
  const today = currentShiftDay();
  if (!s || s === 'today') return today;
  if (s === 'yesterday') return addDays(today, -1);
  if (isDay(s)) return s;
  throw new Error('Give the day as YYYY-MM-DD, "today" or "yesterday".');
}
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
  const days = groupCount(waiting, (s) => s.day).sort((a, b) => a.k.localeCompare(b.k));
  return { waiting_for_qc: waiting.length, by_production_day: days.map((x) => ({ day: x.k, slabs: x.n })) };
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

/* ------------------------------------------------------------- tools -- */
/** One tool: what the model is told (name, description, JSON Schema) and what runs. */
export interface Tool { name: string; description: string; inputSchema: Record<string, any>; run: (args: any) => Promise<string> }
const betaTool = (t: Tool): Tool => t;
const DAY_PROP = { day: { type: 'string', description: 'YYYY-MM-DD, "today" or "yesterday". Default today.' } } as const;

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
      run: async () => json(pending())
    }),
    betaTool({
      name: 'form_help',
      description: 'How a form in the Slabworks forms app is filled: its sections, fields, which are required, when a section appears, and the allowed options. With no name, lists the forms.',
      inputSchema: { type: 'object', properties: { form: { type: 'string', description: 'Form name, e.g. "Batching" or "Q.C. Final". Leave empty for the list.' } }, additionalProperties: false },
      run: async ({ form }) => json(formHelp(form))
    })
  ];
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
  if (who.role === 'admin' && !who.group) return '';
  return who.group ? 'Costing figures are not available in group chats.' : 'Costing figures are for admins only.';
}

