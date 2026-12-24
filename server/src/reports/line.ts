/**
 * The production line as the plant runs it: which stage comes after which, and
 * which forms make up each stage. The same line the dashboard draws on its
 * first page ("Production line"), read from the same settings (the dashboard's
 * Configure page keeps them in the _DashboardConfig tab): stages hidden or
 * marked a side loop there are off the line, Oven In and Oven Out are one
 * stage, the names are the short ones, and the order is the one pinned there,
 * or else the tabs left to right.
 *
 * Forms that are not a stage a slab passes through (bags, formulas, summaries,
 * grade reports, containers ...) follow the line, in the forms app's own order.
 */
import { rt, wb } from '../app.js';

export interface Process {
  /** 1, 2, 3 ... along the line, then on through the other forms. */
  step: number;
  /** The stage's name as the plant says it: "Oven", "Q.C.". For a form off the line, its own title. */
  stage: string;
  /** The form's title, as the submission log writes it, and its tab. */
  form: string; tab: string; key: string;
  onLine: boolean;
}

/* The forms a slab passes through, in the forms app's keys. */
const STAGE_KEYS = ['batching', 'resin', 'mixer', 'pressing', 'ovenIn', 'ovenOut', 'vacuum', 'trolley', 'calibration', 'qc', 'dispatch'];
const tabKey = (name: string) => String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

interface LineConfig { roles?: Record<string, string>; optional?: string[]; hidden?: string[]; groups?: Record<string, string[]>; names?: Record<string, string>; stageOrder?: string[] }
function config(): LineConfig {
  /* The dashboard's own reader, when its logic is loaded: saved settings over its defaults. */
  try { if (rt.has('readConfig_')) { const c = rt.call('readConfig_', []); if (c && typeof c === 'object') return c as LineConfig; } } catch { /* fall through */ }
  try { const t = wb.tab('_DashboardConfig'); const raw = t ? String(t.get(1, 1) || '') : ''; if (raw) return JSON.parse(raw); } catch { /* fall through */ }
  return { groups: { oven: ['oven_in_form', 'oven_out_form'] }, names: { oven: 'Oven' } };
}
const prettify = (id: string) => id.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

export function productionLine(): Process[] {
  const defs: Record<string, any> = rt.global('FORM_DEFS') || {};
  const cfg = config();
  const off = new Set([...(cfg.optional || []), ...(cfg.hidden || []), ...Object.entries(cfg.roles || {}).filter(([, r]) => r === 'ignore' || r === 'registry').map(([k]) => k)]);
  const names = cfg.names || {};
  interface Member { key: string; title: string; tab: string; index: number }
  const members: Member[] = [];
  for (const key of STAGE_KEYS) {
    const d = defs[key];
    const t = d && d.tab ? wb.tab(d.tab) : null;
    if (t) members.push({ key, title: String(d.title || d.tab), tab: t.name, index: t.position });
  }
  const byTabKey = new Map(members.map((m) => [tabKey(m.tab), m]));
  const stages: { id: string; label: string; members: Member[]; index: number }[] = [];
  const grouped = new Set<string>();
  for (const [gid, keys] of Object.entries(cfg.groups || {})) {
    if (keys.some((k) => (cfg.optional || []).includes(k))) continue;
    const mem = keys.map((k) => byTabKey.get(k)).filter((m): m is Member => !!m && !off.has(tabKey(m.tab)));
    keys.forEach((k) => grouped.add(k));
    if (mem.length) stages.push({ id: gid, label: names[gid] || prettify(gid), members: mem, index: Math.min(...mem.map((m) => m.index)) });
  }
  for (const m of members) {
    const k = tabKey(m.tab);
    if (grouped.has(k) || off.has(k)) continue;
    stages.push({ id: k, label: names[k] || m.title.replace(/\s+form$/i, ''), members: [m], index: m.index });
  }
  stages.sort((a, b) => a.index - b.index);
  if (cfg.stageOrder && cfg.stageOrder.length) {
    const pos = new Map(cfg.stageOrder.map((id, i) => [id, i]));
    stages.sort((a, b) => (pos.get(a.id) ?? 999) - (pos.get(b.id) ?? 999) || a.index - b.index);
  }
  const out: Process[] = [];
  const used = new Set<string>();
  let step = 0;
  for (const s of stages) {
    step++;
    for (const m of s.members.sort((a, b) => a.index - b.index)) { out.push({ step, stage: s.label, form: m.title, tab: m.tab, key: m.key, onLine: true }); used.add(m.key); }
  }
  /* Everything else there is a form for, after the line. */
  const rest = (Object.values(defs) as any[]).filter((d) => d && d.tab && d.key && !used.has(d.key)).sort((a, b) => (a.no || 0) - (b.no || 0));
  const seenTab = new Set(out.map((p) => p.tab));
  for (const d of rest) {
    const title = String(d.title || d.tab);
    if (seenTab.has(String(d.tab)) && out.some((p) => p.form === title)) continue;
    step++;
    out.push({ step, stage: title.replace(/\s+form$/i, ''), form: title, tab: String(d.tab), key: String(d.key), onLine: false });
  }
  return out;
}
/** The line in a few words, for the chatbot: "1 Batching, 2 Mixer, 3 Resin ...". */
export function lineSummary(): { line: { step: number; stage: string; forms: string[] }[]; other_forms: string[] } {
  const all = productionLine();
  const line: { step: number; stage: string; forms: string[] }[] = [];
  for (const p of all.filter((x) => x.onLine)) { const l = line.find((x) => x.step === p.step); if (l) l.forms.push(p.form); else line.push({ step: p.step, stage: p.stage, forms: [p.form] }); }
  return { line, other_forms: all.filter((x) => !x.onLine).map((x) => x.form) };
}
