/**
 * The four Telegram reports, each built as a PDF.
 *
 *   polishing   a day's Q.C. (the slabs polished that day, however old), per
 *               shift, by design and size, with A / B / C and the day's mix
 *   production  one production day once 90% of its slabs have Q.C.: A / B / C
 *               and what is still pending, by design and size
 *   pending     every production day with slabs still waiting for Q.C., then
 *               the same again by design and size
 *   costing     a production day per shift, by design and size: what the
 *               formula says it should have cost, what it did, and the extra
 *               resin, grit and filler (negative when less went in)
 */
import { jsPDF } from 'jspdf';
import { applyPlugin } from 'jspdf-autotable';
import { readSlabs, currentShiftDay, type Slab, type Shift } from './data.js';
import { costDays } from './costing.js';

applyPlugin(jsPDF as any);

export type ReportKind = 'polishing' | 'production' | 'pending' | 'costing';
export interface Built { kind: ReportKind; day: string; filename: string; caption: string; pdf: Buffer }

export const REPORT_TITLES: Record<ReportKind, string> = {
  polishing: 'Day-wise Polishing Report',
  production: 'Production Report',
  pending: 'Raw Slabs Pending Q.C.',
  costing: 'Costing & Extras Report'
};
/** Over +2% against the formula is red; up to +2% (or under) is green. */
export const COST_TOLERANCE_PCT = 2;

/* ---------------------------------------------------------------- format -- */
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function dayLabel(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return d + ' ' + MON[m - 1] + ' ' + y + ' (' + DOW[new Date(y, m - 1, d).getDay()] + ')';
}
const n0 = (n: number) => Math.round(n).toLocaleString('en-IN');
const rs = (n: number) => 'Rs ' + Math.round(n).toLocaleString('en-IN');
const pct = (part: number, whole: number) => whole ? (part / whole * 100).toFixed(1) + '%' : '-';
const signed = (n: number, dp = 1) => (Math.abs(n) < 0.05 ? '0.0' : (n > 0 ? '+' : '') + n.toFixed(dp));
const SHIFT_HOURS: Record<Shift, string> = { Day: '08:00 - 20:00', Night: '20:00 - 08:00' };

/* ------------------------------------------------------------------ pdf -- */
const INK: [number, number, number] = [34, 31, 26];
const SOFT: [number, number, number] = [110, 104, 92];
const GREEN: [number, number, number] = [47, 125, 72];
const RED: [number, number, number] = [192, 57, 43];

function newDoc(title: string, sub: string[], landscape = false): jsPDF {
  const doc = new jsPDF({ unit: 'pt', format: 'a4', orientation: landscape ? 'landscape' : 'portrait' });
  const w = doc.internal.pageSize.getWidth();
  doc.setFillColor(...INK); doc.rect(0, 0, w, 6, 'F');
  doc.setFont('helvetica', 'bold'); doc.setFontSize(17); doc.setTextColor(...INK);
  doc.text(title, 36, 40);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(...SOFT);
  sub.forEach((line, i) => doc.text(line, 36, 58 + i * 13));
  const now = new Date();
  doc.text('Levanto Quartz - made ' + now.getDate() + ' ' + MON[now.getMonth()] + ' ' + now.getFullYear() + ', ' +
    String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'), w - 36, 40, { align: 'right' });
  (doc as any).__y = 58 + sub.length * 13 + 8;
  return doc;
}
function heading(doc: jsPDF, text: string, note?: string): void {
  let y = (doc as any).__y + 10;
  if (y > doc.internal.pageSize.getHeight() - 90) { doc.addPage(); y = 44; }
  doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.setTextColor(...INK);
  doc.text(text, 36, y);
  if (note) { doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...SOFT); doc.text(note, 36, y + 13); y += 13; }
  (doc as any).__y = y + 6;
}
function line(doc: jsPDF, text: string, bold = false): void {
  const y = (doc as any).__y + 12;
  doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(10); doc.setTextColor(...INK);
  doc.text(text, 36, y);
  (doc as any).__y = y + 2;
}
type Row = (string | { content: string; styles?: any })[];
function table(doc: jsPDF, head: string[], body: Row[], opts: { right?: number[]; totals?: Row; widths?: Record<number, number> } = {}): void {
  const colStyles: any = {};
  for (const i of opts.right || []) colStyles[i] = { halign: 'right' };
  for (const [i, w] of Object.entries(opts.widths || {})) colStyles[i] = { ...(colStyles[i] || {}), cellWidth: w };
  (doc as any).autoTable({
    startY: (doc as any).__y + 2, head: [head], body, foot: opts.totals ? [opts.totals] : undefined, showFoot: 'lastPage',
    margin: { left: 36, right: 36 }, theme: 'grid',
    styles: { font: 'helvetica', fontSize: 9, cellPadding: 4, textColor: INK, lineColor: [221, 216, 204], lineWidth: 0.4 },
    headStyles: { fillColor: INK, textColor: [246, 242, 231], fontStyle: 'bold', halign: 'left' },
    footStyles: { fillColor: [240, 236, 226], textColor: INK, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [250, 248, 242] },
    columnStyles: colStyles,
    didParseCell: (d: any) => { if ((opts.right || []).includes(d.column.index) && d.section !== 'body') d.cell.styles.halign = 'right'; }
  });
  (doc as any).__y = (doc as any).lastAutoTable.finalY + 6;
}
const out = (doc: jsPDF) => Buffer.from(doc.output('arraybuffer'));

/* --------------------------------------------------------------- groups -- */
interface Abc { A: number; B: number; C: number }
function groupBy<T>(items: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of items) { const k = key(x); const l = m.get(k); if (l) l.push(x); else m.set(k, [x]); }
  return m;
}
const byDesign = (a: { designName: string; size: string }, b: { designName: string; size: string }) =>
  a.designName.localeCompare(b.designName) || a.size.localeCompare(b.size);
function abc(list: Slab[]): Abc {
  const o = { A: 0, B: 0, C: 0 };
  for (const s of list) if (s.qc && s.qc.abc) o[s.qc.abc]++;
  return o;
}
const NOT_COUNTED = 'Only grades A, B and C are counted; A#, B#, C#, Sample, E and Repolish Required are left out.';

/* ------------------------------------------------------------ polishing -- */
export function polishingReport(day: string, slabs = readSlabs()): Built {
  const done = slabs.filter((s) => s.qc && s.qc.day === day);
  const doc = newDoc(REPORT_TITLES.polishing, ['Slabs that had their Q.C. on ' + dayLabel(day) + ', whatever day they were produced.', NOT_COUNTED]);
  const all: Abc = { A: 0, B: 0, C: 0 };
  for (const shift of ['Day', 'Night'] as Shift[]) {
    const inShift = done.filter((s) => s.qc!.shift === shift);
    heading(doc, shift + ' shift - ' + dayLabel(day), SHIFT_HOURS[shift]);
    const rows = [...groupBy(inShift, (s) => s.designName + '\u0000' + s.size).values()]
      .map((l) => ({ designName: l[0].designName, size: l[0].size, ...abc(l) }))
      .filter((r) => r.A + r.B + r.C > 0).sort(byDesign);
    const t = abc(inShift);
    all.A += t.A; all.B += t.B; all.C += t.C;
    if (!rows.length) { line(doc, 'No slabs graded A, B or C in this shift.'); continue; }
    table(doc, ['Design name', 'Size', 'Total A', 'Total B', 'Total C', 'Total'],
      rows.map((r) => [r.designName, r.size, n0(r.A), n0(r.B), n0(r.C), n0(r.A + r.B + r.C)]),
      { right: [2, 3, 4, 5], totals: ['Shift total', '', n0(t.A), n0(t.B), n0(t.C), n0(t.A + t.B + t.C)] });
  }
  const tot = all.A + all.B + all.C;
  heading(doc, 'Both shifts - ' + dayLabel(day));
  table(doc, ['', 'A', 'B', 'C', 'Total'], [
    ['Slabs', n0(all.A), n0(all.B), n0(all.C), n0(tot)],
    ['Share of 100%', pct(all.A, tot), pct(all.B, tot), pct(all.C, tot), tot ? '100%' : '-']
  ], { right: [1, 2, 3, 4] });
  return { kind: 'polishing', day, pdf: out(doc), filename: 'Polishing ' + day + '.pdf',
    caption: REPORT_TITLES.polishing + ' - ' + dayLabel(day) + '\nA ' + all.A + ' (' + pct(all.A, tot) + ') - B ' + all.B + ' (' + pct(all.B, tot) + ') - C ' + all.C + ' (' + pct(all.C, tot) + ')' };
}

/* ----------------------------------------------------------- production -- */
/** How much of a production day has had its Q.C. (any grade counts as done). */
export function qcProgress(day: string, slabs: Slab[]): { total: number; done: number } {
  const list = slabs.filter((s) => s.day === day);
  return { total: list.length, done: list.filter((s) => s.qc).length };
}

export function productionReport(day: string, slabs = readSlabs()): Built {
  const list = slabs.filter((s) => s.day === day);
  const prog = qcProgress(day, slabs);
  const doc = newDoc(REPORT_TITLES.production + ' - ' + dayLabel(day), [
    'Slabs produced on ' + dayLabel(day) + ': ' + n0(prog.total) + ', of which ' + n0(prog.done) + ' (' + pct(prog.done, prog.total) + ') have completed Q.C.',
    NOT_COUNTED + ' Pending = no Q.C. yet.']);
  const rows = [...groupBy(list, (s) => s.designName + '\u0000' + s.size).values()].map((l) => {
    const g = abc(l), pending = l.filter((s) => !s.qc).length;
    return { designName: l[0].designName, size: l[0].size, ...g, pending };
  }).filter((r) => r.A + r.B + r.C + r.pending > 0).sort(byDesign);
  const t = rows.reduce((o, r) => ({ A: o.A + r.A, B: o.B + r.B, C: o.C + r.C, P: o.P + r.pending }), { A: 0, B: 0, C: 0, P: 0 });
  const graded = t.A + t.B + t.C;
  heading(doc, 'By design and size');
  table(doc, ['Design name', 'Size', 'Total A', 'Total B', 'Total C', 'Pending', 'Total all'],
    rows.map((r) => [r.designName, r.size, n0(r.A), n0(r.B), n0(r.C), n0(r.pending), n0(r.A + r.B + r.C + r.pending)]),
    { right: [2, 3, 4, 5, 6], totals: ['Total', '', n0(t.A), n0(t.B), n0(t.C), n0(t.P), n0(graded + t.P)] });
  heading(doc, 'At the end');
  table(doc, ['', 'Total A %', 'Total B %', 'Total C %'], [['Of slabs graded A, B or C (' + n0(graded) + ')', pct(t.A, graded), pct(t.B, graded), pct(t.C, graded)]], { right: [1, 2, 3] });
  return { kind: 'production', day, pdf: out(doc), filename: 'Production ' + day + '.pdf',
    caption: REPORT_TITLES.production + ' - ' + dayLabel(day) + '\n' + pct(prog.done, prog.total) + ' of ' + prog.total + ' slabs through Q.C. A ' + pct(t.A, graded) + ' - B ' + pct(t.B, graded) + ' - C ' + pct(t.C, graded) };
}

/* -------------------------------------------------------------- pending -- */
export function pendingReport(slabs = readSlabs()): Built {
  const today = currentShiftDay();
  const waiting = slabs.filter((s) => !s.qc && s.day < today);
  const produced = groupBy(slabs.filter((s) => s.day < today), (s) => s.day);
  const byDay = [...groupBy(waiting, (s) => s.day).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const doc = newDoc(REPORT_TITLES.pending, [
    'Every production day up to ' + dayLabel(addDay(today, -1)) + ' that still has slabs without a Q.C. Final entry.',
    'Total waiting: ' + n0(waiting.length) + ' slabs from ' + byDay.length + (byDay.length === 1 ? ' day.' : ' days.')]);
  heading(doc, 'By production date');
  if (!byDay.length) line(doc, 'Nothing pending: every slab produced has had its Q.C.');
  else table(doc, ['Production date', 'Produced', 'Pending Q.C.', 'Pending %'],
    byDay.map(([d, l]) => { const p = (produced.get(d) || []).length; return [dayLabel(d), n0(p), n0(l.length), pct(l.length, p)]; }),
    { right: [1, 2, 3], totals: ['Total', '', n0(waiting.length), ''] });
  if (byDay.length) {
    doc.addPage(); (doc as any).__y = 30;
    heading(doc, 'By production date, design and size');
    const body: Row[] = [];
    for (const [d, l] of byDay) {
      const rows = [...groupBy(l, (s) => s.designName + '\u0000' + s.size).values()]
        .map((g) => ({ designName: g[0].designName, size: g[0].size, n: g.length })).sort(byDesign);
      rows.forEach((r, i) => body.push([i ? '' : { content: dayLabel(d), styles: { fontStyle: 'bold' } }, r.designName, r.size, n0(r.n)]));
    }
    table(doc, ['Production date', 'Design name', 'Size', 'Pending Q.C.'], body, { right: [3], totals: ['Total', '', '', n0(waiting.length)] });
  }
  return { kind: 'pending', day: today, pdf: out(doc), filename: 'Pending QC ' + today + '.pdf',
    caption: REPORT_TITLES.pending + '\n' + waiting.length + ' slabs from ' + byDay.length + ' production days are waiting for Q.C.' };
}
function addDay(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(y, m - 1, d + n);
  return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}

/* -------------------------------------------------------------- costing -- */
export function costingReport(day: string): Built {
  const slabs = costDays(new Set([day]));
  const doc = newDoc(REPORT_TITLES.costing + ' - ' + dayLabel(day), [
    'Slabs produced on ' + dayLabel(day) + '. Cost as per formula is priced at the recipe\'s suppliers; original production cost is what',
    'was drawn plus every logged extra, at the suppliers used. Extras are kg over the formula (negative = less than the formula).',
    'Production cost in green: up to ' + COST_TOLERANCE_PCT + '% over the formula, or under it. Red: more than ' + COST_TOLERANCE_PCT + '% over.'], true);
  const grand = { slabs: 0, f: 0, a: 0, r: 0, g: 0, fl: 0 };
  const missing = new Map<string, { name: string; size: string; n: number; a: number }>();
  for (const shift of ['Day', 'Night'] as Shift[]) {
    const inShift = slabs.filter((s) => s.shift === shift);
    heading(doc, shift + ' shift - ' + dayLabel(day), SHIFT_HOURS[shift]);
    const costed = inShift.filter((s) => s.hasFormula);
    for (const s of inShift) if (!s.hasFormula) {
      const k = s.designName + '\u0000' + s.size, m = missing.get(k) || { name: s.designName, size: s.size, n: 0, a: 0 };
      m.n++; m.a += s.full; missing.set(k, m);
    }
    if (!costed.length) { line(doc, inShift.length ? 'No slab in this shift has a formula to cost against.' : 'No slabs produced in this shift.'); continue; }
    const rows = [...groupBy(costed, (s) => s.designName + '\u0000' + s.size).values()].map((l) => ({
      designName: l[0].designName, size: l[0].size, n: l.length,
      f: l.reduce((n, s) => n + s.formula, 0), a: l.reduce((n, s) => n + s.full, 0),
      r: l.reduce((n, s) => n + s.x.RESIN, 0), g: l.reduce((n, s) => n + s.x.GRIT, 0), fl: l.reduce((n, s) => n + s.x.FILLER, 0)
    })).sort(byDesign);
    const t = rows.reduce((o, r) => ({ slabs: o.slabs + r.n, f: o.f + r.f, a: o.a + r.a, r: o.r + r.r, g: o.g + r.g, fl: o.fl + r.fl }),
      { slabs: 0, f: 0, a: 0, r: 0, g: 0, fl: 0 });
    for (const k of Object.keys(grand) as (keyof typeof grand)[]) grand[k] += t[k];
    table(doc, ['Design name', 'Size', 'Slabs', 'Cost as per formula', 'Original production cost', 'vs formula', 'Extra resin kg', 'Extra grit kg', 'Extra filler kg'],
      rows.map((r) => [r.designName, r.size, n0(r.n), rs(r.f), costCell(rs(r.a), r.a, r.f), costCell(diffPct(r.a, r.f), r.a, r.f), signed(r.r), signed(r.g), signed(r.fl)]),
      { right: [2, 3, 4, 5, 6, 7, 8], widths: { 0: 150 },
        totals: ['Shift total', '', n0(t.slabs), rs(t.f), costCell(rs(t.a), t.a, t.f), costCell(diffPct(t.a, t.f), t.a, t.f), signed(t.r), signed(t.g), signed(t.fl)] });
  }
  heading(doc, 'Both shifts - ' + dayLabel(day));
  if (grand.slabs) table(doc, ['', 'Slabs', 'Cost as per formula', 'Original production cost', 'vs formula', 'Extra resin kg', 'Extra grit kg', 'Extra filler kg'],
    [['Day total', n0(grand.slabs), rs(grand.f), costCell(rs(grand.a), grand.a, grand.f), costCell(diffPct(grand.a, grand.f), grand.a, grand.f), signed(grand.r), signed(grand.g), signed(grand.fl)]],
    { right: [1, 2, 3, 4, 5, 6, 7] });
  else line(doc, 'Nothing to cost for this day.');
  if (missing.size) {
    heading(doc, 'Not costed: no formula for the design at that size', 'Add the formula in the Formula Form and the Costing tab picks these up.');
    table(doc, ['Design name', 'Size', 'Slabs', 'Original production cost'], [...missing.values()].sort((a, b) => a.name.localeCompare(b.name) || a.size.localeCompare(b.size)).map((m) => [m.name, m.size, n0(m.n), rs(m.a)]), { right: [2, 3] });
  }
  return { kind: 'costing', day, pdf: out(doc), filename: 'Costing ' + day + '.pdf',
    caption: REPORT_TITLES.costing + ' - ' + dayLabel(day) + '\n' + (grand.slabs
      ? (isRed(grand.a, grand.f) ? '🔴 ' : '🟢 ') + rs(grand.a) + ' against ' + rs(grand.f) + ' by formula (' + diffPct(grand.a, grand.f) + ')'
      : 'Nothing to cost.') };
}
/* Judged on the figure as printed (one decimal), so "+2.0%" is never red. */
const over1 = (a: number, f: number) => f ? Math.round((a - f) / f * 1000) / 10 : 0;
const isRed = (a: number, f: number) => f > 0 && over1(a, f) > COST_TOLERANCE_PCT;
function diffPct(a: number, f: number): string { return f ? (a >= f ? '+' : '') + over1(a, f).toFixed(1) + '%' : '-'; }
function costCell(text: string, a: number, f: number): { content: string; styles: any } {
  const red = isRed(a, f);
  return { content: text, styles: { textColor: f > 0 ? (red ? RED : GREEN) : INK, fontStyle: 'bold' } };
}

export function buildReport(kind: ReportKind, day: string): Built {
  if (kind === 'polishing') return polishingReport(day);
  if (kind === 'production') return productionReport(day);
  if (kind === 'pending') return pendingReport();
  return costingReport(day);
}

/* ---------------------------------------------------------- slab list -- */
/**
 * A list of slab numbers as a PDF, for the help chatbot: one block per
 * production day, then by design and size, the numbers themselves in the last
 * column (wrapped). `title` and `filters` say what was asked for.
 */
export function slabListPdf(title: string, filters: string, slabs: Slab[]): Built {
  const doc = newDoc(title, [filters, n0(slabs.length) + (slabs.length === 1 ? ' slab' : ' slabs') + '. Days are production days (when the slab was batched).']);
  const byDay = [...groupBy(slabs, (s) => s.day).entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (!byDay.length) line(doc, 'No slabs match.');
  const body: Row[] = [];
  for (const [d, list] of byDay) {
    const groups = [...groupBy(list, (s) => s.designName + '\u0000' + s.size).values()]
      .map((g) => ({ designName: g[0].designName, size: g[0].size, slabs: g.map((s) => s.slab).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) }))
      .sort(byDesign);
    groups.forEach((g, i) => body.push([
      i ? '' : { content: dayLabel(d) + '\n' + n0(list.length) + ' slabs', styles: { fontStyle: 'bold' } },
      g.designName, g.size, n0(g.slabs.length), g.slabs.join(', ')
    ]));
  }
  if (body.length) table(doc, ['Production date', 'Design name', 'Size', 'Slabs', 'Slab numbers'], body,
    { right: [3], widths: { 0: 78, 1: 100, 2: 92, 3: 36 }, totals: ['Total', '', '', n0(slabs.length), ''] });
  const stamp = new Date();
  const day = stamp.getFullYear() + '-' + String(stamp.getMonth() + 1).padStart(2, '0') + '-' + String(stamp.getDate()).padStart(2, '0');
  return { kind: 'pending', day, pdf: out(doc), filename: title.replace(/[^\w .-]+/g, '') + ' ' + day + '.pdf', caption: title + ' - ' + slabs.length + ' slabs' };
}
