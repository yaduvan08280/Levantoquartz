/**
 * Custom reports, drawn. What goes in is already settled: the layout a person
 * asked for (title, colours, fonts, the order of the blocks) and the figures
 * the server read for it (assistant/reportdata.ts). Nothing here reads data or
 * invents a number; it only puts on the page what it is handed, and prints
 * under every table and chart what that block covers.
 *
 *   heading, text      words
 *   kpis               a row of big figures
 *   table              a grid, with totals, renamed headers, highlighted cells
 *   chart              bar, hbar, stacked, line, pie, donut: drawn from the
 *                      same table a table block would print
 *   image              a picture the person sent, or the logo
 *   page_break
 *
 * As a PDF (jsPDF, as the daily reports are) or an Excel workbook (the tables
 * and figures; a chart's numbers as a table).
 */
import fs from 'node:fs';
import path from 'node:path';
import { jsPDF } from 'jspdf';
import ExcelJS from 'exceljs';
import { config } from '../config.js';
import './build.js';                                   // registers the table plugin on jsPDF
import type { DataTable, Cell } from '../assistant/reportdata.js';

export type RGB = [number, number, number];
export interface Img { data: Buffer; kind: 'JPEG' | 'PNG'; w: number; h: number }

/* --------------------------------------------------------------- colour -- */
const NAMED: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#c0392b', green: '#2f7d48', blue: '#1f5fa8', navy: '#14213d', sky: '#3b9ad9',
  teal: '#12827c', cyan: '#1ba3b8', orange: '#e07b39', amber: '#d4a72c', yellow: '#e3c22b', gold: '#b8902a', purple: '#6b3fa0',
  violet: '#7c4dbd', pink: '#d9619e', magenta: '#b8347f', maroon: '#7a1f2b', brown: '#7a5230', grey: '#6e685c', gray: '#6e685c',
  silver: '#b9b4a8', charcoal: '#221f1a', ink: '#221f1a', cream: '#f6f2e7', beige: '#efe6d2', lime: '#7bb342', olive: '#6b7a2e',
  indigo: '#3f3d9c', coral: '#e8684a', turquoise: '#22a39f', mint: '#6fc6a4', lavender: '#a892d6', crimson: '#b0182b', slate: '#334155'
};
export function parseColor(v: unknown): RGB | null {
  let s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return null;
  if (NAMED[s.replace(/[\s_-]+/g, '')]) s = NAMED[s.replace(/[\s_-]+/g, '')];
  let m = /^#?([0-9a-f]{3})$/.exec(s);
  if (m) return [0, 1, 2].map((i) => parseInt(m![1][i] + m![1][i], 16)) as RGB;
  m = /^#?([0-9a-f]{6})$/.exec(s);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1].slice(i, i + 2), 16)) as RGB;
  m = /^rgb\(?\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)?$/.exec(s);
  if (m && [m[1], m[2], m[3]].every((x) => +x <= 255)) return [+m[1], +m[2], +m[3]];
  return null;
}
export const COLOUR_NAMES = Object.keys(NAMED);
const mix = (a: RGB, b: RGB, t: number): RGB => [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)) as RGB;
const luminance = (c: RGB) => (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) / 255;
const WHITE: RGB = [255, 255, 255], INK: RGB = [34, 31, 26];
/** Text that can be read on this background. */
const onColor = (bg: RGB): RGB => (luminance(bg) > 0.6 ? INK : [250, 248, 242]);

/* ---------------------------------------------------------------- fonts -- */
/*
 * Three families come with every PDF reader (helvetica, times, courier). More
 * are the TrueType files in server/extras/fonts, named Family-Regular.ttf and
 * Family-Bold.ttf; drop a pair in and it can be asked for by name.
 */
interface Face { name: string; builtin: boolean; regular?: string; bold?: string }
const BUILTIN: Face[] = [{ name: 'helvetica', builtin: true }, { name: 'times', builtin: true }, { name: 'courier', builtin: true }];
const ALIASES: Record<string, string> = { sans: 'helvetica', sansserif: 'helvetica', arial: 'helvetica', default: 'helvetica', serif: 'times',
  timesnewroman: 'times', roman: 'times', mono: 'courier', monospace: 'courier', typewriter: 'courier', couriernew: 'courier' };
let faces: Face[] | null = null;
const fontDir = () => path.join(config.root, 'extras', 'fonts');
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function allFaces(): Face[] {
  if (faces) return faces;
  const found = new Map<string, Face>();
  try {
    for (const f of fs.readdirSync(fontDir())) {
      const m = /^(.+)-(Regular|Bold)\.ttf$/i.exec(f);
      if (!m) continue;
      const face = found.get(m[1]) || { name: m[1], builtin: false };
      if (/regular/i.test(m[2])) face.regular = f; else face.bold = f;
      found.set(m[1], face);
    }
  } catch { /* no extra fonts: the three built in remain */ }
  faces = [...BUILTIN, ...[...found.values()].filter((f) => f.regular)];
  return faces;
}
const spaced = (n: string) => n.replace(/([a-z])([A-Z])/g, '$1 $2');
/** The font names a report may ask for. */
export const fontNames = () => allFaces().map((f) => (f.builtin ? f.name : spaced(f.name)));
export function findFont(v: unknown): Face | null {
  const q = squash(String(v || ''));
  if (!q) return null;
  const want = ALIASES[q] || q;
  const all = allFaces();
  return all.find((f) => squash(f.name) === want) || all.find((f) => squash(f.name).startsWith(want) || want.startsWith(squash(f.name))) || null;
}
const ttf = new Map<string, string>();
function useFace(doc: jsPDF, face: Face): void {
  if (face.builtin) return;
  const reg = (doc as any).__faces || ((doc as any).__faces = new Set<string>());
  if (reg.has(face.name)) return;
  reg.add(face.name);
  const load = (file: string) => { let b = ttf.get(file); if (!b) { b = fs.readFileSync(path.join(fontDir(), file)).toString('base64'); ttf.set(file, b); } return b; };
  doc.addFileToVFS(face.regular!, load(face.regular!));
  doc.addFont(face.regular!, face.name, 'normal');
  doc.addFont(face.regular!, face.name, 'italic');
  const bold = face.bold || face.regular!;
  if (bold !== face.regular) doc.addFileToVFS(bold, load(bold));
  doc.addFont(bold, face.name, 'bold');
  doc.addFont(bold, face.name, 'bolditalic');
}
/* The built-in fonts only know Western European letters: anything else would print as garbage. */
const PLAIN: Record<string, string> = { '\u2013': '-', '\u2014': '-', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2026': '...', '\u20b9': 'Rs ', '\u2022': '-', '\u00a0': ' ', '\u2192': '->', '\u2264': '<=', '\u2265': '>=', '\u2212': '-' };
function clean(face: Face, s: unknown): string {
  let t = String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, '');
  if (face.builtin) t = t.replace(/[^\u0000-\u00ff]/g, (c) => (PLAIN[c] !== undefined ? PLAIN[c] : '?'));
  return t;
}

/* ---------------------------------------------------------------- theme -- */
export interface Theme {
  accent: RGB; headerText: RGB; text: RGB; muted: RGB; heading: RGB; page: RGB | null; zebra: RGB | null; grid: RGB;
  palette: RGB[]; customPalette: boolean; font: Face; titleFont: Face; size: number; titleSize: number;
  tableStyle: 'grid' | 'striped' | 'plain'; titleAlign: 'left' | 'center'; headerStyle: 'bar' | 'band' | 'plain';
}
const hex = (s: string) => parseColor(s)!;
const PALETTE = ['#2f6db5', '#e07b39', '#3e9e6b', '#c0392b', '#8e5bb5', '#d4a72c', '#2aa3a3', '#7a6a58', '#d9619e', '#5d7a2e', '#4a5fc1', '#a3542d'].map(hex);
const PRESETS: Record<string, { accent: string; zebra: string; grid: string; headerStyle?: Theme['headerStyle'] }> = {
  classic: { accent: '#221f1a', zebra: '#faf8f2', grid: '#ddd8cc' },
  ocean: { accent: '#0b5fa5', zebra: '#f1f7fc', grid: '#cfdfee', headerStyle: 'band' },
  forest: { accent: '#2f7d48', zebra: '#f2f9f4', grid: '#cfe3d5', headerStyle: 'band' },
  sunset: { accent: '#c2410c', zebra: '#fdf5ef', grid: '#efd9cb', headerStyle: 'band' },
  royal: { accent: '#5b21b6', zebra: '#f6f2fc', grid: '#ddd2f0', headerStyle: 'band' },
  rose: { accent: '#be123c', zebra: '#fdf2f5', grid: '#f0cfd8', headerStyle: 'band' },
  slate: { accent: '#334155', zebra: '#f4f6f8', grid: '#d5dbe2', headerStyle: 'band' },
  gold: { accent: '#9a7b1c', zebra: '#fbf8ee', grid: '#e6dcbd', headerStyle: 'band' },
  mono: { accent: '#000000', zebra: '#f5f5f5', grid: '#cccccc' }
};
export const PRESET_NAMES = Object.keys(PRESETS);
export interface ThemeIn {
  preset?: string; accent?: string; header_text?: string; text?: string; muted?: string; heading?: string; background?: string;
  zebra?: string | boolean; grid?: string; palette?: string[]; font?: string; title_font?: string; font_size?: number | string; title_size?: number;
  table_style?: string; title_align?: string; header_style?: string;
}
/** A theme from what was asked for. Throws, readably, on a colour or font it does not know. */
export function makeTheme(t: ThemeIn = {}): Theme {
  const colour = (v: unknown, what: string): RGB | null => {
    if (v == null || v === '') return null;
    const c = parseColor(v);
    if (!c) throw new Error('"' + v + '" is not a colour I know for ' + what + '. Use a hex code like #1f5fa8, or a name: ' + COLOUR_NAMES.slice(0, 24).join(', ') + ' ...');
    return c;
  };
  const face = (v: unknown, what: string): Face | null => {
    if (v == null || v === '') return null;
    const f = findFont(v);
    if (!f) throw new Error('There is no font "' + v + '" for ' + what + '. Fonts: ' + fontNames().join(', ') + '.');
    return f;
  };
  const presetName = String(t.preset || 'classic').toLowerCase();
  const p = PRESETS[presetName];
  if (!p) throw new Error('There is no theme "' + t.preset + '". Themes: ' + PRESET_NAMES.join(', ') + '. Or give your own colours.');
  const accent = colour(t.accent, 'the accent') || hex(p.accent);
  const page = colour(t.background, 'the background');
  const dark = !!page && luminance(page) < 0.45;
  const text = colour(t.text, 'the text') || (dark ? [245, 243, 238] as RGB : INK);
  const base = page || WHITE;
  const custom = !!t.accent || !!page;
  const zebra = t.zebra === false || String(t.zebra).toLowerCase() === 'none' ? null
    : (typeof t.zebra === 'string' && t.zebra ? colour(t.zebra, 'the alternate rows') : null) || (custom ? mix(base, accent, 0.07) : hex(p.zebra));
  const size = typeof t.font_size === 'number' ? t.font_size : ({ small: 8, normal: 9, large: 10.5, xlarge: 12 } as Record<string, number>)[String(t.font_size || 'normal').toLowerCase()] || 9;
  const font = face(t.font, 'the report') || BUILTIN[0];
  const palette = Array.isArray(t.palette) && t.palette.length ? t.palette.map((c) => colour(c, 'the chart colours')!).filter(Boolean) : [];
  const style = String(t.table_style || 'grid').toLowerCase(), align = String(t.title_align || 'left').toLowerCase(), hs = String(t.header_style || p.headerStyle || 'bar').toLowerCase();
  return {
    accent, headerText: colour(t.header_text, 'the header text') || onColor(accent), text,
    muted: colour(t.muted, 'the small print') || mix(text, base, 0.42), heading: colour(t.heading, 'the headings') || text,
    page, zebra, grid: colour(t.grid, 'the lines') || (custom ? mix(base, text, 0.18) : hex(p.grid)),
    palette: palette.length ? palette : PALETTE, customPalette: palette.length > 0, font, titleFont: face(t.title_font, 'the title') || font,
    size: Math.max(6.5, Math.min(14, size)), titleSize: Math.max(11, Math.min(34, Number(t.title_size) || 17)),
    tableStyle: style === 'striped' || style === 'plain' ? style : 'grid', titleAlign: align === 'center' || align === 'centre' ? 'center' : 'left',
    headerStyle: hs === 'band' || hs === 'plain' ? hs : 'bar'
  };
}

/* --------------------------------------------------------------- blocks -- */
export interface Highlight { column?: string | number; op: string; value?: unknown; color?: RGB | null; fill?: RGB | null; bold?: boolean }
export type Block =
  | { type: 'heading'; text: string; color?: RGB | null }
  | { type: 'text'; text: string; align?: string; color?: RGB | null; bold?: boolean; italic?: boolean; size?: number }
  | { type: 'kpis'; items: { label: string; value: string; sub?: string; color?: RGB | null }[] }
  | { type: 'table'; title?: string; table: DataTable; highlight?: Highlight[] }
  | { type: 'chart'; kind: ChartKind; title?: string; table: DataTable; showValues?: boolean; height?: number }
  | { type: 'image'; img: Img; width?: number; align?: string; caption?: string }
  | { type: 'page_break' };
export type ChartKind = 'bar' | 'hbar' | 'stacked' | 'line' | 'pie' | 'donut';
export const CHART_KINDS: ChartKind[] = ['bar', 'hbar', 'stacked', 'line', 'pie', 'donut'];
export interface Doc {
  title: string; subtitle: string[]; orientation: 'portrait' | 'landscape'; page: 'a4' | 'a3' | 'letter';
  theme: Theme; logo?: Img | null; logoPosition: 'left' | 'right'; headerRight: string; footer: string; madeAt: Date; blocks: Block[];
}

/* -------------------------------------------------------------- numbers -- */
export function fmt(v: Cell, percent = false): string {
  if (v == null || v === '') return percent ? '-' : '';
  if (typeof v !== 'number') return String(v);
  if (percent) return v.toFixed(1) + '%';
  return Number.isInteger(v) ? v.toLocaleString('en-IN') : v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const stamp = (d: Date) => d.getDate() + ' ' + MON[d.getMonth()] + ' ' + d.getFullYear() + ', ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');

/* ------------------------------------------------------------------ pdf -- */
const M = 36;
interface R { doc: jsPDF; d: Doc; th: Theme; y: number; W: number; H: number; bottom: number }
const setFont = (r: R, bold = false, italic = false, face = r.th.font) => { useFace(r.doc, face); r.doc.setFont(face.name, bold ? (italic ? 'bolditalic' : 'bold') : italic ? 'italic' : 'normal'); };
const txt = (r: R, s: unknown, face = r.th.font) => clean(face, s);
function paintPage(r: R): void {
  if (!r.th.page) return;
  r.doc.setFillColor(...r.th.page); r.doc.rect(0, 0, r.W, r.H, 'F');
}
function newPage(r: R): void { r.doc.addPage(); paintPage(r); r.y = M + 4; }
function ensure(r: R, h: number): void { if (r.y + h > r.bottom) newPage(r); }
function picture(r: R, img: Img, x: number, y: number, w: number, h: number): void {
  r.doc.addImage('data:image/' + (img.kind === 'PNG' ? 'png' : 'jpeg') + ';base64,' + img.data.toString('base64'), img.kind, x, y, w, h, undefined, 'FAST');
}
const fit = (img: Img, maxW: number, maxH: number) => { const k = Math.min(maxW / img.w, maxH / img.h); return { w: img.w * k, h: img.h * k }; };

function header(r: R): void {
  const { doc, d, th } = r;
  const tf = th.titleFont;
  useFace(doc, tf);
  const logo = d.logo ? fit(d.logo, 150, 46) : null;
  const band = th.headerStyle === 'band';
  const textX = M + (logo && d.logoPosition === 'left' ? logo.w + 12 : 0);
  const rightW = logo && d.logoPosition === 'right' ? logo.w + 12 : 0;
  const room = r.W - M - rightW - textX;
  doc.setFont(tf.name, 'bold'); doc.setFontSize(th.titleSize);
  const centre = th.titleAlign === 'center';
  const titleLines: string[] = doc.splitTextToSize(clean(tf, d.title), centre ? r.W - 2 * M - 2 * Math.max(textX - M, rightW) : room).slice(0, 3);
  setFont(r); doc.setFontSize(th.size + 0.5);
  const subLines: string[] = d.subtitle.flatMap((s) => doc.splitTextToSize(txt(r, s), room) as string[]).slice(0, 4);
  const top = band ? 22 : th.headerStyle === 'bar' ? 26 : 20;
  const titleH = titleLines.length * th.titleSize * 1.15, subH = subLines.length * (th.size + 4);
  const blockH = Math.max(titleH + subH + (subLines.length ? 4 : 0), logo ? logo.h : 0);
  const bandH = top + blockH + 14;
  if (band) { doc.setFillColor(...th.accent); doc.rect(0, 0, r.W, bandH, 'F'); }
  else if (th.headerStyle === 'bar') { doc.setFillColor(...th.accent); doc.rect(0, 0, r.W, 6, 'F'); }
  const ink = band ? th.headerText : th.text, soft = band ? mix(th.headerText, th.accent, 0.25) : th.muted;
  if (logo) picture(r, d.logo!, d.logoPosition === 'left' ? M : r.W - M - logo.w, top, logo.w, logo.h);
  doc.setFont(tf.name, 'bold'); doc.setFontSize(th.titleSize); doc.setTextColor(...ink);
  let y = top + th.titleSize * 0.85;
  for (const l of titleLines) { doc.text(l, centre ? r.W / 2 : textX, y, { align: centre ? 'center' : 'left' }); y += th.titleSize * 1.15; }
  setFont(r); doc.setFontSize(th.size + 0.5); doc.setTextColor(...soft);
  y += 2;
  for (const l of subLines) { doc.text(l, centre ? r.W / 2 : textX, y, { align: centre ? 'center' : 'left' }); y += th.size + 4; }
  if (d.headerRight && !(logo && d.logoPosition === 'right') && !centre) {
    doc.setFontSize(th.size); doc.text(txt(r, d.headerRight), r.W - M, top + th.titleSize * 0.85, { align: 'right' });
  }
  r.y = bandH + (band ? 12 : 4);
}

function footers(r: R): void {
  const { doc, th } = r;
  const n = doc.getNumberOfPages();
  const left = [r.d.footer, 'Figures read from Slabworks on ' + stamp(r.d.madeAt)].filter(Boolean).join('  -  ');
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    doc.setDrawColor(...th.grid); doc.setLineWidth(0.5); doc.line(M, r.H - 30, r.W - M, r.H - 30);
    setFont(r); doc.setFontSize(7.5); doc.setTextColor(...th.muted);
    doc.text(txt(r, left).slice(0, 160), M, r.H - 19);
    doc.text('Page ' + i + ' of ' + n, r.W - M, r.H - 19, { align: 'right' });
  }
}

/** A block's own title and, in small print, what its figures cover. Returns the height it took. */
function caption(r: R, title: string | undefined, table: DataTable | null, keepWith: number): void {
  const { doc, th } = r;
  setFont(r); doc.setFontSize(7.5);
  const small = table ? [table.scope + (table.matched || table.matched === 0 ? '' : ''), table.note || ''].filter(Boolean).join('  ') : '';
  const smallLines: string[] = small ? doc.splitTextToSize(txt(r, small), r.W - 2 * M) : [];
  ensure(r, (title ? th.size + 8 : 0) + smallLines.length * 9.5 + keepWith);
  if (title) {
    setFont(r, true); doc.setFontSize(th.size + 2); doc.setTextColor(...th.heading);
    doc.text(txt(r, title), M, r.y + th.size + 1);
    r.y += th.size + 7;
  }
  if (smallLines.length) {
    setFont(r); doc.setFontSize(7.5); doc.setTextColor(...th.muted);
    for (const l of smallLines) { doc.text(l, M, r.y + 7); r.y += 9.5; }
    r.y += 2;
  }
}

/* ---- words ---- */
function heading(r: R, b: Extract<Block, { type: 'heading' }>): void {
  const { doc, th } = r;
  setFont(r, true); doc.setFontSize(th.size + 4);
  const lines: string[] = doc.splitTextToSize(txt(r, b.text), r.W - 2 * M);
  r.y += 8;
  ensure(r, lines.length * (th.size + 7) + 50);
  doc.setTextColor(...(b.color || th.heading));
  setFont(r, true); doc.setFontSize(th.size + 4);
  for (const l of lines) { doc.text(l, M, r.y + th.size + 3); r.y += th.size + 7; }
  doc.setDrawColor(...th.accent); doc.setLineWidth(1.2); doc.line(M, r.y + 1, M + 28, r.y + 1);
  r.y += 8;
}
function words(r: R, b: Extract<Block, { type: 'text' }>): void {
  const { doc, th } = r;
  const size = Math.max(6.5, Math.min(22, Number(b.size) || th.size + 1));
  const align = /cent/i.test(String(b.align)) ? 'center' : /right/i.test(String(b.align)) ? 'right' : 'left';
  const x = align === 'center' ? r.W / 2 : align === 'right' ? r.W - M : M;
  for (const para of String(b.text).split(/\n/)) {
    setFont(r, !!b.bold, !!b.italic); doc.setFontSize(size);
    const lines: string[] = para.trim() ? doc.splitTextToSize(txt(r, para), r.W - 2 * M) : [''];
    for (const l of lines) {
      ensure(r, size + 4);
      setFont(r, !!b.bold, !!b.italic); doc.setFontSize(size); doc.setTextColor(...(b.color || th.text));
      doc.text(l, x, r.y + size, { align });
      r.y += size + 4;
    }
  }
  r.y += 5;
}

/* ---- figures ---- */
function kpis(r: R, b: Extract<Block, { type: 'kpis' }>): void {
  const { doc, th } = r;
  const per = Math.min(b.items.length, r.d.orientation === 'landscape' ? 6 : 4) || 1;
  const gap = 10, w = (r.W - 2 * M - gap * (per - 1)) / per;
  const base = th.page || WHITE;
  for (let i = 0; i < b.items.length; i += per) {
    const row = b.items.slice(i, i + per);
    /* A label that takes two lines makes the whole row of tiles taller, so nothing overlaps. */
    setFont(r); doc.setFontSize(8.5);
    const tall = row.some((k) => (doc.splitTextToSize(txt(r, k.label), w - 22) as string[]).length > 1);
    const h = 56 + (tall ? 10 : 0) + (row.some((k) => k.sub) ? 8 : 0);
    ensure(r, h + 10);
    row.forEach((k, j) => {
      const x = M + j * (w + gap);
      doc.setFillColor(...mix(base, th.accent, 0.08)); doc.roundedRect(x, r.y, w, h, 5, 5, 'F');
      doc.setFillColor(...(k.color || th.accent)); doc.rect(x, r.y + 8, 3, h - 16, 'F');
      setFont(r, true);
      let size = 20; doc.setFontSize(size);
      const v = txt(r, k.value);
      while (size > 10 && doc.getTextWidth(v) > w - 24) doc.setFontSize(--size);
      doc.setTextColor(...(k.color || (luminance(th.accent) < 0.75 || th.page ? (th.page && luminance(th.page) < 0.45 ? th.text : th.accent) : th.text)));
      doc.text(v, x + 13, r.y + 28);
      setFont(r); doc.setFontSize(8.5); doc.setTextColor(...th.text);
      doc.text((doc.splitTextToSize(txt(r, k.label), w - 22) as string[]).slice(0, 2), x + 13, r.y + 42);
      if (k.sub) { doc.setFontSize(7); doc.setTextColor(...th.muted); doc.text((doc.splitTextToSize(txt(r, k.sub), w - 22) as string[])[0] || '', x + 13, r.y + h - 7); }
    });
    r.y += h + 10;
  }
  r.y += 2;
}

/* ---- tables ---- */
function hit(h: Highlight, raw: Cell): boolean {
  const op = String(h.op || 'eq').toLowerCase();
  const a = String(raw == null ? '' : raw).trim().toLowerCase(), v = String(h.value == null ? '' : h.value).trim().toLowerCase();
  if (op === 'eq') return typeof raw === 'number' && isFinite(Number(v)) && v !== '' ? raw === Number(v) : a === v;
  if (op === 'ne') return a !== v;
  if (op === 'contains') return a.includes(v);
  const x = typeof raw === 'number' ? raw : parseFloat(a.replace(/[^0-9.\-]/g, '')), y = parseFloat(v.replace(/[^0-9.\-]/g, ''));
  if (!isFinite(x) || !isFinite(y)) return false;
  return op === 'gt' ? x > y : op === 'gte' ? x >= y : op === 'lt' ? x < y : op === 'lte' ? x <= y : false;
}
function highlightColumns(t: DataTable, h: Highlight): number[] {
  if (h.column == null || h.column === '' || h.column === '*' || String(h.column).toLowerCase() === 'all') return t.columns.map((_, i) => i).filter((i) => i >= t.labels);
  if (typeof h.column === 'number') return [h.column];
  const want = String(h.column).trim().toLowerCase();
  const i = t.columns.findIndex((c) => c.toLowerCase() === want);
  return [i >= 0 ? i : t.columns.findIndex((c) => c.toLowerCase().includes(want))].filter((x) => x >= 0);
}
function table(r: R, b: Extract<Block, { type: 'table' }>): void {
  const { doc, th } = r;
  const t = b.table;
  caption(r, b.title, t, 60);
  if (!t.rows.length) {
    setFont(r, false, true); doc.setFontSize(th.size); doc.setTextColor(...th.muted);
    doc.text('Nothing matches.', M, r.y + th.size); r.y += th.size + 12;
    return;
  }
  const isPct = (c: number) => t.percentColumns.includes(c);
  /* Figures to the right: the value columns, and any column of a list that holds only numbers. */
  const allNumbers = (i: number) => { let n = 0; for (const row of t.rows) { const v = row[i]; if (v == null || v === '') continue; if (typeof v !== 'number') return false; n++; } return n > 0; };
  const right = t.columns.map((_, i) => i).filter((i) => i >= t.labels || allNumbers(i));
  const cols = t.columns.length;
  const size = Math.max(6.5, th.size - (cols > 11 ? 2 : cols > 8 ? 1 : 0));
  const rules = (b.highlight || []).map((h) => ({ h, cols: highlightColumns(t, h) }));
  const line = th.tableStyle === 'grid' ? 0.4 : 0;
  const colStyles: Record<number, any> = {};
  useFace(doc, th.font);
  const face = th.font;
  const pad = size > 8 ? 4 : 3;
  /* Figures take the width they need and the labels take the rest, when that leaves the labels room. */
  doc.setFont(face.name, 'bold'); doc.setFontSize(size);
  const need = right.map((i) => Math.max(40, ...[t.columns[i], ...t.rows.slice(0, 400).map((row) => fmt(row[i], isPct(i))), t.total ? fmt(t.total[i], isPct(i)) : '']
    .map((v) => doc.getTextWidth(clean(face, v)) + pad * 2 + 6)));
  const fixed = t.labels > 0 && need.reduce((a, b2) => a + b2, 0) <= (r.W - 2 * M) - t.labels * 70;
  right.forEach((i, k) => { colStyles[i] = { halign: 'right', ...(fixed ? { cellWidth: need[k] } : {}) }; });
  (doc as any).autoTable({
    startY: r.y + 2, margin: { left: M, right: M, top: M + 4, bottom: 44 },
    head: [t.columns.map((c) => clean(face, c))],
    /* Grouped: a name that repeats down a leading column is printed once, at the top of its group. */
    body: t.rows.map((row, r) => row.map((v, c) => {
      const text = clean(face, fmt(v, isPct(c)));
      if (c >= t.labels - 1 || t.labels < 2 || !(t.labels < t.columns.length)) return text;
      const same = r > 0 && t.rows[r - 1].slice(0, c + 1).every((x, k) => String(x) === String(row[k]));
      return same ? '' : { content: text, styles: { fontStyle: 'bold' } };
    })),
    foot: t.total ? [t.total.map((v, c) => clean(face, fmt(v, isPct(c))))] : undefined, showFoot: 'lastPage',
    theme: 'plain',
    styles: { font: face.name, fontSize: size, cellPadding: pad, textColor: th.text, lineColor: th.grid, lineWidth: line, overflow: 'linebreak' },
    headStyles: { fillColor: th.accent, textColor: th.headerText, fontStyle: 'bold', halign: 'left', lineWidth: 0 },
    footStyles: { fillColor: mix(th.page || WHITE, th.accent, 0.14), textColor: th.text, fontStyle: 'bold', lineWidth: line },
    alternateRowStyles: th.zebra ? { fillColor: th.zebra } : {},
    columnStyles: colStyles,
    willDrawPage: (d: any) => { if (d.pageNumber > 1) paintPage(r); },
    didParseCell: (d: any) => {
      if (right.includes(d.column.index) && d.section !== 'body') d.cell.styles.halign = 'right';
      if (th.tableStyle !== 'grid' && d.section === 'body') { d.cell.styles.lineWidth = { bottom: 0.4 }; }
      if (d.section !== 'body' || !rules.length) return;
      const raw = t.rows[d.row.index] ? t.rows[d.row.index][d.column.index] : null;
      for (const { h, cols: cs } of rules) {
        if (!cs.includes(d.column.index) || !hit(h, raw)) continue;
        if (h.color) d.cell.styles.textColor = h.color;
        if (h.fill) { d.cell.styles.fillColor = h.fill; if (!h.color) d.cell.styles.textColor = onColor(h.fill); }
        if (h.bold !== false) d.cell.styles.fontStyle = 'bold';
      }
    }
  });
  r.y = (doc as any).lastAutoTable.finalY + 12;
}

/* ---- charts ---- */
const GRADE_COLOURS: Record<string, string> = { a: '#2f7d48', b: '#d4a72c', c: '#c0392b', 'a#': '#8fc79c', 'b#': '#ead58a', 'c#': '#e8a59c', sample: '#6b8fc9', e: '#5b5548', 'pending q.c.': '#8c8779', pending: '#8c8779', 'not dispatched': '#8c8779', dispatched: '#2f6db5',
  'q.c. done': '#2f7d48', day: '#e3a53a', night: '#34496e' };
function seriesColour(th: Theme, name: string, i: number, single: boolean): RGB {
  if (!th.customPalette) {
    const g = GRADE_COLOURS[name.trim().toLowerCase()];
    if (g) return hex(g);
    if (single) return luminance(th.accent) < 0.2 ? hex('#2f6db5') : th.accent;
  }
  return th.palette[i % th.palette.length];
}
function niceScale(min: number, max: number): { lo: number; hi: number; step: number } {
  if (max <= min) max = min + 1;
  const raw = (max - min) / 5, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag, step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
  return { lo: Math.floor(min / step) * step, hi: Math.ceil(max / step) * step, step };
}
const short = (v: number) => (Math.abs(v) >= 1e7 ? (v / 1e7).toFixed(1).replace(/\.0$/, '') + ' Cr' : Math.abs(v) >= 1e5 ? (v / 1e5).toFixed(1).replace(/\.0$/, '') + ' L' : fmt(Math.round(v * 100) / 100));
const tidyLabel = (s: string) => s.replace(/ \d{4} \((\w{3})\)$/, '').replace(/ \((\w{3})\)$/, '');   // "21 Dec 2026 (Mon)" -> "21 Dec"
interface Series { name: string; values: number[]; colour: RGB }
function chartData(th: Theme, t: DataTable): { cats: string[]; series: Series[] } {
  const idx = t.columns.map((_, i) => i).filter((i) => i >= t.labels && !t.percentColumns.includes(i) && !(t.hasTotalColumn && i === t.columns.length - 1));
  const cats = t.rows.map((row) => tidyLabel(row.slice(0, t.labels).map((v) => String(v == null ? '' : v)).filter(Boolean).join(' | ')) || '(blank)');
  const series = idx.map((c, i) => ({ name: t.columns[c], values: t.rows.map((row) => (typeof row[c] === 'number' ? (row[c] as number) : 0)), colour: seriesColour(th, t.columns[c], i, idx.length === 1) }));
  return { cats, series };
}
function legend(r: R, items: { name: string; colour: RGB }[]): void {
  const { doc, th } = r;
  setFont(r); doc.setFontSize(8);
  let x = M, y = r.y + 8;
  for (const it of items) {
    const label = txt(r, it.name), w = doc.getTextWidth(label) + 22;
    if (x + w > r.W - M && x > M) { x = M; y += 12; }
    doc.setFillColor(...it.colour); doc.rect(x, y - 6.5, 8, 8, 'F');
    doc.setTextColor(...th.text); doc.text(label, x + 11, y);
    x += w;
  }
  r.y = y + 8;
}
function clip(doc: jsPDF, s: string, maxW: number): string {
  if (doc.getTextWidth(s) <= maxW) return s;
  let t = s;
  while (t.length > 2 && doc.getTextWidth(t + '..') > maxW) t = t.slice(0, -1);
  return t + '..';
}

const SIN = Math.sin(40 * Math.PI / 180), COS = Math.cos(40 * Math.PI / 180);
function axisChart(r: R, b: Extract<Block, { type: 'chart' }>, cats: string[], series: Series[]): void {
  const { doc, th } = r;
  const stacked = b.kind === 'stacked', isLine = b.kind === 'line';
  const totals = cats.map((_, i) => series.reduce((n, s) => n + Math.max(0, s.values[i]), 0));
  const all = series.flatMap((s) => s.values);
  const sc = niceScale(Math.min(0, ...(stacked ? [0] : all)), Math.max(...(stacked ? totals : all), 0));
  const h = Math.max(120, Math.min(420, Number(b.height) || 210));
  setFont(r); doc.setFontSize(7.5);
  const ticks: number[] = []; for (let v = sc.lo; v <= sc.hi + sc.step / 2; v += sc.step) ticks.push(Math.abs(v) < sc.step / 1e6 ? 0 : v);
  const axisW = Math.max(...ticks.map((v) => doc.getTextWidth(short(v)))) + 8;
  const x0 = M + axisW, plotW = r.W - M - x0 - 4;
  const slot = plotW / cats.length;
  const maxLabel = Math.max(...cats.map((c) => doc.getTextWidth(txt(r, c))));
  const rotate = maxLabel > slot - 4;
  const every = isLine || rotate ? Math.max(1, Math.ceil(11 / Math.max(slot, 0.01))) : 1;       // thin the labels when they would overlap
  const labelH = rotate ? Math.min(74, maxLabel * SIN + 12) : 14;
  if (series.length > 1) legend(r, series.map((s) => ({ name: s.name, colour: s.colour })));
  const top = r.y + 8, bottom = top + h;
  const yOf = (v: number) => bottom - (v - sc.lo) / (sc.hi - sc.lo) * h;
  doc.setLineWidth(0.4);
  for (const v of ticks) {
    doc.setDrawColor(...(v === 0 ? mix(th.grid, th.text, 0.4) : th.grid)); doc.line(x0, yOf(v), x0 + plotW, yOf(v));
    doc.setTextColor(...th.muted); doc.text(short(v), x0 - 5, yOf(v) + 2.5, { align: 'right' });
  }
  const bars = cats.length * (stacked || isLine ? 1 : series.length);
  const showValues = b.showValues !== false && (b.showValues === true || bars <= 26);
  const valueText = (v: number, x: number, y: number) => { doc.setFontSize(7); doc.setTextColor(...th.text); doc.text(fmt(Math.round(v * 100) / 100), x, y, { align: 'center' }); };
  if (isLine) {
    for (const s of series) {
      doc.setDrawColor(...s.colour); doc.setLineWidth(1.4);
      for (let i = 1; i < cats.length; i++) doc.line(x0 + slot * (i - 0.5), yOf(s.values[i - 1]), x0 + slot * (i + 0.5), yOf(s.values[i]));
      doc.setFillColor(...s.colour);
      if (cats.length <= 80) s.values.forEach((v, i) => doc.circle(x0 + slot * (i + 0.5), yOf(v), 2, 'F'));
      if (showValues && series.length === 1) s.values.forEach((v, i) => valueText(v, x0 + slot * (i + 0.5), yOf(v) - 5));
    }
  } else {
    const gw = slot * (cats.length > 30 ? 0.86 : 0.7), bw = stacked ? gw : gw / series.length;
    cats.forEach((_, i) => {
      let acc = 0;
      series.forEach((s, j) => {
        const v = s.values[i];
        const x = x0 + slot * i + (slot - gw) / 2 + (stacked ? 0 : bw * j);
        doc.setFillColor(...s.colour);
        if (stacked) {
          if (v > 0) { doc.rect(x, yOf(acc + v), bw, yOf(acc) - yOf(acc + v), 'F'); acc += v; }
        } else {
          const y1 = yOf(Math.max(v, 0)), y2 = yOf(Math.min(v, 0));
          if (y2 - y1 > 0) doc.rect(x, y1, Math.max(bw - (series.length > 1 ? 1 : 0), 0.6), y2 - y1, 'F');
          if (showValues) valueText(v, x + bw / 2, (v >= 0 ? y1 : y2 + 8) - 2.5);
        }
      });
      if (stacked && showValues) valueText(totals[i], x0 + slot * (i + 0.5), yOf(totals[i]) - 2.5);
    });
  }
  setFont(r); doc.setFontSize(7.5); doc.setTextColor(...th.muted);
  cats.forEach((c, i) => {
    if (i % every) return;
    const x = x0 + slot * (i + 0.5);
    if (rotate) {
      /* Ends under its bar, reading up to the right. */
      const label = clip(doc, txt(r, c), (labelH - 10) / SIN), w = doc.getTextWidth(label);
      doc.text(label, x + 2 - w * COS, bottom + 9 + w * SIN, { angle: 40 });
    }
    else doc.text(clip(doc, txt(r, c), slot * every - 2), x, bottom + 10, { align: 'center' });
  });
  r.y = bottom + labelH + 8;
}

function hbarChart(r: R, cats: string[], series: Series[], showValuesOpt: boolean | undefined): { shown: number } {
  const { doc, th } = r;
  setFont(r); doc.setFontSize(8);
  const labelW = Math.min((r.W - 2 * M) * 0.38, Math.max(...cats.map((c) => doc.getTextWidth(txt(r, c)))) + 8);
  const barH = series.length > 1 ? 8 : 11, rowH = barH * series.length + 6;
  if (series.length > 1) legend(r, series.map((s) => ({ name: s.name, colour: s.colour })));
  const max = Math.max(...series.flatMap((s) => s.values), 0);
  const sc = niceScale(0, max);
  const x0 = M + labelW, plotW = r.W - M - x0 - 34;
  let shown = 0;
  const axis = () => {
    doc.setFontSize(7); doc.setTextColor(...th.muted);
    for (let v = sc.lo; v <= sc.hi + sc.step / 2; v += sc.step) doc.text(short(v), x0 + (v - sc.lo) / (sc.hi - sc.lo) * plotW, r.y + 7, { align: 'center' });
    r.y += 11;
  };
  axis();
  cats.forEach((c, i) => {
    if (r.y + rowH > r.bottom) { newPage(r); axis(); }
    doc.setDrawColor(...th.grid); doc.setLineWidth(0.3); doc.line(x0, r.y, x0, r.y + rowH);
    setFont(r); doc.setFontSize(8); doc.setTextColor(...th.text);
    doc.text(clip(doc, txt(r, c), labelW - 6), x0 - 5, r.y + rowH / 2 + 2.8, { align: 'right' });
    series.forEach((s, j) => {
      const v = Math.max(0, s.values[i]), w = v / (sc.hi - sc.lo) * plotW, y = r.y + 3 + j * barH;
      doc.setFillColor(...s.colour); if (w > 0) doc.rect(x0, y, Math.max(w, 0.6), barH - 1.5, 'F');
      if (showValuesOpt !== false) { doc.setFontSize(7); doc.setTextColor(...th.text); doc.text(fmt(Math.round(s.values[i] * 100) / 100), x0 + w + 3, y + barH / 2 + 1.6); }
    });
    r.y += rowH; shown++;
  });
  r.y += 10;
  return { shown };
}

function pieChart(r: R, b: Extract<Block, { type: 'chart' }>, cats: string[], s: Series): void {
  const { doc, th } = r;
  /* The ten largest slices; the rest are one true "Others" slice, never dropped. */
  let items = cats.map((c, i) => ({ name: c, v: s.values[i] })).filter((x) => x.v > 0).sort((a, b2) => b2.v - a.v);
  if (items.length > 10) { const rest = items.slice(9); items = [...items.slice(0, 9), { name: 'Others (' + rest.length + ')', v: rest.reduce((n, x) => n + x.v, 0) }]; }
  const total = items.reduce((n, x) => n + x.v, 0);
  const h = Math.max(150, Math.min(300, Number(b.height) || 180));
  if (!total) { setFont(r, false, true); doc.setFontSize(th.size); doc.setTextColor(...th.muted); doc.text('Nothing to chart.', M, r.y + th.size); r.y += th.size + 12; return; }
  const rad = h / 2 - 8, cx = M + rad + 14, cy = r.y + h / 2;
  let a = -Math.PI / 2;
  items.forEach((it, i) => {
    const colour = seriesColour(th, it.name, i, false);
    const sweep = it.v / total * Math.PI * 2, steps = Math.max(2, Math.ceil(sweep / 0.05));
    const pts: [number, number][] = [[cx, cy]];
    for (let k = 0; k <= steps; k++) pts.push([cx + rad * Math.cos(a + sweep * k / steps), cy + rad * Math.sin(a + sweep * k / steps)]);
    const deltas = pts.slice(1).map((p, k) => [p[0] - pts[k][0], p[1] - pts[k][1]]);
    doc.setFillColor(...colour); doc.setDrawColor(...(th.page || WHITE)); doc.setLineWidth(items.length > 1 ? 1 : 0);
    doc.lines(deltas, cx, cy, [1, 1], items.length > 1 ? 'FD' : 'F', true);
    (it as any).colour = colour;
    a += sweep;
  });
  if (b.kind === 'donut') {
    doc.setFillColor(...(th.page || WHITE)); doc.circle(cx, cy, rad * 0.55, 'F');
    setFont(r, true); doc.setFontSize(13); doc.setTextColor(...th.text); doc.text(fmt(Math.round(total * 100) / 100), cx, cy + 2, { align: 'center' });
    setFont(r); doc.setFontSize(7.5); doc.setTextColor(...th.muted); doc.text('Total', cx, cy + 13, { align: 'center' });
  }
  const lx = cx + rad + 26, lw = r.W - M - lx;
  let ly = Math.max(r.y + 10, cy - items.length * 8);
  for (const it of items) {
    doc.setFillColor(...(it as any).colour as RGB); doc.rect(lx, ly - 7, 8.5, 8.5, 'F');
    const figure = fmt(Math.round(it.v * 100) / 100) + '  (' + (it.v / total * 100).toFixed(1) + '%)';
    setFont(r, true); doc.setFontSize(8.5); doc.setTextColor(...th.text);
    const fw = doc.getTextWidth(figure);
    doc.text(figure, lx + lw, ly, { align: 'right' });
    setFont(r); doc.text(clip(doc, txt(r, it.name), lw - fw - 22), lx + 13, ly);
    ly += 15;
  }
  r.y += h + 10;
}

function chart(r: R, b: Extract<Block, { type: 'chart' }>): void {
  const { doc, th } = r;
  const t = b.table;
  let { cats, series } = chartData(th, t);
  const pie = b.kind === 'pie' || b.kind === 'donut';
  const max = b.kind === 'hbar' ? 60 : b.kind === 'line' ? 200 : 60;
  let cut = '';
  if (!pie && cats.length > max) {
    cut = 'The chart shows the first ' + max + ' of ' + cats.length + '.';
    cats = cats.slice(0, max); series = series.map((s) => ({ ...s, values: s.values.slice(0, max) }));
  }
  /* Title, small print and drawing stay on one page. */
  const drawing = !cats.length ? 30 : pie ? Math.max(150, Math.min(300, Number(b.height) || 180)) + 16
    : b.kind === 'hbar' ? Math.min(cats.length, 6) * 17 + 40 : Math.max(120, Math.min(420, Number(b.height) || 210)) + 112;
  caption(r, b.title, { ...t, note: [t.note, cut].filter(Boolean).join(' ') || undefined }, Math.min(drawing, r.bottom - M - 60));
  if (!cats.length || !series.length) {
    setFont(r, false, true); doc.setFontSize(th.size); doc.setTextColor(...th.muted);
    doc.text('Nothing to chart.', M, r.y + th.size); r.y += th.size + 12;
    return;
  }
  if (pie) pieChart(r, b, cats, series[0]);
  else if (b.kind === 'hbar') hbarChart(r, cats, series, b.showValues);
  else axisChart(r, b, cats, series);
  r.y += 6;
}

/* ---- pictures ---- */
function image(r: R, b: Extract<Block, { type: 'image' }>): void {
  const { doc, th } = r;
  const full = r.W - 2 * M;
  const frac = Number(b.width) > 0 ? Math.min(1, Number(b.width) > 1 ? Number(b.width) / 100 : Number(b.width)) : 0;
  const size = fit(b.img, frac ? full * frac : Math.min(full, b.img.w * 0.75), frac ? 1e9 : 320);
  if (size.h > r.bottom - M - 30) { const k = (r.bottom - M - 30) / size.h; size.w *= k; size.h *= k; }
  ensure(r, size.h + (b.caption ? 16 : 6));
  const x = /right/i.test(String(b.align)) ? r.W - M - size.w : /left/i.test(String(b.align)) ? M : (r.W - size.w) / 2;
  picture(r, b.img, x, r.y, size.w, size.h);
  r.y += size.h + 6;
  if (b.caption) { setFont(r, false, true); doc.setFontSize(8); doc.setTextColor(...th.muted); doc.text(txt(r, b.caption), r.W / 2, r.y + 6, { align: 'center' }); r.y += 14; }
  r.y += 4;
}

export function renderPdf(d: Doc): Buffer {
  const doc = new jsPDF({ unit: 'pt', format: d.page, orientation: d.orientation });
  const r: R = { doc, d, th: d.theme, y: 0, W: doc.internal.pageSize.getWidth(), H: doc.internal.pageSize.getHeight(), bottom: 0 };
  r.bottom = r.H - 44;
  paintPage(r);
  header(r);
  for (const b of d.blocks) {
    if (b.type === 'heading') heading(r, b);
    else if (b.type === 'text') words(r, b);
    else if (b.type === 'kpis') kpis(r, b);
    else if (b.type === 'table') table(r, b);
    else if (b.type === 'chart') chart(r, b);
    else if (b.type === 'image') image(r, b);
    else if (b.type === 'page_break') newPage(r);
  }
  footers(r);
  return Buffer.from(doc.output('arraybuffer'));
}

/* ---------------------------------------------------------------- excel -- */
const argb = (c: RGB) => 'FF' + c.map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
/** The same report as a workbook: figures and tables (a chart's numbers as its table), one sheet. */
export async function renderXlsx(d: Doc): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.created = d.madeAt;
  const ws = book.addWorksheet('Report');
  const th = d.theme;
  const widths: number[] = [];
  const wide = (c: number, v: unknown) => { widths[c] = Math.min(60, Math.max(widths[c] || 8, String(v == null ? '' : v).length + 2)); };
  const add = (cells: unknown[], style?: { bold?: boolean; size?: number; color?: RGB; fill?: RGB; italic?: boolean }) => {
    const row = ws.addRow(cells);
    if (style) row.eachCell({ includeEmpty: !!style.fill }, (c) => {
      c.font = { bold: style.bold, italic: style.italic, size: style.size, color: style.color ? { argb: argb(style.color) } : undefined };
      if (style.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(style.fill) } };
    });
    return row;
  };
  add([d.title], { bold: true, size: 16 });
  for (const s of d.subtitle) add([s], { color: [110, 104, 92] });
  add(['Figures read from Slabworks on ' + stamp(d.madeAt)], { italic: true, color: [110, 104, 92] });
  ws.addRow([]);
  const putTable = (title: string | undefined, t: DataTable) => {
    if (title) add([title], { bold: true, size: 12 });
    add([[t.scope, t.note].filter(Boolean).join('  ')], { italic: true, color: [110, 104, 92] });
    add(t.columns, { bold: true, color: th.headerText, fill: th.accent });
    t.columns.forEach((c, i) => wide(i, c));
    for (const row of [...t.rows, ...(t.total ? [t.total] : [])]) {
      const isTotal = row === t.total;
      const x = add(row.map((v) => (v == null ? '' : v)), isTotal ? { bold: true } : undefined);
      row.forEach((v, i) => {
        wide(i, typeof v === 'number' ? fmt(v) : v);
        if (t.percentColumns.includes(i) && typeof v === 'number') { x.getCell(i + 1).value = v / 100; x.getCell(i + 1).numFmt = '0.0%'; }
        else if (typeof v === 'number') x.getCell(i + 1).numFmt = Number.isInteger(v) ? '#,##0' : '#,##0.00';
      });
    }
    ws.addRow([]);
  };
  for (const b of d.blocks) {
    if (b.type === 'heading') { add([b.text], { bold: true, size: 13 }); }
    else if (b.type === 'text') { for (const l of b.text.split(/\n/)) add([l]); ws.addRow([]); }
    else if (b.type === 'kpis') { for (const k of b.items) { add([k.label, k.value, k.sub || '']); wide(0, k.label); wide(1, k.value); } ws.addRow([]); }
    else if (b.type === 'table') putTable(b.title, b.table);
    else if (b.type === 'chart') putTable((b.title ? b.title + ' ' : '') + '(chart figures)', b.table);
  }
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  return Buffer.from(await book.xlsx.writeBuffer());
}

/* --------------------------------------------------------------- images -- */
/** A JPEG or PNG and its size, read from the file's own header. Null for anything else. */
export function readImage(data: Buffer): Img | null {
  if (data.length > 24 && data[0] === 0x89 && data.toString('latin1', 1, 4) === 'PNG') {
    const w = data.readUInt32BE(16), h = data.readUInt32BE(20);
    /* jsPDF's own PNG reader does not take interlaced files. */
    if (!w || !h || data[28] === 1) return null;
    return { data, kind: 'PNG', w, h };
  }
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) { i++; continue; }
      const marker = data[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const h = data.readUInt16BE(i + 5), w = data.readUInt16BE(i + 7);
        return w && h ? { data, kind: 'JPEG', w, h } : null;
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      i += 2 + data.readUInt16BE(i + 2);
    }
  }
  return null;
}
