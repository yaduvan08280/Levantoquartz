/**
 * Custom reports: what a person describes in the chat, made into a file.
 *
 * The chatbot writes a SPEC: the title, the look (colours, fonts, logo, the
 * order of things) and, for every table, chart and figure, WHAT to read. It
 * never writes a number. The server reads the figures (reportdata.ts) at the
 * moment the file is made, under the asker's own access, and draws the file
 * (reports/custom.ts). A text block may not hold typed digits at all: a number
 * in a sentence comes from a named value, {like_this}, read the same way.
 *
 *   on request   anyone connected, in their chat, within what they may read
 *   saved        a person keeps a layout under a name and asks for it again;
 *                relative days ("last_month_start") keep it current
 *   scheduled    sent to chosen people on a clock. Set up only from a private
 *                chat by a person fullAccess() allows; others are told it is
 *                set up centrally, and nothing more.
 *
 * Schedules live in the kv store (scope "reports", key "custom") and saved
 * layouts under scope "assistant", so both travel with a full backup.
 */
import fs from 'node:fs';
import path from 'node:path';
import { rt, wb, commit } from '../app.js';
import { config } from '../config.js';
import { isSuper } from '../super.js';
import { people, type Person } from '../reports/index.js';
import { reportsToken, TELEGRAM_API } from '../reports/bot.js';
import { isPausedToken } from '../reports/pause.js';
import { isoDay, resolveDay } from '../reports/data.js';
import { dayLabel } from '../reports/build.js';
import { renderPdf, renderXlsx, makeTheme, readImage, parseColor, fmt, CHART_KINDS, type Doc, type Block, type Img, type ThemeIn, type ChartKind, type Highlight, type RGB } from '../reports/custom.js';
import { readTable, readValue, type DataSpec, type DataTable } from './reportdata.js';
import type { Asker } from './tools.js';

/* ----------------------------------------------------------------- spec -- */
type ImageRef = string | number;
interface ValueSpec extends DataSpec { percent_of?: DataSpec }
export interface BlockSpec {
  type: string; text?: string; title?: string; caption?: string; align?: string; color?: string; bold?: boolean; italic?: boolean; size?: number;
  data?: DataSpec; kind?: string; show_values?: boolean; height?: number;
  items?: { label?: string; data?: DataSpec; percent_of?: DataSpec; value?: string; color?: string }[];
  highlight?: { column?: string | number; op?: string; value?: unknown; color?: string; fill?: string; bold?: boolean }[];
  image?: ImageRef; width?: number;
}
export interface ReportSpec {
  title: string; subtitle?: string; format?: string; orientation?: string; page?: string;
  theme?: ThemeIn; logo?: ImageRef; logo_position?: string; header_right?: string; footer?: string;
  values?: Record<string, ValueSpec>;
  blocks: BlockSpec[];
  /** Pictures kept with a saved or scheduled report: name -> base64. */
  images?: Record<string, string>;
}
const BLOCK_TYPES = ['heading', 'text', 'kpis', 'table', 'chart', 'image', 'page_break'];
const DATA_KEYS = ['source', 'sql', 'what', 'filters', 'date_column', 'group_by', 'split_by', 'measure', 'stat', 'rows', 'columns', 'sort', 'top', 'total', 'percent', 'headers',
  'material', 'supplier', 'state', 'bag', 'basis', 'qc', 'grade', 'from_day', 'to_day', 'shift', 'qc_day', 'qc_from_day', 'qc_to_day', 'design', 'size', 'dispatch', 'dispatch_from_day', 'dispatch_to_day', 'reached', 'not_reached'];
const str = (v: unknown, max: number) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
const obj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

function dataSpec(v: unknown, where: string): DataSpec {
  if (!obj(v)) throw new Error(where + ' needs "data": { "source": "slabs" or a form name, ... }.');
  /* A key that is not understood is refused, never dropped: a filter that silently did nothing would print wrong figures. */
  const unknown = Object.keys(v).filter((k) => !DATA_KEYS.includes(k) && k !== 'percent_of');
  if (unknown.length) throw new Error(where + ': "data" has no key ' + unknown.map((k) => '"' + k + '"').join(', ') + '. Keys: ' + DATA_KEYS.join(', ') + '.');
  const out: any = {};
  for (const k of DATA_KEYS) if (v[k] !== undefined && v[k] !== null && v[k] !== '') out[k] = v[k];
  if (!str(out.source, 80)) throw new Error(where + ': "data" needs a "source": "slabs" or a form name.');
  /* Forgiving of one string where a list is meant. */
  for (const k of ['group_by', 'columns', 'headers', 'reached', 'not_reached']) if (typeof out[k] === 'string') out[k] = [out[k]];
  if (JSON.stringify(out).length > 8000) throw new Error(where + ': that data request is too long.');
  return out as DataSpec;
}
/**
 * A typed digit in running text would be a figure nobody read from the data.
 * Numbers reach a sentence only as {name} from "values".
 */
function noTypedFigures(text: string, where: string): void {
  if (/\d/.test(text.replace(/\{[A-Za-z_][\w]*\}/g, ''))) {
    throw new Error(where + ': text may not contain typed numbers. Put each figure in "values" (name -> data) and write {name} in the text, so it is read from the data; or move a date or size into a heading.');
  }
}

/** Check a spec and keep only what is understood. Throws with what to fix. */
export function normalise(input: unknown): ReportSpec {
  if (!obj(input)) throw new Error('Send the report as an object: { title, blocks: [...] }.');
  const title = str(input.title, 140);
  if (!title) throw new Error('The report needs a "title".');
  const blocksIn = Array.isArray(input.blocks) ? input.blocks : [];
  if (!blocksIn.length) throw new Error('The report needs "blocks": at least one table, chart, kpis, text, heading or image.');
  if (blocksIn.length > 40) throw new Error('A report takes up to 40 blocks.');
  const blocks: BlockSpec[] = blocksIn.map((b: any, i: number) => {
    const where = 'Block ' + (i + 1);
    if (!obj(b)) throw new Error(where + ' is not an object.');
    const type = str(b.type, 20).toLowerCase().replace(/[\s-]+/g, '_').replace(/^kpi$/, 'kpis').replace(/^(graph|plot)$/, 'chart').replace(/^(paragraph|note)$/, 'text').replace(/^(picture|photo|logo)$/, 'image');
    if (!BLOCK_TYPES.includes(type)) throw new Error(where + ': there is no block type "' + b.type + '". Types: ' + BLOCK_TYPES.join(', ') + '.');
    const o: BlockSpec = { type };
    if (type === 'heading') { o.text = str(b.text || b.title, 160); if (!o.text) throw new Error(where + ' (heading) needs "text".'); if (b.color) o.color = str(b.color, 30); }
    else if (type === 'text') {
      o.text = str(b.text, 2500); if (!o.text) throw new Error(where + ' (text) needs "text".');
      noTypedFigures(o.text, where);
      for (const k of ['align', 'color'] as const) if (b[k]) o[k] = str(b[k], 30);
      if (b.bold) o.bold = true; if (b.italic) o.italic = true; if (Number(b.size) > 0) o.size = Number(b.size);
    } else if (type === 'kpis') {
      const items = Array.isArray(b.items) ? b.items : [];
      if (!items.length || items.length > 12) throw new Error(where + ' (kpis) needs "items": 1 to 12 of { label, data }.');
      o.items = items.map((k: any, j: number) => {
        const w = where + ', figure ' + (j + 1);
        if (!obj(k) || !str(k.label, 80)) throw new Error(w + ' needs a "label".');
        const item: NonNullable<BlockSpec['items']>[number] = { label: str(k.label, 80) };
        if (obj(k.data)) {
          item.data = dataSpec(k.data, w);
          const of = obj(k.percent_of) ? k.percent_of : obj(k.data.percent_of) ? k.data.percent_of : null;       // accepted in either place
          if (of) item.percent_of = dataSpec(of, w + ' (percent_of)');
        }
        else if (/^\{[A-Za-z_]\w*\}$/.test(str(k.value, 60))) item.value = str(k.value, 60);
        else throw new Error(w + ' needs "data" (what to count or add up), or "value": "{name}" of an entry in "values". A typed number is not accepted.');
        if (k.color) item.color = str(k.color, 30);
        return item;
      });
    } else if (type === 'table' || type === 'chart') {
      o.data = dataSpec(b.data, where + ' (' + type + ')');
      if (b.title) o.title = str(b.title, 140);
      if (type === 'chart') {
        o.kind = str(b.kind || b.chart || 'bar', 20).toLowerCase().replace('horizontal_bar', 'hbar').replace('horizontal', 'hbar').replace('column', 'bar').replace('doughnut', 'donut').replace('stacked_bar', 'stacked');
        if (!CHART_KINDS.includes(o.kind as ChartKind)) throw new Error(where + ': there is no chart kind "' + b.kind + '". Kinds: ' + CHART_KINDS.join(', ') + '.');
        if (o.data.rows && !/^(sql|query)$/i.test(String(o.data.source))) throw new Error(where + ': a chart needs grouped figures (group_by), not a list of rows.');
        if (typeof b.show_values === 'boolean') o.show_values = b.show_values;
        if (Number(b.height) > 0) o.height = Number(b.height);
      } else if (Array.isArray(b.highlight)) {
        o.highlight = b.highlight.slice(0, 12).filter(obj).map((h: any) => ({ column: h.column, op: str(h.op || 'eq', 12), value: h.value,
          ...(h.color ? { color: str(h.color, 30) } : {}), ...(h.fill ? { fill: str(h.fill, 30) } : {}), ...(h.bold === false ? { bold: false } : {}) }));
      }
    } else if (type === 'image') {
      o.image = b.image == null || b.image === '' ? 'latest' : b.image;
      if (Number(b.width) > 0) o.width = Number(b.width);
      if (b.align) o.align = str(b.align, 12);
      if (b.caption) o.caption = str(b.caption, 160);
    }
    return o;
  });
  const out: ReportSpec = { title, blocks };
  if (input.subtitle) out.subtitle = str(input.subtitle, 400);
  const format = str(input.format, 12).toLowerCase();
  if (format && !/^(pdf|excel|xlsx|xls)$/.test(format)) throw new Error('A report is made as "pdf" or "excel".');
  if (/^(excel|xlsx|xls)$/.test(format)) out.format = 'excel';
  if (/land/i.test(str(input.orientation, 20))) out.orientation = 'landscape';
  const page = str(input.page, 10).toLowerCase();
  if (page === 'a3' || page === 'letter') out.page = page;
  if (obj(input.theme)) out.theme = JSON.parse(JSON.stringify(input.theme).slice(0, 3000));
  if (input.logo != null && input.logo !== '' && input.logo !== false) out.logo = input.logo === true ? 'company' : input.logo;
  if (/right/i.test(str(input.logo_position, 12))) out.logo_position = 'right';
  if (input.header_right != null) out.header_right = str(input.header_right, 80);
  if (input.footer) out.footer = str(input.footer, 120);
  if (obj(input.values)) {
    out.values = {};
    const names = Object.keys(input.values);
    if (names.length > 30) throw new Error('"values" takes up to 30 entries.');
    for (const n of names) {
      if (!/^[A-Za-z_]\w*$/.test(n)) throw new Error('A value\'s name is letters, digits and _ only, starting with a letter: "' + n + '".');
      const v = input.values[n];
      out.values[n] = dataSpec(v, 'Value "' + n + '"');
      if (obj(v) && obj(v.percent_of)) out.values[n].percent_of = dataSpec(v.percent_of, 'Value "' + n + '" (percent_of)');
    }
  }
  if (obj(input.images)) out.images = input.images;
  return out;
}

/* ------------------------------------------------------------- pictures -- */
/* Pictures a person sent into a chat, newest last, kept a few hours in memory. */
const PIC_KEEP = 6, PIC_MS = 6 * 3600 * 1000;
export const PIC_MAX_BYTES = 4 * 1024 * 1024;
const pictures = new Map<string, { at: number; img: Img }[]>();
/** Keep a picture for this chat. Returns its number (1 = the newest), or why it cannot be used. */
export function addPicture(chatKey: string, data: Buffer): { ok: boolean; count: number; why?: string } {
  if (data.length > PIC_MAX_BYTES) return { ok: false, count: 0, why: 'That picture is too large; send one under 4 MB.' };
  const img = readImage(data);
  if (!img) return { ok: false, count: 0, why: 'I can use JPEG and PNG pictures only.' };
  const now = Date.now();
  const list = [...(pictures.get(chatKey) || []).filter((p) => now - p.at < PIC_MS), { at: now, img }].slice(-PIC_KEEP);
  pictures.set(chatKey, list);
  return { ok: true, count: list.length };
}
export function pictureCount(chatKey: string): number {
  const now = Date.now();
  return (pictures.get(chatKey) || []).filter((p) => now - p.at < PIC_MS).length;
}
let company: Img | null | undefined;
function companyLogo(): Img | null {
  if (company === undefined) {
    try { company = readImage(fs.readFileSync(path.join(config.root, 'extras', 'icons', 'icon-512.png'))); } catch { company = null; }
  }
  return company;
}
function findPicture(spec: ReportSpec, chatKey: string, ref: ImageRef, where: string): Img {
  const r = String(ref).trim().toLowerCase();
  if (spec.images && spec.images[String(ref)]) {
    const img = readImage(Buffer.from(spec.images[String(ref)], 'base64'));
    if (img) return img;
  }
  if (/^(company|logo|levanto|app)$/.test(r)) {
    const c = companyLogo();
    if (!c) throw new Error(where + ': the company logo file is missing on the server; ask the person to send the logo as a picture.');
    return c;
  }
  const list = (pictures.get(chatKey) || []).filter((p) => Date.now() - p.at < PIC_MS);
  if (!list.length) throw new Error(where + ': no picture has been sent in this chat. Ask the person to send the picture here first (as a photo or a JPEG/PNG file), or use "company" for the company logo.');
  const n = /^(latest|last|newest|new|true)$/.test(r) ? 1 : parseInt(r.replace(/[^\d]/g, ''), 10);
  if (!(n >= 1 && n <= list.length)) throw new Error(where + ': there are ' + list.length + ' pictures in this chat; use 1 (the newest) to ' + list.length + ', or "company".');
  return list[list.length - n].img;
}
/** A copy that carries its pictures with it, for saving: chat pictures do not last. */
function freeze(spec: ReportSpec, chatKey: string): ReportSpec {
  const out: ReportSpec = JSON.parse(JSON.stringify({ ...spec, images: undefined }));
  const images: Record<string, string> = {};
  const keep = (ref: ImageRef | undefined, where: string): ImageRef | undefined => {
    if (ref == null || /^(company|logo|levanto|app)$/i.test(String(ref).trim())) return ref;
    const img = findPicture(spec, chatKey, ref, where);
    if (img.data.length > 700 * 1024) throw new Error('A picture kept with a saved report must be under 700 KB; send it as a photo (Telegram shrinks those), not as a file.');
    const b64 = img.data.toString('base64');
    const name = Object.keys(images).find((k) => images[k] === b64) || 'img' + (Object.keys(images).length + 1);
    images[name] = b64;
    return name;
  };
  if (out.logo != null) out.logo = keep(out.logo, 'The logo');
  out.blocks.forEach((b, i) => { if (b.type === 'image') b.image = keep(b.image, 'Block ' + (i + 1)); });
  if (Object.keys(images).length) out.images = images;
  return out;
}

/* ---------------------------------------------------------------- build -- */
export interface BuiltCustom { file: Buffer; filename: string; caption: string; spec: ReportSpec; summary: Record<string, unknown>[] }
const colour = (v: string | undefined, where: string): RGB | null => {
  if (!v) return null;
  const c = parseColor(v);
  if (!c) throw new Error(where + ': "' + v + '" is not a colour I know. Use a hex code like #c0392b or a plain name (red, navy, teal, gold ...).');
  return c;
};
const blockName = (b: BlockSpec, i: number) => 'Block ' + (i + 1) + ' (' + b.type + (b.title ? ' "' + b.title + '"' : '') + ')';

async function figure(who: Asker, d: DataSpec, of?: DataSpec): Promise<{ text: string; sub?: string; scope: string }> {
  const a = await readValue(who, d);
  if (!of) return { text: a.value == null ? '-' : fmt(a.value), scope: a.scope };
  const b = await readValue(who, of);
  const p = a.value != null && b.value ? a.value / b.value * 100 : null;
  return { text: p == null ? '-' : p.toFixed(1) + '%', sub: fmt(a.value ?? 0) + ' of ' + fmt(b.value ?? 0), scope: a.scope + ' / ' + b.scope };
}

/** Read every figure and draw the file. `chatKey` finds pictures sent in the chat. */
export async function buildCustom(who: Asker, input: unknown, chatKey: string): Promise<BuiltCustom> {
  const spec = normalise(input);
  const theme = makeTheme(spec.theme);
  const madeAt = new Date();
  const summary: Record<string, unknown>[] = [];

  const values: Record<string, string> = {
    today: dayLabel(resolveDay('today')), yesterday: dayLabel(resolveDay('yesterday')),
    this_month_start: dayLabel(resolveDay('this_month_start')), last_month_start: dayLabel(resolveDay('last_month_start')), last_month_end: dayLabel(resolveDay('last_month_end')),
    this_week_start: dayLabel(resolveDay('this_week_start')), last_week_start: dayLabel(resolveDay('last_week_start')), last_week_end: dayLabel(resolveDay('last_week_end'))
  };
  for (const [name, v] of Object.entries(spec.values || {})) {
    try { values[name] = (await figure(who, v, v.percent_of)).text; }
    catch (e: any) { throw new Error('Value "' + name + '": ' + String(e && e.message || e)); }
  }
  const fill = (text: string, where: string) => text.replace(/\{([A-Za-z_]\w*)\}/g, (_, n) => {
    if (values[n] === undefined) throw new Error(where + ': there is no value called {' + n + '}. Define it in "values", or use one of {today}, {yesterday}, {this_month_start}, {last_month_start}, {last_month_end}, {this_week_start}, {last_week_start}, {last_week_end}.');
    return values[n];
  });

  const one = async (b: BlockSpec, i: number): Promise<Block> => {
    const where = blockName(b, i);
    try {
      if (b.type === 'heading') return { type: 'heading', text: fill(b.text!, where), color: colour(b.color, where) };
      if (b.type === 'text') return { type: 'text', text: fill(b.text!, where), align: b.align, color: colour(b.color, where), bold: b.bold, italic: b.italic, size: b.size };
      if (b.type === 'kpis') {
        const items: { label: string; value: string; sub?: string; color?: RGB | null }[] = [];
        for (const k of b.items!) {
          if (k.data) { const f = await figure(who, k.data, k.percent_of); summary.push({ figure: k.label, covers: f.scope }); items.push({ label: k.label!, value: f.text, sub: f.sub, color: colour(k.color, where) }); }
          else items.push({ label: k.label!, value: fill(k.value!, where), color: colour(k.color, where) });
        }
        return { type: 'kpis', items };
      }
      if (b.type === 'table' || b.type === 'chart') {
        const t: DataTable = await readTable(who, b.data!);
        if (b.type === 'chart') {
          const series = t.columns.length - t.labels - t.percentColumns.length - (t.hasTotalColumn ? 1 : 0);
          if (t.labels < 1 || series < 1) throw new Error('a chart needs names along the axis and figures to draw: "group_by" in its data, or, from a query, a name column followed by number columns.');
          if ((b.kind === 'pie' || b.kind === 'donut') && series > 1) throw new Error('a ' + b.kind + ' shows one set of figures; drop "split_by", or use kind "stacked" or "bar".');
        }
        summary.push({ [b.type]: b.title || '(untitled)', covers: t.scope, lines: t.rows.length, matched: t.matched, ...(t.note ? { note: t.note } : {}) });
        if (b.type === 'chart') return { type: 'chart', kind: b.kind as ChartKind, title: b.title, table: t, showValues: b.show_values, height: b.height };
        const highlight: Highlight[] = (b.highlight || []).map((h) => ({ column: h.column, op: h.op || 'eq', value: h.value, color: colour(h.color, where), fill: colour(h.fill, where), bold: h.bold }));
        return { type: 'table', title: b.title, table: t, highlight };
      }
      if (b.type === 'image') return { type: 'image', img: findPicture(spec, chatKey, b.image!, where), width: b.width, align: b.align, caption: b.caption };
      return { type: 'page_break' };
    } catch (e: any) {
      const m = String(e && e.message || e);
      throw new Error(m.startsWith('Block ') ? m : where + ': ' + m);
    }
  };
  const blocks: Block[] = [];
  for (let i = 0; i < spec.blocks.length; i++) blocks.push(await one(spec.blocks[i], i));

  const doc: Doc = {
    title: fill(spec.title, 'The title'), subtitle: spec.subtitle ? fill(spec.subtitle, 'The subtitle').split(/\n/).filter(Boolean) : [],
    orientation: spec.orientation === 'landscape' ? 'landscape' : 'portrait', page: (spec.page as Doc['page']) || 'a4', theme,
    logo: spec.logo != null ? findPicture(spec, chatKey, spec.logo, 'The logo') : null, logoPosition: spec.logo_position === 'right' ? 'right' : 'left',
    headerRight: spec.header_right != null ? spec.header_right : 'Levanto Quartz', footer: spec.footer || '', madeAt, blocks
  };
  const excel = spec.format === 'excel';
  const file = excel ? await renderXlsx(doc) : renderPdf(doc);
  const base = doc.title.replace(/[^\w .&()+-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70) || 'Report';
  return { file, filename: base + ' ' + isoDay(madeAt) + (excel ? '.xlsx' : '.pdf'), caption: [doc.title, ...doc.subtitle].join('\n').slice(0, 900), spec, summary };
}

/* -------------------------------------------------- the last one made -- */
/* What was last made in a chat, pictures and all, so "save it" and "send it every morning" need no retyping. */
const lastMade = new Map<string, { at: number; spec: ReportSpec }>();
export function rememberLast(chatKey: string, spec: ReportSpec): void {
  try { lastMade.set(chatKey, { at: Date.now(), spec: freeze(spec, chatKey) }); } catch { lastMade.set(chatKey, { at: Date.now(), spec }); }
}
function lastOf(chatKey: string): ReportSpec | null {
  const l = lastMade.get(chatKey);
  return l && Date.now() - l.at < 6 * 3600 * 1000 ? l.spec : null;
}

/* ---------------------------------------------------------------- saved -- */
const SAVED_MAX = 25;
interface Saved { name: string; spec: ReportSpec; at: string }
const savedKey = (username: string) => 'saved:' + username.toLowerCase();
const nameKey = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');
function savedOf(username: string): Saved[] {
  try { const v = JSON.parse(wb.kvGet('assistant', savedKey(username)) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
export function savedNames(who: Asker): { name: string; title: string; saved: string }[] {
  return savedOf(who.username).map((s) => ({ name: s.name, title: s.spec.title, saved: s.at.slice(0, 10) }));
}
export function findSaved(who: Asker, name: unknown): ReportSpec {
  const all = savedOf(who.username), q = nameKey(String(name || ''));
  const s = all.find((x) => nameKey(x.name) === q) || (q ? all.filter((x) => nameKey(x.name).includes(q)) : []).find((_, i, l) => l.length === 1);
  if (!s) throw new Error('No saved report called "' + name + '".' + (all.length ? ' Saved: ' + all.map((x) => x.name).join(', ') + '.' : ' Nothing is saved yet.'));
  return s.spec;
}
export async function saveReport(who: Asker, chatKey: string, name: unknown): Promise<{ saved: string; title: string }> {
  const n = str(name, 60);
  if (!n) throw new Error('Give the saved report a name.');
  const spec = lastOf(chatKey);
  if (!spec) throw new Error('There is no report from this chat to save yet: make the report first (make_report), then save it.');
  const all = savedOf(who.username).filter((x) => nameKey(x.name) !== nameKey(n));
  if (all.length >= SAVED_MAX) throw new Error('You have ' + SAVED_MAX + ' saved reports, the most that are kept. Delete one first.');
  all.push({ name: n, spec, at: new Date().toISOString() });
  await commit(() => wb.kvSet('assistant', savedKey(who.username), JSON.stringify(all)));
  return { saved: n, title: spec.title };
}
export async function deleteSaved(who: Asker, name: unknown): Promise<{ deleted: string }> {
  const all = savedOf(who.username), q = nameKey(String(name || ''));
  const s = all.find((x) => nameKey(x.name) === q);
  if (!s) throw new Error('No saved report called "' + name + '".' + (all.length ? ' Saved: ' + all.map((x) => x.name).join(', ') + '.' : ''));
  await commit(() => wb.kvSet('assistant', savedKey(who.username), JSON.stringify(all.filter((x) => x !== s))));
  return { deleted: s.name };
}

/* ------------------------------------------------------------ schedules -- */
export interface Schedule {
  id: string; name: string; by: string; spec: ReportSpec; to: string[];
  time: string;                                   // HH:MM, India time
  repeat: 'daily' | 'weekly' | 'monthly'; weekdays?: number[]; monthDay?: number;      // weekdays 0 = Sunday; monthDay 1-31 (the last day in shorter months)
  on: boolean; created: string;
  /** The calendar day it was last dealt with (sent, or given up). */
  lastDay: string;
  last?: { at: string; ok: boolean; to: string[]; note: string };
  tries?: { day: string; n: number; at: number };
}
const SCHED_MAX = 40, MAX_TRIES = 3;
const RETRY_MS = Number(process.env.REPORTS_RETRY_MS) || 15 * 60 * 1000;
export function schedules(): Schedule[] {
  try { const v = JSON.parse(wb.kvGet('reports', 'custom') || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
const putSchedules = (l: Schedule[]) => wb.kvSet('reports', 'custom', JSON.stringify(l));
/** Read, change and store in one go, so two changes cannot lose each other. */
async function change<T>(work: (l: Schedule[]) => T): Promise<T> {
  return commit(() => { const l = schedules(); const out = work(l); putSchedules(l); return out; });
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WD_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function parseTime(v: unknown): string {
  const s = String(v || '').trim().toLowerCase().replace(/\./g, ':');
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(s);
  if (!m) throw new Error('Give the time as HH:MM (24-hour, India time), e.g. "09:00" or "18:30".');
  let h = Number(m[1]); const min = Number(m[2] || 0);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) throw new Error('"' + v + '" is not a time of day.');
  return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
}
function parseWeekdays(v: unknown): number[] {
  const list = (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const out = new Set<number>();
  for (const x of list) {
    if (x === 'weekdays') { [1, 2, 3, 4, 5, 6].forEach((d) => out.add(d)); continue; }      // the plant works Monday to Saturday
    const i = WEEKDAYS.findIndex((d) => d.startsWith(x.slice(0, 3)));
    if (i < 0 || x.length < 3) throw new Error('"' + x + '" is not a day of the week.');
    out.add(i);
  }
  if (!out.size) throw new Error('A weekly report needs "weekdays", e.g. ["monday"].');
  return [...out].sort();
}
export function whenText(s: Pick<Schedule, 'time' | 'repeat' | 'weekdays' | 'monthDay'>): string {
  if (s.repeat === 'weekly') return 'every ' + (s.weekdays || []).map((d) => WD_SHORT[d]).join(', ') + ' at ' + s.time;
  if (s.repeat === 'monthly') return 'on day ' + s.monthDay + ' of every month at ' + s.time;
  return 'every day at ' + s.time;
}
function dueOn(s: Schedule, d: Date): boolean {
  if (s.repeat === 'weekly') return (s.weekdays || []).includes(d.getDay());
  if (s.repeat === 'monthly') {
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return d.getDate() === Math.min(s.monthDay || 1, last);
  }
  return true;
}
function nextRun(s: Schedule, now = new Date()): string {
  if (!s.on) return '';
  const [h, m] = s.time.split(':').map(Number);
  for (let i = 0; i < 62; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, h, m);
    if (!dueOn(s, d)) continue;
    if (i === 0 && s.lastDay === isoDay(now)) continue;          // today's is dealt with
    return dayLabel(isoDay(d)) + ' ' + s.time;
  }
  return '';
}

/** Names as people say them -> usernames. "me", a username, a display name, or a role ("admins", "supervisors", "everyone"). */
export function resolvePeople(names: unknown, me: string): { usernames: string[]; notConnected: string[] } {
  const list = (Array.isArray(names) ? names : [names]).map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
  if (!list.length) throw new Error('Say who should receive it ("to"): names, usernames, "me", or a role such as "supervisors".');
  const all = people().filter((p) => p.active);
  const picked = new Map<string, Person>();
  for (const n of list) {
    const q = n.toLowerCase();
    if (/^(me|myself|mujhe|mujhko|self)$/.test(q)) { const p = all.find((x) => x.username.toLowerCase() === me.toLowerCase()); if (p) picked.set(p.username, p); continue; }
    const role = /^(all\s+)?(the\s+)?(admin|supervisor|operator)s?$/.exec(q);
    if (role || /^(everyone|everybody|all|all users|sab|sabko)$/.test(q)) {
      const want = role ? role[3] : '';
      for (const p of all) {
        if (want) { const u: any = rt.call('fFindUser_', [p.username]); if (!u || String(u.role || 'operator') !== want) continue; }
        picked.set(p.username, p);
      }
      continue;
    }
    const exact = all.filter((p) => p.username.toLowerCase() === q || p.display.toLowerCase() === q);
    const hits = exact.length ? exact : all.filter((p) => p.display.toLowerCase().includes(q) || p.username.toLowerCase().includes(q));
    if (!hits.length) throw new Error('No active user called "' + n + '".');
    if (hits.length > 1) throw new Error('"' + n + '" matches several people: ' + hits.slice(0, 8).map((p) => p.display + ' (' + p.username + ')').join(', ') + '. Ask which one.');
    picked.set(hits[0].username, hits[0]);
  }
  if (!picked.size) throw new Error('Nobody matches ' + list.join(', ') + '.');
  if (picked.size > 60) throw new Error('That is ' + picked.size + ' people; a scheduled report goes to at most 60.');
  const got = [...picked.values()];
  return { usernames: got.map((p) => p.username), notConnected: got.filter((p) => !p.chatId).map((p) => p.display) };
}
const displayOf = (username: string) => { const p = people().find((x) => x.username.toLowerCase() === username.toLowerCase()); return p ? p.display : username; };

export interface ScheduleArgs { name?: unknown; report?: unknown; to?: unknown; time?: unknown; repeat?: unknown; weekdays?: unknown; month_day?: unknown }
function timing(a: ScheduleArgs, was?: Schedule): Pick<Schedule, 'time' | 'repeat' | 'weekdays' | 'monthDay'> {
  const time = a.time != null && a.time !== '' ? parseTime(a.time) : was ? was.time : '';
  if (!time) throw new Error('Say at what time it should go ("time", HH:MM, India time).');
  const r = String(a.repeat || (a.weekdays ? 'weekly' : a.month_day ? 'monthly' : was ? was.repeat : 'daily')).toLowerCase();
  if (r.startsWith('week')) return { time, repeat: 'weekly', weekdays: a.weekdays != null ? parseWeekdays(a.weekdays) : was && was.weekdays ? was.weekdays : parseWeekdays('') };
  if (r.startsWith('month')) {
    const d = a.month_day != null && a.month_day !== '' ? (String(a.month_day).toLowerCase() === 'last' ? 31 : Number(a.month_day)) : was && was.monthDay ? was.monthDay : 1;
    if (!(d >= 1 && d <= 31)) throw new Error('"month_day" is 1 to 31, or "last".');
    return { time, repeat: 'monthly', monthDay: Math.floor(d) };
  }
  if (!r.startsWith('dai') && r !== 'everyday' && r !== 'every day') throw new Error('"repeat" is daily, weekly (with weekdays) or monthly (with month_day).');
  return { time, repeat: 'daily' };
}
/* Already past today's time: start tomorrow, not with a late one now. */
const startDay = (time: string) => { const now = new Date(); const [h, m] = time.split(':').map(Number); return now.getHours() * 60 + now.getMinutes() >= h * 60 + m ? isoDay(now) : ''; };

export function publicSchedule(s: Schedule) {
  return { id: s.id, name: s.name, report: s.spec.title, format: s.spec.format === 'excel' ? 'excel' : 'pdf', to: s.to.map(displayOf), when: whenText(s), on: s.on,
    next: nextRun(s), ...(s.last ? { last: { at: s.last.at, ok: s.last.ok, reached: s.last.to, ...(s.last.note ? { note: s.last.note } : {}) } } : {}) };
}
function findSchedule(l: Schedule[], ref: unknown): Schedule {
  const q = nameKey(String(ref || ''));
  const s = l.find((x) => x.id === String(ref)) || l.find((x) => nameKey(x.name) === q) || (q ? l.filter((x) => nameKey(x.name).includes(q)) : []).find((_, i, a) => a.length === 1);
  if (!s) throw new Error('No scheduled report called "' + ref + '".' + (l.length ? ' Scheduled: ' + l.map((x) => x.name).join(', ') + '.' : ' Nothing is scheduled.'));
  return s;
}

export async function addSchedule(who: Asker, chatKey: string, a: ScheduleArgs) {
  const name = str(a.name, 60);
  if (!name) throw new Error('Give the scheduled report a short name.');
  const ref = str(a.report, 60);
  const spec = !ref || /^(last|latest|this|it)$/i.test(ref) ? lastOf(chatKey) : freeze(findSaved(who, ref), chatKey);
  if (!spec) throw new Error('There is no report from this chat to schedule yet: make it first (make_report) so the person sees it, then schedule it.');
  const t = timing(a);
  const { usernames, notConnected } = resolvePeople(a.to, who.username);
  /* Proves the layout still builds before it is put on a clock. */
  await buildCustom(who, spec, chatKey);
  const s: Schedule = { id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, by: who.username, spec, to: usernames, ...t, on: true,
    created: new Date().toISOString(), lastDay: startDay(t.time) };
  await change((l) => {
    if (l.some((x) => nameKey(x.name) === nameKey(name))) throw new Error('There is already a scheduled report called "' + name + '". Choose another name, or change that one.');
    if (l.length >= SCHED_MAX) throw new Error(SCHED_MAX + ' reports are scheduled, the most that are kept. Remove one first.');
    l.push(s);
  });
  return { scheduled: publicSchedule(s), ...(notConnected.length ? { warning: 'Not connected to Telegram yet, so it will not reach them until they connect: ' + notConnected.join(', ') } : {}),
    note: 'Days written relatively in the report (yesterday, this_month_start ...) move with each sending; fixed dates stay fixed.' };
}

export async function updateSchedule(who: Asker, a: ScheduleArgs & { which?: unknown; action?: unknown }) {
  const action = String(a.action || 'change').toLowerCase();
  if (action === 'send_now') {
    const s = findSchedule(schedules(), a.which);
    const e = await sendSchedule(s);
    return { sent_now: s.name, ok: e.ok, reached: e.to, ...(e.note ? { note: e.note } : {}) };
  }
  let warn: string[] = [];
  const done = await change((l) => {
    const s = findSchedule(l, a.which);
    if (action === 'remove' || action === 'delete' || action === 'cancel') { l.splice(l.indexOf(s), 1); return { removed: s.name }; }
    if (action === 'pause' || action === 'stop') { s.on = false; return { paused: publicSchedule(s) }; }
    if (action === 'resume' || action === 'start') { s.on = true; s.lastDay = startDay(s.time); return { resumed: publicSchedule(s) }; }
    if (action !== 'change') throw new Error('"action" is change, pause, resume, remove or send_now.');
    if (a.to != null) { const r = resolvePeople(a.to, who.username); s.to = r.usernames; warn = r.notConnected; }
    if (a.time != null || a.repeat != null || a.weekdays != null || a.month_day != null) {
      const t = timing(a, s);
      Object.assign(s, { weekdays: undefined, monthDay: undefined }, t);
      s.lastDay = startDay(t.time); s.tries = undefined;
    }
    if (str(a.name, 60)) {
      if (l.some((x) => x !== s && nameKey(x.name) === nameKey(String(a.name)))) throw new Error('There is already a scheduled report called "' + a.name + '".');
      s.name = str(a.name, 60);
    }
    return { changed: publicSchedule(s) };
  });
  return { ...done, ...(warn.length ? { warning: 'Not connected to Telegram yet: ' + warn.join(', ') } : {}) };
}
/** For the admin panel: switch one on or off, or remove it. */
export async function adminSchedule(id: string, action: 'on' | 'off' | 'remove'): Promise<void> {
  await change((l) => {
    const s = l.find((x) => x.id === id);
    if (!s) throw new Error('That scheduled report is no longer there.');
    if (action === 'remove') l.splice(l.indexOf(s), 1);
    else { s.on = action === 'on'; if (s.on) s.lastDay = startDay(s.time); }
  });
}

/* --------------------------------------------------------------- sending -- */
function chatbotToken(): string {
  try { const s = JSON.parse(wb.kvGet('assistant', 'settings') || '{}'); return s.on ? String(s.botToken || '') : ''; } catch { return ''; }
}
const mimeOf = (filename: string) => (/\.xlsx$/i.test(filename) ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf');
async function sendFile(token: string, chatId: string, b: BuiltCustom): Promise<string> {
  const fd = new FormData();
  fd.append('chat_id', chatId);
  fd.append('caption', b.caption);
  fd.append('document', new Blob([new Uint8Array(b.file)], { type: mimeOf(b.filename) }), b.filename);
  try {
    const res = await fetch(TELEGRAM_API + '/bot' + token + '/sendDocument', { method: 'POST', body: fd, signal: AbortSignal.timeout(45000) });
    const j: any = await res.json().catch(() => null);
    return j && j.ok ? '' : String((j && j.description) || 'HTTP ' + res.status);
  } catch (e: any) { return 'Telegram could not be reached: ' + String(e && e.message || e); }
}
const PAUSED = 'not sent: Telegram notifications are paused';

/**
 * Make a scheduled report now and send it to its people: from the reports bot,
 * or, to someone who never opened that one, from the help chatbot's bot they
 * talk to. It is read with the access of the person who scheduled it, as long
 * as they still may schedule; otherwise it is not sent.
 */
export async function sendSchedule(s: Schedule): Promise<NonNullable<Schedule['last']>> {
  const entry = { at: new Date().toISOString(), ok: false, to: [] as string[], note: '' };
  const problems: string[] = [];
  try {
    if (!isSuper(s.by)) throw new Error('not sent: the account that scheduled it can no longer schedule reports');
    const tokens = [...new Set([reportsToken(), chatbotToken()].filter(Boolean))];
    if (!tokens.length) throw new Error('no Telegram bot is set up');
    const live = tokens.filter((t) => !isPausedToken(t));
    if (!live.length) throw new Error(PAUSED);
    const owner: Asker = { username: s.by, display: displayOf(s.by), role: 'admin', group: false, super: true };
    const built = await buildCustom(owner, s.spec, 'schedule:' + s.id);
    const all = people();
    for (const u of s.to) {
      const p = all.find((x) => x.username.toLowerCase() === u.toLowerCase());
      if (!p || !p.active) { problems.push(u + ': no such active user'); continue; }
      if (!p.chatId) { problems.push(p.display + ': has not connected Telegram'); continue; }
      let err = '';
      for (const t of live) { err = await sendFile(t, p.chatId, built); if (!err) break; }
      if (err) problems.push(p.display + ': ' + (/bot can't initiate|chat not found|bot was blocked/i.test(err) ? 'has not pressed Start on the bot yet (or blocked it)' : err));
      else entry.to.push(p.display);
    }
    entry.ok = entry.to.length > 0;
  } catch (e: any) { problems.push(String(e && e.message || e)); }
  entry.note = problems.join('; ').slice(0, 600);
  await change((l) => { const x = l.find((y) => y.id === s.id); if (x) x.last = entry; });
  return entry;
}

let busy = false;
/** Called by the scheduler every few seconds; sends what is due, each once a day, retrying a send that reached nobody. */
export async function customTick(log: { warn: (o: any, m: string) => void }): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const now = new Date(), today = isoDay(now), mins = now.getHours() * 60 + now.getMinutes();
    for (const s of schedules()) {
      if (!s.on || s.lastDay === today || !dueOn(s, now)) continue;
      const [h, m] = s.time.split(':').map(Number);
      if (mins < h * 60 + m) continue;
      const t = s.tries && s.tries.day === today ? s.tries : null;
      if (t && Date.now() - t.at < RETRY_MS) continue;
      const n = (t ? t.n : 0) + 1;
      /* Counted before it is made, so a restart mid-send cannot loop. */
      await change((l) => { const x = l.find((y) => y.id === s.id); if (x) x.tries = { day: today, n, at: Date.now() }; });
      const e = await sendSchedule(s);
      const finished = e.ok || n >= MAX_TRIES || e.note.startsWith(PAUSED) || /can no longer schedule/.test(e.note);
      await change((l) => {
        const x = l.find((y) => y.id === s.id);
        if (!x) return;
        if (finished) { x.lastDay = today; x.tries = undefined; }
        if (x.last && !e.ok) x.last.note = (e.note ? e.note + '; ' : '') + (finished ? (n >= MAX_TRIES ? 'gave up after ' + MAX_TRIES + ' tries' : 'not retried') : 'will try again in 15 minutes (' + n + ' of ' + MAX_TRIES + ')');
      });
      if (!e.ok || e.note) log.warn({ report: s.name, note: e.note }, 'scheduled custom report');
    }
  } catch (e: any) {
    log.warn({ err: String(e && e.message || e) }, 'scheduled custom reports');
  } finally { busy = false; }
}
