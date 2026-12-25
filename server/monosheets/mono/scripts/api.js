// ============================================================
//  Mono Scripts — Apps Script-compatible Spreadsheet API
//  ------------------------------------------------------------
//  buildApi(host, run, rt) returns the globals a script sees. Everything
//  works on the LIVE workbook, inside the run's transaction (see
//  runtime.js): writes are journalled, recalculation is deferred until the
//  next read (as Apps Script's write cache does), and nothing is saved or
//  redrawn until the run ends.
//
//  Names, arguments and return shapes follow developers.google.com/
//  apps-script/reference/spreadsheet. Every method Google documents exists
//  on these objects: the ones Mono can't do yet throw a clear error naming
//  the phase that brings them (apiIndex.generated.js), rather than failing
//  as "undefined is not a function".
// ============================================================
import { parseCell, colToLetters } from '../engine/references.js';
import { activeJournal, setActiveJournal } from '../model/undoJournal.js';
import { resolveSpec } from '../engine/numberFormat.js';
import { isError } from '../engine/errors.js';
import { toScriptValue, fromScriptValue, defaultTimeZone, isValidTimeZone } from './values.js';
import { normalizeGroups, groupsOf } from '../model/workbook.js';
import { readPivotFormula, writePivotFormula, SUMMARIZE, DATE_RULES, SHOW_AS, parseGroupItem, formatGroupItem, parseValueItem, formatValueItem, pivotTable } from '../engine/pivot.js';
import { themeOf, resolveColor, STANDARD_THEME, THEME_TYPES } from '../features/theme.js';
import { filterPasses } from '../features/conditionalFormat.js';
import { API_INDEX } from './apiIndex.generated.js';
import { ENUMS } from './enums.generated.js';
import { buildServices, makeEnum, notInMono, makeBlob } from './services.js';
import { chartTable, chartSeries, chartJsConfig } from '../features/sheetCharts.js';
import { callerLine } from './runtime-lines.js';

const a1 = (r, c) => colToLetters(c) + (r + 1);
// Every build phase has shipped, so "planned for Phase 2" would be a promise nobody is keeping.
const PHASE_TEXT = { P2: 'not built yet', P3: 'not built yet', P4: 'not built yet', no: 'not planned (Google-only feature)' };

/** Give `obj` every method Google documents for `cls`; the missing ones
 *  throw a clear error. They live on a shared prototype, built once per
 *  class: copying ~170 stubs onto every Range cost 169 ms in a 10,000-cell
 *  loop (measured). */
const STUBS = new Map();
export function complete(obj, cls, svc = 'spreadsheet') {
  const key = cls + '@' + svc;
  let proto = STUBS.get(key);
  if (!proto) {
    proto = {};
    const idx = API_INDEX[key] || {};
    for (const name of Object.keys(idx)) proto[name] = notInMono(cls + '.' + name + '()', PHASE_TEXT[idx[name]] || 'not available yet');
    STUBS.set(key, proto);
  }
  return Object.setPrototypeOf(obj, proto);
}

/** Spreadsheet enums: SpreadsheetApp.BorderStyle.SOLID etc. */
const SS_ENUMS = {};
const COLOR_TYPE = makeEnum('ColorType', (ENUMS.base && ENUMS.base.ColorType) || ['UNSUPPORTED', 'RGB', 'THEME']);
for (const [cls, values] of Object.entries(ENUMS.spreadsheet)) {
  if (cls === 'SpreadsheetApp' || cls === 'CellImage' || cls === 'CellImageBuilder') continue;
  SS_ENUMS[cls] = makeEnum(cls, values);
}

/* ---------- A1 parsing ---------- */
function colIndex(letters) { let n = 0; for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; }
/** "A1", "A1:B3", "A:C", "2:5", "Sheet!A1" -> { sheet?, r1, c1, r2, c2 } (r2/c2 null = to the end). */
export function parseA1(text) {
  let s = String(text).trim(); let sheet = null;
  const bang = s.lastIndexOf('!');
  if (bang >= 0) { sheet = s.slice(0, bang).replace(/^'(.*)'$/, '$1').replace(/''/g, "'"); s = s.slice(bang + 1); }
  s = s.replace(/\$/g, '');
  const parts = s.split(':');
  const one = (p) => {
    let m = /^([A-Za-z]+)(\d+)$/.exec(p); if (m) return { r: +m[2] - 1, c: colIndex(m[1]) };
    m = /^([A-Za-z]+)$/.exec(p); if (m) return { r: null, c: colIndex(m[1]) };
    m = /^(\d+)$/.exec(p); if (m) return { r: +m[1] - 1, c: null };
    return null;
  };
  const A = one(parts[0]); const B = parts.length > 1 ? one(parts[1]) : A;
  if (!A || !B || parts.length > 2) throw new Error('Range not found');
  const r1 = A.r == null ? 0 : A.r, c1 = A.c == null ? 0 : A.c;
  const r2 = B.r == null ? null : B.r, c2 = B.c == null ? null : B.c;
  if (parts.length === 1 && (A.r == null || A.c == null)) throw new Error('Range not found');
  return { sheet, r1: Math.min(r1, r2 ?? r1), c1: Math.min(c1, c2 ?? c1), r2: r2 == null ? null : Math.max(r1, r2), c2: c2 == null ? null : Math.max(c1, c2), openRow: B.r == null, openCol: B.c == null };
}

/** A1 <-> R1C1 for a formula's references (strings are left alone). */
export function a1ToR1C1(formula, row, col) {
  return mapRefs(formula, (abs1, cl, abs2, rw) => {
    const c = colIndex(cl), r = +rw - 1;
    const R = abs2 ? 'R' + (r + 1) : (r === row ? 'R' : 'R[' + (r - row) + ']');
    const C = abs1 ? 'C' + (c + 1) : (c === col ? 'C' : 'C[' + (c - col) + ']');
    return R + C;
  });
}
export function r1c1ToA1(formula, row, col) {
  let out = '', i = 0; const s = String(formula);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') { const j = s.indexOf('"', i + 1); const k = j < 0 ? s.length : j + 1; out += s.slice(i, k); i = k; continue; }
    const m = /^R(\[-?\d+\]|\d+)?C(\[-?\d+\]|\d+)?(?![A-Za-z0-9_(])/.exec(s.slice(i));
    const prev = s[i - 1] || '';
    if (m && !/[A-Za-z0-9_.]/.test(prev)) {
      const rp = m[1], cp = m[2];
      const r = rp == null ? row : rp[0] === '[' ? row + +rp.slice(1, -1) : +rp - 1;
      const c = cp == null ? col : cp[0] === '[' ? col + +cp.slice(1, -1) : +cp - 1;
      out += (cp && cp[0] !== '[' ? '$' : '') + colToLetters(c) + (rp && rp[0] !== '[' ? '$' : '') + (r + 1);
      i += m[0].length; continue;
    }
    out += ch; i++;
  }
  return out;
}
function mapRefs(formula, fn) {
  let out = '', i = 0; const s = String(formula);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') { const j = s.indexOf('"', i + 1); const k = j < 0 ? s.length : j + 1; out += s.slice(i, k); i = k; continue; }
    const m = /^(\$?)([A-Z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_(])/.exec(s.slice(i));
    const prev = s[i - 1] || '';
    if (m && !/[A-Za-z0-9_.]/.test(prev)) { out += fn(!!m[1], m[2], !!m[3], m[4]); i += m[0].length; continue; }
    out += ch; i++;
  }
  return out;
}

/* ---------- colours ---------- */
const NAMED = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', purple: '#800080', gray: '#808080', grey: '#808080', pink: '#ffc0cb', brown: '#a52a2a', cyan: '#00ffff', magenta: '#ff00ff', lime: '#00ff00', navy: '#000080', teal: '#008080', silver: '#c0c0c0', maroon: '#800000', olive: '#808000' };
export function normColor(c) {
  if (c == null || c === '') return null;
  const s = String(c).trim().toLowerCase();
  if (NAMED[s]) return NAMED[s];
  let m = /^#([0-9a-f]{3})$/.exec(s); if (m) return '#' + m[1].split('').map((x) => x + x).join('');
  m = /^#([0-9a-f]{6})$/.exec(s); if (m) return s;
  m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(s); if (m) return '#' + [m[1], m[2], m[3]].map((x) => (+x).toString(16).padStart(2, '0')).join('');
  return s;
}

/* ---------- builders shared with SpreadsheetApp ---------- */
function rgbColor(hex) {
  const h = normColor(hex) || '#000000';
  return complete({
    getColorType: () => COLOR_TYPE.RGB,
    asRgbColor: () => rgbColor(h), asHexString: () => h,
    asThemeColor: () => { throw new Error('Object is not of type ThemeColor.'); },
    getRed: () => parseInt(h.slice(1, 3), 16), getGreen: () => parseInt(h.slice(3, 5), 16), getBlue: () => parseInt(h.slice(5, 7), 16),
    toString: () => h,
  }, 'RgbColor', 'base');
}
/** A theme colour (Color of type THEME): follows the spreadsheet theme. */
function themeColor(type) {
  const t = String(type);
  const notRgb = () => { throw new Error('Object is not of type RgbColor.'); };
  const self = complete({
    getColorType: () => COLOR_TYPE.THEME,
    asThemeColor: () => complete({ getColorType: () => COLOR_TYPE.THEME, getThemeColorType: () => SS_ENUMS.ThemeColorType[t] }, 'ThemeColor'),
    asRgbColor: notRgb, _theme: () => t, toString: () => 'theme:' + t,
  }, 'Color');
  return self;
}
const colorOf = (v, dflt) => (typeof v === 'string' && v.startsWith('theme:') ? themeColor(v.slice(6)) : rgbColor(normColor(v) || dflt));
/** A Color object or a CSS string -> what a style stores ("#rrggbb" or "theme:X"). */
const colorValue = (o) => (o == null ? null : o._theme ? 'theme:' + o._theme() : o.asRgbColor ? o.asRgbColor().asHexString() : o.asHexString ? o.asHexString() : String(o));
function colorBuilder() {
  let hex = null, theme = null;
  const b = complete({
    setRgbColor: (c) => { hex = normColor(c); theme = null; if (!hex) throw new Error('Invalid argument: cssString'); return b; },
    setThemeColor: (t) => { const n = String(t); if (!ENUMS.spreadsheet.ThemeColorType.includes(n) || n === 'UNSUPPORTED') throw new Error('Invalid argument: themeColorType'); theme = n; hex = null; return b; },
    getColorType: () => COLOR_TYPE[theme ? 'THEME' : hex ? 'RGB' : 'UNSUPPORTED'],
    asRgbColor: () => (theme ? themeColor(theme).asRgbColor() : rgbColor(hex)), asThemeColor: () => (theme ? themeColor(theme).asThemeColor() : (() => { throw new Error('Object is not of type ThemeColor.'); })()),
    build: () => (theme ? themeColor(theme) : rgbColor(hex)),
  }, 'ColorBuilder');
  return b;
}

function textStyleOf(st) {
  const s = st || {};
  return complete({
    getFontFamily: () => s.ff || 'Arial', getFontSize: () => s.fs || 10,
    getForegroundColor: () => normColor(s.fg || s.fc) || '#000000',
    getForegroundColorObject: () => rgbColor(normColor(s.fg || s.fc) || '#000000'),
    isBold: () => !!s.b, isItalic: () => !!s.i, isUnderline: () => !!s.u, isStrikethrough: () => !!s.s,
    copy: () => textStyleBuilder({ ...s }), _patch: () => ({ ff: s.ff, fs: s.fs, fg: s.fg, b: s.b, i: s.i, u: s.u, s: s.s }),
  }, 'TextStyle');
}
function textStyleBuilder(init = {}) {
  const s = { ...init };
  const b = complete({
    setFontFamily: (v) => { s.ff = v || undefined; return b; }, setFontSize: (v) => { s.fs = v || undefined; return b; },
    setForegroundColor: (v) => { s.fg = normColor(v) || undefined; return b; }, setForegroundColorObject: (v) => { s.fg = v ? String(v.asHexString ? v.asHexString() : v) : undefined; return b; },
    setBold: (v) => { s.b = v ? 1 : undefined; return b; }, setItalic: (v) => { s.i = v ? 1 : undefined; return b; },
    setUnderline: (v) => { s.u = v ? 1 : undefined; return b; }, setStrikethrough: (v) => { s.s = v ? 1 : undefined; return b; },
    build: () => textStyleOf({ ...s }),
  }, 'TextStyleBuilder');
  return b;
}
/* Rich text. A value is a text plus RUNS - stretches that share a style and a
   link - exactly as Apps Script models it, so a script that builds one and
   reads it back sees what it built.
   A Mono CELL, though, holds one style and at most one link (as a
   HYPERLINK formula). So writing a value to a cell keeps what is true of the
   whole text and drops what is true of only part of it: "Total: 42" with
   "42" bold arrives as plain "Total: 42", not as a bold cell. Formatting part
   of a cell needs per-run storage in the grid, which Mono does not have. */
const STYLE_KEYS = ['ff', 'fs', 'fg', 'b', 'i', 'u', 's'];
const sameStyle = (a, b) => STYLE_KEYS.every((k) => (a && a[k]) === (b && b[k]));
/** runs: [{ start, end, st, link }] covering [0, text.length) with no gaps. */
function richText(text, runsOrStyle, link) {
  const t = String(text ?? '');
  const runs = Array.isArray(runsOrStyle) ? runsOrStyle : [{ start: 0, end: t.length, st: runsOrStyle || null, link: link || null }];
  const whole = runs.length === 1;
  const view = (run, isRoot) => {
    const o = complete({
      getText: () => (isRoot ? t : t.slice(run.start, run.end)),
      // Sheets answers for the whole value only where every run agrees.
      getTextStyle: (a, b) => textStyleOf(a != null ? common(a, b).st : isRoot ? common(0, t.length).st : run.st),
      getLinkUrl: (a, b) => (a != null ? common(a, b).link : isRoot ? common(0, t.length).link : run.link) || null,
      getStartIndex: () => (isRoot ? 0 : run.start), getEndIndex: () => (isRoot ? t.length : run.end),
      getRuns: () => (isRoot ? (t ? runs.map((r) => view(r, false)) : []) : [o]),
      copy: () => richTextBuilder(t, runs),
      toString: () => (isRoot ? t : t.slice(run.start, run.end)),
      _runs: () => runs, _whole: () => common(0, t.length),
    }, 'RichTextValue');
    return o;
  };
  // What is true of EVERY run overlapping [a, b): the shared style keys, and the link if they all carry the same one.
  const common = (a, b) => {
    const hit = runs.filter((r) => r.end > a && r.start < b);
    if (!hit.length) return { st: whole ? runs[0].st : null, link: whole ? runs[0].link : null };
    const st = {}; for (const k of STYLE_KEYS) { const v = hit[0].st && hit[0].st[k]; if (v !== undefined && hit.every((r) => (r.st && r.st[k]) === v)) st[k] = v; }
    return { st, link: hit.every((r) => r.link === hit[0].link) ? hit[0].link : null };
  };
  return view(runs[0], true);
}
function richTextBuilder(text = '', init = null, link = null) {
  let t = String(text);
  let runs = Array.isArray(init) ? init.map((r) => ({ ...r })) : [{ start: 0, end: t.length, st: init ? { ...init } : null, link }];
  // Apply `fn` to the stretch [a, b), splitting runs at its edges and joining equal neighbours after.
  const over = (a, b, fn) => {
    a = Math.max(0, Math.min(t.length, a)); b = Math.max(a, Math.min(t.length, b));
    const out = [];
    for (const r of runs) {
      if (r.end <= a || r.start >= b) { out.push(r); continue; }
      if (r.start < a) out.push({ ...r, end: a });
      out.push(fn({ ...r, start: Math.max(r.start, a), end: Math.min(r.end, b) }));
      if (r.end > b) out.push({ ...r, start: b });
    }
    runs = out.reduce((acc, r) => { const p = acc[acc.length - 1]; if (p && p.end === r.start && sameStyle(p.st, r.st) && p.link === r.link) p.end = r.end; else acc.push(r); return acc; }, []);
  };
  const b = complete({
    // New text starts clean, as in Sheets: styles and links belong to the old characters.
    setText: (v) => { t = String(v); runs = [{ start: 0, end: t.length, st: null, link: null }]; return b; },
    setTextStyle: (a, b2, c) => {
      const style = c !== undefined ? c : a; const patch = style && style._patch ? style._patch() : null;
      const set = (r) => { const st = { ...(r.st || {}) }; if (patch) for (const k of STYLE_KEYS) if (patch[k] !== undefined) st[k] = patch[k]; return { ...r, st: patch ? st : null }; };
      if (c !== undefined) over(Number(a), Number(b2), set); else over(0, t.length, set);
      return b;
    },
    setLinkUrl: (a, b2, c) => {
      const url = c !== undefined ? c : a; const set = (r) => ({ ...r, link: url || null });
      if (c !== undefined) over(Number(a), Number(b2), set); else over(0, t.length, set);
      return b;
    },
    build: () => richText(t, runs.length ? runs.map((r) => ({ ...r })) : [{ start: 0, end: t.length, st: null, link: null }]),
  }, 'RichTextValueBuilder');
  return b;
}

/* ---------- data validation ---------- */
const DVC = () => SS_ENUMS.DataValidationCriteria;
function validationFromRule(rule) {
  if (!rule) return null;
  const kind = rule.kind;
  let type = rule.criteria;
  if (!type) type = kind === 'list' ? 'VALUE_IN_LIST' : kind === 'checkbox' ? 'CHECKBOX' : 'CUSTOM_FORMULA';
  const args = rule.args || (kind === 'list' ? [rule.values || [], true] : kind === 'checkbox' ? (rule.checked != null ? [rule.checked, rule.unchecked] : []) : []);
  const dv = complete({
    getCriteriaType: () => DVC()[type] || type, getCriteriaValues: () => args.slice(),
    getAllowInvalid: () => !rule.reject, getHelpText: () => rule.help || null,
    copy: () => validationBuilder({ ...rule }),
  }, 'DataValidation');
  dv._rule = { ...rule };
  return dv;
}
function validationBuilder(init = {}) {
  const r = { reject: true, ...init };
  const set = (criteria, args, extra = {}) => { r.criteria = criteria; r.args = args; Object.assign(r, extra); return b; };
  const b = complete({
    requireValueInList: (values, showDropdown = true) => set('VALUE_IN_LIST', [values, showDropdown], { kind: 'list', values: values.map(String) }),
    requireValueInRange: (range, showDropdown = true) => set('VALUE_IN_RANGE', [range, showDropdown], { kind: 'list', values: [].concat(...range.getDisplayValues()).filter((x) => x !== '') }),
    requireCheckbox: (checked, unchecked) => set('CHECKBOX', checked === undefined ? [] : [checked, unchecked], { kind: 'checkbox', checked, unchecked }),
    requireNumberBetween: (a, c) => set('NUMBER_BETWEEN', [a, c], { kind: 'criteria' }),
    requireNumberNotBetween: (a, c) => set('NUMBER_NOT_BETWEEN', [a, c], { kind: 'criteria' }),
    requireNumberEqualTo: (a) => set('NUMBER_EQUAL_TO', [a], { kind: 'criteria' }),
    requireNumberNotEqualTo: (a) => set('NUMBER_NOT_EQUAL_TO', [a], { kind: 'criteria' }),
    requireNumberGreaterThan: (a) => set('NUMBER_GREATER_THAN', [a], { kind: 'criteria' }),
    requireNumberGreaterThanOrEqualTo: (a) => set('NUMBER_GREATER_THAN_OR_EQUAL_TO', [a], { kind: 'criteria' }),
    requireNumberLessThan: (a) => set('NUMBER_LESS_THAN', [a], { kind: 'criteria' }),
    requireNumberLessThanOrEqualTo: (a) => set('NUMBER_LESS_THAN_OR_EQUAL_TO', [a], { kind: 'criteria' }),
    requireTextContains: (a) => set('TEXT_CONTAINS', [a], { kind: 'criteria' }),
    requireTextDoesNotContain: (a) => set('TEXT_DOES_NOT_CONTAIN', [a], { kind: 'criteria' }),
    requireTextEqualTo: (a) => set('TEXT_EQUAL_TO', [a], { kind: 'criteria' }),
    requireTextIsEmail: () => set('TEXT_IS_VALID_EMAIL', [], { kind: 'criteria' }),
    requireTextIsUrl: () => set('TEXT_IS_VALID_URL', [], { kind: 'criteria' }),
    requireDate: () => set('DATE_IS_VALID_DATE', [], { kind: 'criteria' }),
    requireDateAfter: (d) => set('DATE_AFTER', [d], { kind: 'criteria' }),
    requireDateBefore: (d) => set('DATE_BEFORE', [d], { kind: 'criteria' }),
    requireDateBetween: (a, c) => set('DATE_BETWEEN', [a, c], { kind: 'criteria' }),
    requireDateNotBetween: (a, c) => set('DATE_NOT_BETWEEN', [a, c], { kind: 'criteria' }),
    requireDateEqualTo: (d) => set('DATE_EQUAL_TO', [d], { kind: 'criteria' }),
    requireDateOnOrAfter: (d) => set('DATE_ON_OR_AFTER', [d], { kind: 'criteria' }),
    requireDateOnOrBefore: (d) => set('DATE_ON_OR_BEFORE', [d], { kind: 'criteria' }),
    requireFormulaSatisfied: (f) => set('CUSTOM_FORMULA', [f], { kind: 'criteria' }),
    setAllowInvalid: (v) => { r.reject = !v; return b; },
    setHelpText: (t) => { r.help = t; return b; },
    withCriteria: (criteria, args) => set(String(criteria), args, { kind: String(criteria) === 'VALUE_IN_LIST' ? 'list' : String(criteria) === 'CHECKBOX' ? 'checkbox' : 'criteria', values: String(criteria) === 'VALUE_IN_LIST' ? (args[0] || []).map(String) : undefined }),
    getCriteriaType: () => DVC()[r.criteria] || r.criteria, getCriteriaValues: () => (r.args || []).slice(),
    getAllowInvalid: () => !r.reject, getHelpText: () => r.help || null,
    copy: () => validationBuilder({ ...r }),
    build: () => validationFromRule({ ...r }),
  }, 'DataValidationBuilder');
  return b;
}

/* ---------- conditional formatting ---------- */
// Criteria type as Google reports it: a RelativeDate argument makes the
// *_RELATIVE variant. "Equal to any" criteria have no BooleanCriteria value
// in Google's enum, so they report null.
const critType = (s) => { if (!s.criteria) return null; const rel = /^DATE_/.test(s.criteria) && s.args && typeof s.args[0] === 'string' && isNaN(Number(s.args[0])); return SS_ENUMS.BooleanCriteria[rel ? s.criteria + '_RELATIVE' : s.criteria] || SS_ENUMS.BooleanCriteria[s.criteria] || null; };
const CF_OPS = { NUMBER_GREATER_THAN: 'gt', NUMBER_GREATER_THAN_OR_EQUAL_TO: 'gte', NUMBER_LESS_THAN: 'lt', NUMBER_LESS_THAN_OR_EQUAL_TO: 'lte', NUMBER_EQUAL_TO: 'eq', NUMBER_NOT_EQUAL_TO: 'ne', NUMBER_BETWEEN: 'between', NUMBER_NOT_BETWEEN: 'notBetween', TEXT_CONTAINS: 'contains', TEXT_DOES_NOT_CONTAIN: 'notContains', TEXT_STARTS_WITH: 'startsWith', TEXT_ENDS_WITH: 'endsWith', TEXT_EQUAL_TO: 'eq', CELL_EMPTY: 'empty', CELL_NOT_EMPTY: 'notEmpty', DATE_BEFORE: 'dateBefore', DATE_AFTER: 'dateAfter', DATE_EQUAL_TO: 'dateEq', CUSTOM_FORMULA: 'formula' };
const CF_BACK = { gt: 'NUMBER_GREATER_THAN', gte: 'NUMBER_GREATER_THAN_OR_EQUAL_TO', lt: 'NUMBER_LESS_THAN', lte: 'NUMBER_LESS_THAN_OR_EQUAL_TO', eq: 'NUMBER_EQUAL_TO', ne: 'NUMBER_NOT_EQUAL_TO', between: 'NUMBER_BETWEEN', notBetween: 'NUMBER_NOT_BETWEEN', contains: 'TEXT_CONTAINS', notContains: 'TEXT_DOES_NOT_CONTAIN', startsWith: 'TEXT_STARTS_WITH', endsWith: 'TEXT_ENDS_WITH', empty: 'CELL_EMPTY', notEmpty: 'CELL_NOT_EMPTY', dateBefore: 'DATE_BEFORE', dateAfter: 'DATE_AFTER', dateEq: 'DATE_EQUAL_TO', formula: 'CUSTOM_FORMULA' };

/* ============================================================
   buildApi
   ==========================================================*/
export function buildApi(host, run, rt) {
  const R = run || { logs: [], menus: [], trace: [], pending: [], lastRow: new Map(), journal: null, lines: new Map() };
  if (!R.lines) R.lines = new Map();
  const eng = () => host.engine;
  const WB = () => host.wb;
  const tz = () => (rt ? rt.timeZone() : defaultTimeZone());
  const sheetOf = (sid) => WB().sheets.find((s) => s.id === sid);
  const flush = () => { if (rt && R.pending && R.pending.length) rt.flushPending(R); };

  /* ---------- write primitives ---------- */
  const canWrite = (what) => {
    if (R.readOnly) throw new Error('You do not have permission to call ' + what + ' (custom functions can only read the spreadsheet)');
    if (host.canEdit && !host.canEdit()) throw new Error('You do not have permission to edit this spreadsheet');
  };
  const mutate = (what, fn) => {
    canWrite(what);
    const prev = activeJournal();
    if (R.journal && R.journal.open) setActiveJournal(R.journal);
    try { return fn(); } finally { setActiveJournal(prev); }
  };
  const traceOp = (op, sid, r1, c1, r2, c2) => {
    const line = callerLine();
    if (R.trace && R.trace.length < 20000) R.trace.push({ op, sheet: sheetOf(sid)?.name, a1: a1(r1, c1) + (r1 === r2 && c1 === c2 ? '' : ':' + a1(r2, c2)), line, t: Date.now() });
    return line;
  };
  const protectedError = () => new Error('You are trying to edit a protected cell or object. Please contact the spreadsheet owner to remove protection if you need to edit.');
  const checkProtected = (sh, r1, c1, r2, c2) => {
    for (const p of sh.protectedRanges || []) if (!(p.r2 < r1 || p.r1 > r2 || p.c2 < c1 || p.c1 > c2)) throw protectedError();
  };
  /** Write one raw cell without recalculating; dependents are recomputed on the next read. */
  const writeRaw = (sh, r, c, raw, line) => {
    sh.setRaw(r, c, raw);
    const e = eng();
    e.parseCellAt(sh.id, r, c);
    if (e._stampAutoFields) e._stampAutoFields(sh, sh.id, r, 'modified');
    const k = e.key(sh.id, r, c);
    R.pending.push(k);
    const o = e.spillOwner.get(k); if (o) R.pending.push(o);
    const w = e.wishIndex && e.wishIndex.get(k); if (w) for (const an of w) R.pending.push(an);
    if (line != null) R.lines.set(sh.id + '|' + r + ',' + c, line);
    // A formula may spill below itself by an amount only the engine knows, so the remembered last row is dropped.
    if (raw !== '' && raw != null && String(raw)[0] !== '=') { const lr = R.lastRow.get(sh.id); if (lr != null && r + 1 > lr) R.lastRow.set(sh.id, r + 1); }
    else R.lastRow.delete(sh.id);
    R.writes = (R.writes || 0) + 1;
  };
  const writeValue = (sh, r, c, v, line) => {
    // A CellImage goes into the cell as =IMAGE("url"): Mono draws it in the cell.
    if (v && v._cellImageUrl) { writeRaw(sh, r, c, '=IMAGE("' + v._cellImageUrl().replace(/"/g, '""') + '")', line); return; }
    const { raw, nf } = fromScriptValue(v, tz());
    writeRaw(sh, r, c, raw, line);
    if (nf && !sh.getFormat(r, c)) sh.setFormat(r, c, nf);
  };

  /* ---------- content bounds ---------- */
  const lastRow = (sid) => {
    if (R.lastRow.has(sid)) return R.lastRow.get(sid);
    const sh = sheetOf(sid); let last = 0;
    for (const [k, cell] of sh.cells) { if (cell && cell.raw !== undefined && cell.raw !== '' && cell.raw !== null) { const r = +k.slice(0, k.indexOf(',')); if (r + 1 > last) last = r + 1; } }
    // Spilled output counts as data, as array-formula output does in Sheets. Its
    // size follows whatever feeds it, so a sheet that hosts a spill is measured
    // every time; only spill-free sheets are remembered (the appendRow fast path).
    // The remembered value used to go stale: after setFormula() of a pivot or
    // FILTER, getLastRow() and getDataRange() still ended at the formula's own row.
    let spill = false;
    for (const sp of eng().spills.values()) if (sp.sid === sid) { spill = true; if (sp.r + sp.rows > last) last = sp.r + sp.rows; }
    if (!spill) R.lastRow.set(sid, last);
    return last;
  };
  const lastCol = (sid) => {
    const sh = sheetOf(sid); let last = 0;
    for (const [k, cell] of sh.cells) { if (cell && cell.raw !== undefined && cell.raw !== '' && cell.raw !== null) { const c = +k.slice(k.indexOf(',') + 1); if (c + 1 > last) last = c + 1; } }
    for (const sp of eng().spills.values()) if (sp.sid === sid && sp.c + sp.cols > last) last = sp.c + sp.cols;
    return last;
  };
  const isBlankCell = (sid, r, c) => { const raw = eng().getRaw(sid, r, c); return (raw === '' || raw == null) && !eng().spillOwner.has(eng().key(sid, r, c)); };

  const gridId = (sid) => { let h = 0; for (const ch of String(sid)) h = (h * 31 + ch.charCodeAt(0)) | 0; return Math.abs(h) % 2147483647; };

  /* ============================================================
     Range
     ==========================================================*/
  /* ============================================================
     Phase 3: alternating colours (Banding), row/column groups (Group),
     developer metadata. Each is backed by the same sheet data the grid
     draws, so script changes show in the grid and undo with the run.
     ============================================================ */
  // Sheets' banding themes as header / first / second fills.
  // ponytail: hex values are close to Sheets' themes, not sampled from it.
  const BAND_THEMES = {
    LIGHT_GREY: ['#bdbdbd', '#ffffff', '#f3f3f3'], CYAN: ['#4dd0e1', '#ffffff', '#e0f7fa'], GREEN: ['#63d297', '#ffffff', '#e7f9ef'],
    YELLOW: ['#f7cb4d', '#ffffff', '#fef8e3'], ORANGE: ['#f46524', '#ffffff', '#ffe6dd'], BLUE: ['#5b95f9', '#ffffff', '#e8f0fe'],
    TEAL: ['#26a69a', '#ffffff', '#ddf2f0'], GREY: ['#78909c', '#ffffff', '#ebeff1'], BROWN: ['#cca677', '#ffffff', '#f8f2eb'],
    LIGHT_GREEN: ['#8bc34a', '#ffffff', '#eef7e3'], INDIGO: ['#8989eb', '#ffffff', '#e8e7fc'], PINK: ['#e91d63', '#ffffff', '#fddde8'],
  };
  const colorArg = (c) => (c == null ? null : normColor(c && c.asRgbColor ? c.asRgbColor().asHexString() : c && c.asHexString ? c.asHexString() : c));
  const overlapsBand = (s, g, except) => (s.bandings || []).some((b) => b !== except && !(b.range.r2 < g.r1 || b.range.r1 > g.r2 || b.range.c2 < g.c1 || b.range.c1 > g.c2));
  function applyBanding(sid, g, dir, theme, showHeader, showFooter) {
    const s = sheetOf(sid);
    if (overlapsBand(s, g)) throw new Error('You cannot add alternating colors to a range that already has alternating colors.');
    const [h, f1, f2] = BAND_THEMES[String(theme || 'LIGHT_GREY')] || BAND_THEMES.LIGHT_GREY;
    const b = { id: 'band' + (Date.now().toString(36)) + Math.random().toString(36).slice(2, 6), range: { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }, first: f1, second: f2 };
    if (dir === 'col') b.dir = 'col';
    if (showHeader !== false) b.header = h;
    if (showFooter === true) b.footer = h;
    mutate(dir === 'col' ? 'applyColumnBanding' : 'applyRowBanding', () => { traceOp('banding', sid, g.r1, g.c1, g.r2, g.c2); s.bandings = [...(s.bandings || []), b]; });
    return Banding(sid, b.id);
  }
  function Banding(sid, id) {
    const b = () => { const x = (sheetOf(sid).bandings || []).find((y) => y.id === id); if (!x) throw new Error('This banding has been removed.'); return x; };
    const set = (key, forDir) => (c) => { mutate('Banding.set', () => { const x = b(); if ((x.dir === 'col') !== (forDir === 'col')) return; const v = colorArg(c); if (v) x[key] = v; else delete x[key]; sheetOf(sid).bandings = [...sheetOf(sid).bandings]; }); return self; };
    const get = (key, forDir) => () => { const x = b(); return (x.dir === 'col') === (forDir === 'col') && x[key] ? rgbColor(x[key]) : null; };
    const self = complete({
      getRange: () => { const g = b().range; return Range(sid, g.r1, g.c1, g.r2, g.c2); },
      setRange: (range) => { const g = range._bounds(); if (g.sid !== sid) throw new Error('A banding cannot move to another sheet.'); mutate('Banding.setRange', () => { const x = b(); if (overlapsBand(sheetOf(sid), g, x)) throw new Error('You cannot add alternating colors to a range that already has alternating colors.'); x.range = { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }; sheetOf(sid).bandings = [...sheetOf(sid).bandings]; }); return self; },
      copyTo: (range) => { const g = range._bounds(); const x = b(); const nb = applyBanding(g.sid, g, x.dir, null, true, false); mutate('Banding.copyTo', () => { const y = sheetOf(g.sid).bandings.find((z) => z.id === nb._id()); for (const k of ['header', 'first', 'second', 'footer']) { if (x[k]) y[k] = x[k]; else delete y[k]; } }); return nb; },
      remove: () => { mutate('Banding.remove', () => { const s = sheetOf(sid); s.bandings = (s.bandings || []).filter((y) => y.id !== id); }); },
      getHeaderRowColorObject: get('header', 'row'), getFirstRowColorObject: get('first', 'row'), getSecondRowColorObject: get('second', 'row'), getFooterRowColorObject: get('footer', 'row'),
      getHeaderColumnColorObject: get('header', 'col'), getFirstColumnColorObject: get('first', 'col'), getSecondColumnColorObject: get('second', 'col'), getFooterColumnColorObject: get('footer', 'col'),
      setHeaderRowColor: set('header', 'row'), setFirstRowColor: set('first', 'row'), setSecondRowColor: set('second', 'row'), setFooterRowColor: set('footer', 'row'),
      setHeaderRowColorObject: set('header', 'row'), setFirstRowColorObject: set('first', 'row'), setSecondRowColorObject: set('second', 'row'), setFooterRowColorObject: set('footer', 'row'),
      setHeaderColumnColor: set('header', 'col'), setFirstColumnColor: set('first', 'col'), setSecondColumnColor: set('second', 'col'), setFooterColumnColor: set('footer', 'col'),
      setHeaderColumnColorObject: set('header', 'col'), setFirstColumnColorObject: set('first', 'col'), setSecondColumnColorObject: set('second', 'col'), setFooterColumnColorObject: set('footer', 'col'),
      _id: () => id,
    }, 'Banding');
    return self;
  }
  const bandingsIn = (sid, g) => (sheetOf(sid).bandings || []).filter((b) => !g || !(b.range.r2 < g.r1 || b.range.r1 > g.r2 || b.range.c2 < g.c1 || b.range.c1 > g.c2)).map((b) => Banding(sid, b.id));

  /* --- groups --- */
  const GKEY = (axis) => (axis === 'row' ? 'rowGroups' : 'colGroups');
  const groupsData = (sid, axis) => sheetOf(sid)[GKEY(axis)] || { depth: {}, collapsed: [] };
  const writeGroups = (sid, axis, what, fn) => mutate(what, () => { const s = sheetOf(sid); const g = { depth: { ...groupsData(sid, axis).depth }, collapsed: [...groupsData(sid, axis).collapsed], control: groupsData(sid, axis).control }; fn(g); s[GKEY(axis)] = normalizeGroups(g); });
  function shiftGroupDepth(sid, axis, a, b, delta) {
    writeGroups(sid, axis, axis === 'row' ? 'shiftRowGroupDepth' : 'shiftColumnGroupDepth', (g) => {
      for (let i = a; i <= b; i++) { const n = Math.min(8, Math.max(0, (g.depth[i] || 0) + delta)); if (n) g.depth[i] = n; else delete g.depth[i]; }
    });
  }
  function Group(sid, axis, depth, start) {
    const find = () => groupsOf(groupsData(sid, axis)).find((x) => x.depth === depth && x.start === start);
    const g = () => { const x = find(); if (!x) throw new Error('This group no longer exists.'); return x; };
    const setCollapsed = (on) => writeGroups(sid, axis, on ? 'Group.collapse' : 'Group.expand', (d) => { const id = depth + ':' + start; d.collapsed = d.collapsed.filter((x) => x !== id); if (on) d.collapsed.push(id); });
    const self = complete({
      getDepth: () => depth, isCollapsed: () => g().collapsed,
      getRange: () => { const x = g(); const s = sheetOf(sid); return axis === 'row' ? Range(sid, x.start, 0, x.end, s.cols - 1) : Range(sid, 0, x.start, s.rows - 1, x.end); },
      // 1-based position of the +/- toggle: after the group unless the sheet puts it before.
      getControlIndex: () => { const x = g(); return (groupsData(sid, axis).control === 'BEFORE' ? x.start - 1 : x.end + 1) + 1; },
      collapse: () => { g(); setCollapsed(true); return self; }, expand: () => { g(); setCollapsed(false); return self; },
      remove: () => { const x = g(); shiftGroupDepth(sid, axis, x.start, x.end, -1); },
    }, 'Group');
    return self;
  }
  function groupAt(sid, axis, index, depth) { const x = groupsOf(groupsData(sid, axis)).find((y) => y.depth === depth && index >= y.start && index <= y.end); return x ? Group(sid, axis, x.depth, x.start) : null; }
  function setGroupsCollapsed(sid, axis, pred) { writeGroups(sid, axis, 'collapseGroups', (d) => { d.collapsed = groupsOf({ depth: d.depth, collapsed: [] }).filter(pred).map((x) => x.depth + ':' + x.start); }); }
  function groupApi(sid, axis) {
    const A = axis === 'row' ? 'Row' : 'Column';
    return {
      ['get' + A + 'Group']: (index, depth) => groupAt(sid, axis, index - 1, depth),
      ['get' + A + 'GroupDepth']: (index) => groupsData(sid, axis).depth[index - 1] || 0,
      ['collapseAll' + A + 'Groups']: () => { setGroupsCollapsed(sid, axis, () => true); return Sheet(sid); },
      ['expandAll' + A + 'Groups']: () => { setGroupsCollapsed(sid, axis, () => false); return Sheet(sid); },
      ['expand' + A + 'GroupsUpToDepth']: (n) => { setGroupsCollapsed(sid, axis, (x) => x.depth > n); return Sheet(sid); },
      ['get' + A + 'GroupControlPosition']: () => SS_ENUMS.GroupControlTogglePosition[groupsData(sid, axis).control === 'BEFORE' ? 'BEFORE' : 'AFTER'],
      ['set' + A + 'GroupControlPosition']: (pos) => { writeGroups(sid, axis, 'setGroupControlPosition', (d) => { d.control = String(pos) === 'BEFORE' ? 'BEFORE' : 'AFTER'; }); return Sheet(sid); },
    };
  }

  /* --- developer metadata --- */
  const allMeta = () => { const out = (WB().devMeta || []).map((m) => ({ m, sid: null })); for (const s of WB().sheets) for (const m of (s.devMeta || [])) out.push({ m, sid: s.id }); return out; };
  const nextMetaId = () => allMeta().reduce((a, x) => Math.max(a, Number(x.m.id) || 0), 0) + 1;
  const metaHome = (sid) => (sid ? sheetOf(sid) : WB());
  function metaLocOfRange(sid, g) {
    const s = sheetOf(sid);
    if (g.c1 === 0 && g.c2 >= s.cols - 1) return { type: 'ROW', start: g.r1, end: g.r2 };
    if (g.r1 === 0 && g.r2 >= s.rows - 1) return { type: 'COLUMN', start: g.c1, end: g.c2 };
    throw new Error('Adding developer metadata to arbitrary ranges is not currently supported. Developer metadata may only be added to the top-level spreadsheet, an individual sheet, or an entire row or column.');
  }
  function addMeta(sid, loc, key, value, visibility) {
    if (key == null || String(key) === '') throw new Error('Invalid argument: key');
    // (key), (key, value), (key, visibility), (key, value, visibility)
    if (value != null && typeof value === 'object') { visibility = value; value = null; }
    const rec = { id: nextMetaId(), key: String(key), value: value == null ? null : String(value), visibility: String(visibility || 'DOCUMENT'), loc };
    mutate('addDeveloperMetadata', () => { const h = metaHome(sid); h.devMeta = [...(h.devMeta || []), rec]; });
  }
  function DeveloperMetadata(id) {
    const at = () => { const x = allMeta().find((y) => y.m.id === id); if (!x) throw new Error('This developer metadata has been removed.'); return x; };
    const edit = (what, fn) => { mutate(what, () => { const { sid } = at(); const h = metaHome(sid); h.devMeta = (h.devMeta || []).map((m) => (m.id === id ? fn({ ...m, loc: { ...m.loc } }) : m)); }); return self; };
    const move = (sid, loc) => { mutate('DeveloperMetadata.move', () => { const cur = at(); const rec = { ...cur.m, loc }; const from = metaHome(cur.sid); from.devMeta = from.devMeta.filter((m) => m.id !== id); const to = metaHome(sid); to.devMeta = [...(to.devMeta || []), rec]; }); return self; };
    const self = complete({
      getId: () => id, getKey: () => at().m.key, getValue: () => at().m.value,
      getVisibility: () => SS_ENUMS.DeveloperMetadataVisibility[at().m.visibility] || null,
      getLocation: () => { const { m, sid } = at(); const s = sid && sheetOf(sid); return complete({
        getLocationType: () => SS_ENUMS.DeveloperMetadataLocationType[m.loc.type],
        getSpreadsheet: () => (m.loc.type === 'SPREADSHEET' ? Spreadsheet() : null),
        getSheet: () => (m.loc.type === 'SHEET' ? Sheet(sid) : null),
        getRow: () => (m.loc.type === 'ROW' ? Range(sid, m.loc.start, 0, m.loc.end, s.cols - 1) : null),
        getColumn: () => (m.loc.type === 'COLUMN' ? Range(sid, 0, m.loc.start, s.rows - 1, m.loc.end) : null),
      }, 'DeveloperMetadataLocation'); },
      setKey: (k) => { if (k == null || String(k) === '') throw new Error('Invalid argument: key'); return edit('setKey', (m) => ({ ...m, key: String(k) })); },
      setValue: (v) => edit('setValue', (m) => ({ ...m, value: v == null ? null : String(v) })),
      setVisibility: (v) => edit('setVisibility', (m) => ({ ...m, visibility: String(v) })),
      remove: () => { mutate('DeveloperMetadata.remove', () => { const { sid } = at(); const h = metaHome(sid); h.devMeta = h.devMeta.filter((m) => m.id !== id); }); },
      moveToSpreadsheet: () => move(null, { type: 'SPREADSHEET' }),
      moveToSheet: (sheet) => move(sheet._sid(), { type: 'SHEET' }),
      moveToRow: (range) => { const g = range._bounds(); const loc = metaLocOfRange(g.sid, g); if (loc.type !== 'ROW') throw new Error('Invalid argument: row'); return move(g.sid, loc); },
      moveToColumn: (range) => { const g = range._bounds(); const loc = metaLocOfRange(g.sid, g); if (loc.type !== 'COLUMN') throw new Error('Invalid argument: column'); return move(g.sid, loc); },
    }, 'DeveloperMetadata');
    return self;
  }
  /** scope: { sid?, loc? } - null sid = whole spreadsheet; loc = an exact row/column location. */
  function MetaFinder(scope) {
    const q = {};
    const self = complete({
      withId: (id) => { q.id = Number(id); return self; }, withKey: (k) => { q.key = String(k); return self; }, withValue: (v) => { q.value = String(v); return self; },
      withVisibility: (v) => { q.vis = String(v); return self; }, withLocationType: (t) => { q.type = String(t); return self; },
      onIntersectingLocations: () => { q.intersect = true; return self; },
      find: () => allMeta().filter(({ m, sid }) => {
        if (scope.sid !== undefined && scope.sid !== null && sid !== scope.sid) return false;
        if (scope.sheetOnly && m.loc.type === 'SPREADSHEET') return false;
        if (scope.loc) {
          if (m.loc.type !== scope.loc.type) return false;
          const hit = q.intersect ? !(m.loc.end < scope.loc.start || m.loc.start > scope.loc.end) : m.loc.start === scope.loc.start && m.loc.end === scope.loc.end;
          if (!hit) return false;
        }
        if (q.id != null && m.id !== q.id) return false;
        if (q.key != null && m.key !== q.key) return false;
        if (q.value != null && m.value !== q.value) return false;
        if (q.vis != null && m.visibility !== q.vis) return false;
        if (q.type != null && m.loc.type !== q.type) return false;
        return true;
      }).sort((a, b) => a.m.id - b.m.id).map(({ m }) => DeveloperMetadata(m.id)),
    }, 'DeveloperMetadataFinder');
    return self;
  }

  /* --- images inside cells (CellImage): stored as =IMAGE("url") ---
     ponytail: alt text is kept on the CellImage object only; IMAGE() has no
     place for it, so it is not saved with the cell. */
  function cellImage(url, title = '', desc = '') {
    const self = complete({
      getContentUrl: () => url, getUrl: () => url, getAltTextTitle: () => title, getAltTextDescription: () => desc,
      toBuilder: () => cellImageBuilder(url, title, desc), _cellImageUrl: () => url, toString: () => 'CellImage',
    }, 'CellImage');
    return self;
  }
  function cellImageBuilder(url0 = null, title0 = '', desc0 = '') {
    let url = url0, title = title0, desc = desc0;
    const b = complete({
      setSourceUrl: (u) => { const s2 = String(u || ''); if (!/^(https:\/\/|data:image\/(png|jpeg|gif|webp);base64,)/i.test(s2)) throw new Error('Invalid argument: url (use an https:// address or a data:image URL)'); url = s2; return b; },
      setAltTextTitle: (t) => { title = String(t ?? ''); return b; }, setAltTextDescription: (t) => { desc = String(t ?? ''); return b; },
      getAltTextTitle: () => title, getAltTextDescription: () => desc, getContentUrl: () => url,
      build: () => { if (!url) throw new Error('A cell image needs a source URL: setSourceUrl().'); return cellImage(url, title, desc); },
      toBuilder: () => cellImageBuilder(url, title, desc),
    }, 'CellImageBuilder');
    return b;
  }
  const asCellImage = (v) => (v && v.__image ? cellImage(v.url) : v);
  /* --- spreadsheet themes: a detached copy until setSpreadsheetTheme() --- */
  function spreadsheetTheme(init) {
    const t = { name: init.name || 'Custom', font: init.font, colors: { ...init.colors } };
    const self = complete({
      getFontFamily: () => t.font || null,
      setFontFamily: (f) => { if (f == null || String(f).trim() === '') throw new Error('Invalid argument: fontFamily'); t.font = String(f); return self; },
      getThemeColors: () => THEME_TYPES.map((x) => SS_ENUMS.ThemeColorType[x]),
      getConcreteColor: (type) => { const v = t.colors[String(type)]; if (!v) throw new Error('Invalid argument: themeColorType'); return rgbColor(v); },
      setConcreteColor: (type, a, g, b) => {
        const k = String(type); if (!THEME_TYPES.includes(k)) throw new Error('Invalid argument: themeColorType');
        const hex = g === undefined ? colorValue(a) : '#' + [a, g, b].map((x) => Math.max(0, Math.min(255, Math.round(Number(x)))).toString(16).padStart(2, '0')).join('');
        const n = normColor(hex); if (!n) throw new Error('Invalid argument: color'); t.colors[k] = n; return self;
      },
      _data: () => ({ name: t.name, font: t.font, colors: { ...t.colors } }),
    }, 'SpreadsheetTheme');
    return self;
  }
  /* --- charts on a sheet (EmbeddedChart) --- */
  const CH_ENUMS = {}; for (const [cls, values] of Object.entries(ENUMS.charts || {})) if (cls !== 'Charts') CH_ENUMS[cls] = makeEnum(cls, values);
  const MONO_CHART_TYPES = new Set(['COLUMN', 'BAR', 'LINE', 'AREA', 'PIE', 'SCATTER', 'COMBO', 'HISTOGRAM', 'TABLE']);
  const setPath = (o, path, v) => { const ks = String(path).split('.'); let x = o; for (let i = 0; i < ks.length - 1; i++) { if (typeof x[ks[i]] !== 'object' || x[ks[i]] == null) x[ks[i]] = {}; x = x[ks[i]]; } x[ks[ks.length - 1]] = v; };
  const getPath = (o, path) => String(path).split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
  const plain = (v) => (v && typeof v === 'object' && v.asHexString ? v.asHexString() : v && typeof v === 'object' && v.asRgbColor ? v.asRgbColor().asHexString() : v);
  const textStyleOpt = (st) => { if (!st) return {}; const o = {}; if (st.getFontSize && st.getFontSize() != null) o.fontSize = st.getFontSize(); if (st.getForegroundColorObject && st.getForegroundColorObject()) o.color = plain(st.getForegroundColorObject()); if (st.getFontFamily && st.getFontFamily()) o.fontName = st.getFontFamily(); return o; };
  function chartBuilder(sid, init) {
    const c = init ? JSON.parse(JSON.stringify(init)) : { id: null, type: 'COLUMN', ranges: [], anchor: { r: 0, c: 0, dx: 0, dy: 0 }, w: 480, h: 300, options: {} };
    let sheetId = init && init._sid || sid;
    const set = (path, v) => { setPath(c.options, path, v); return b; };
    const as = (t) => () => { c.type = t; return b; };
    const b = complete({
      addRange: (range) => { const g = range._bounds(); c.ranges.push(g.sid === sheetId ? { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 } : { sid: g.sid, r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }); return b; },
      removeRange: (range) => { const g = range._bounds(); c.ranges = c.ranges.filter((x) => !(x.r1 === g.r1 && x.c1 === g.c1 && x.r2 === g.r2 && x.c2 === g.c2 && (x.sid || sheetId) === g.sid)); return b; },
      clearRanges: () => { c.ranges = []; return b; },
      getRanges: () => c.ranges.map((x) => Range(x.sid || sheetId, x.r1, x.c1, x.r2, x.c2)),
      setChartType: (t) => { const n = String(t); if (!MONO_CHART_TYPES.has(n)) throw new Error('Charts of type ' + n + ' are not available in Mono yet (Mono draws column, bar, line, area, pie, scatter, combo, histogram and table charts).'); c.type = n; return b; },
      getChartType: () => CH_ENUMS.ChartType[c.type],
      asColumnChart: as('COLUMN'), asBarChart: as('BAR'), asLineChart: as('LINE'), asAreaChart: as('AREA'), asPieChart: as('PIE'), asScatterChart: as('SCATTER'),
      asComboChart: as('COMBO'), asHistogramChart: as('HISTOGRAM'), asTableChart: as('TABLE'),
      // Bar charts: the bars grow right to left.
      reverseDirection: () => set('reverseDirection', true),
      // Table charts. Each is the Google chart option the method documents.
      enablePaging: (a, b2) => { set('page', a === false ? 'disable' : 'enable'); if (typeof a === 'number') set('pageSize', a); if (typeof b2 === 'number') set('startPage', b2); else if (typeof a !== 'number' && a !== false && getPath(c.options, 'pageSize') == null) set('pageSize', 10); return b; },
      enableRtlTable: (on) => set('rtlTable', !!on),
      enableSorting: (on) => set('sort', on ? 'enable' : 'disable'),
      setFirstRowNumber: (n) => set('firstRowNumber', Number(n)),
      setInitialSortingAscending: (col) => { set('sortColumn', Number(col) - 1); return set('sortAscending', true); },
      setInitialSortingDescending: (col) => { set('sortColumn', Number(col) - 1); return set('sortAscending', false); },
      showRowNumberColumn: (on) => set('showRowNumber', !!on),
      useAlternatingRowStyle: (on) => set('alternatingRowStyle', !!on),
      setOption: (key, v) => set(key, plain(v)),
      setPosition: (row, col, ox, oy) => { c.anchor = { r: Math.max(0, row - 1), c: Math.max(0, col - 1), dx: Number(ox) || 0, dy: Number(oy) || 0 }; return b; },
      getContainer: () => containerInfo(c.anchor),
      setNumHeaders: (n) => { c.numHeaders = Number(n); return b; },
      setTransposeRowsAndColumns: (t) => { c.transpose = !!t; return b; },
      setHiddenDimensionStrategy: (x) => { c.hidden = String(x); return b; }, setMergeStrategy: (x) => { c.merge = String(x); return b; },
      // typed-builder conveniences: each is a Google chart option
      setTitle: (t) => set('title', String(t)), setTitleTextStyle: (st) => set('titleTextStyle', textStyleOpt(st)),
      setLegendPosition: (pos) => set('legend.position', String(pos).toLowerCase()), setLegendTextStyle: (st) => set('legend.textStyle', textStyleOpt(st)),
      setColors: (cs) => set('colors', cs.map((x) => normColor(plain(x)))), setBackgroundColor: (col) => set('backgroundColor', normColor(plain(col))),
      setStacked: () => set('isStacked', true), reverseCategories: () => set('hAxis.direction', -1), set3D: () => set('is3D', true),
      setXAxisTitle: (t) => set('hAxis.title', String(t)), setYAxisTitle: (t) => set('vAxis.title', String(t)),
      setXAxisTextStyle: (st) => set('hAxis.textStyle', textStyleOpt(st)), setYAxisTextStyle: (st) => set('vAxis.textStyle', textStyleOpt(st)),
      setXAxisTitleTextStyle: (st) => set('hAxis.titleTextStyle', textStyleOpt(st)), setYAxisTitleTextStyle: (st) => set('vAxis.titleTextStyle', textStyleOpt(st)),
      useLogScale: () => set('vAxis.logScale', true), setXAxisLogScale: () => set('hAxis.logScale', true), setYAxisLogScale: () => set('vAxis.logScale', true),
      setRange: (lo, hi) => { set('vAxis.viewWindow.min', lo); return set('vAxis.viewWindow.max', hi); },
      setXAxisRange: (lo, hi) => { set('hAxis.viewWindow.min', lo); return set('hAxis.viewWindow.max', hi); },
      setYAxisRange: (lo, hi) => { set('vAxis.viewWindow.min', lo); return set('vAxis.viewWindow.max', hi); },
      setCurveStyle: (st) => set('curveType', String(st) === 'SMOOTH' ? 'function' : 'none'),
      setPointStyle: (st) => set('pointSize', { NONE: 0, TINY: 1, MEDIUM: 3, LARGE: 5, HUGE: 8 }[String(st)] ?? 3),
      build: () => EmbeddedChart(sheetId, c, false),
    }, 'EmbeddedChartBuilder');
    return b;
  }
  function chartPng(sid, spec) {
    if (spec.type === 'TABLE') throw new Error('Table charts can not be turned into images in Mono yet.');
    if (!host.renderChart) throw new Error('Chart images are drawn in the browser: run this script from the Script Studio (Run), not on the server.');
    flush();
    const data = chartSeries(spec, chartTable(spec, (s, r, c) => eng().getValue(s, r, c), sid, null));
    if (!data.series.length) throw new Error('The chart has no numbers to draw.');
    const cfg = chartJsConfig(spec, data);
    if (spec.options && spec.options.backgroundColor) cfg.backgroundColor = spec.options.backgroundColor;
    const bin = atob(host.renderChart(cfg, spec.w || 480, spec.h || 300)); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return makeBlob(bytes, 'image/png', ((spec.options && spec.options.title) || 'chart') + '.png');
  }
  function containerInfo(a) { return complete({ getAnchorRow: () => a.r + 1, getAnchorColumn: () => a.c + 1, getOffsetX: () => a.dx || 0, getOffsetY: () => a.dy || 0 }, 'ContainerInfo'); }
  /** A chart: `spec` is a detached copy until inserted; then it reads the sheet's copy by id. */
  function EmbeddedChart(sid, spec, placed) {
    const cur = () => { if (!placed) return spec; const x = (sheetOf(sid).charts || []).find((y) => y.id === spec.id); if (!x) throw new Error('This chart has been removed.'); return x; };
    const self = complete({
      getChartId: () => (placed ? Number(String(spec.id).replace(/\D/g, '')) || null : null),
      getId: () => (placed ? String(spec.id) : null),
      getRanges: () => cur().ranges.map((x) => Range(x.sid || sid, x.r1, x.c1, x.r2, x.c2)),
      getContainerInfo: () => containerInfo(cur().anchor),
      getNumHeaders: () => (cur().numHeaders == null ? -1 : cur().numHeaders),
      getTransposeRowsAndColumns: () => !!cur().transpose,
      getHiddenDimensionStrategy: () => CH_ENUMS.ChartHiddenDimensionStrategy[cur().hidden || 'IGNORE_BOTH'],
      getMergeStrategy: () => CH_ENUMS.ChartMergeStrategy[cur().merge || 'MERGE_COLUMNS'],
      getOptions: () => { const o = JSON.parse(JSON.stringify(cur().options || {})); return complete({ get: (k) => { const v = getPath(o, k); return v === undefined ? null : v; }, getOrDefault: (k) => { const v = getPath(o, k); return v === undefined ? null : v; } }, 'ChartOptions'); },
      modify: () => chartBuilder(sid, { ...cur(), _sid: sid }),
      // The chart as a PNG, for emails and HtmlService pages: drawn with the page's
      // Chart.js, so it needs a run from the browser (the server has no canvas).
      getAs: (type) => { if (!/^image\/png$/i.test(String(type))) throw new Error('Charts can be turned into image/png in Mono.'); return chartPng(sid, cur()); },
      getBlob: () => chartPng(sid, cur()),
      _spec: () => JSON.parse(JSON.stringify(cur())), _sid: () => sid, _placed: () => placed,
    }, 'EmbeddedChart');
    return self;
  }
  function chartsApi(sid) {
    return {
      newChart: () => chartBuilder(sid, null),
      insertChart: (chart) => {
        const spec = chart._spec(); if (!spec.ranges.length) throw new Error('The chart has no data. Add a range with addRange().');
        spec.id = 'chart' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        mutate('insertChart', () => { const s = sheetOf(sid); traceOp('insertChart', sid, spec.anchor.r, spec.anchor.c, spec.anchor.r, spec.anchor.c); s.charts = [...(s.charts || []), spec]; });
      },
      getCharts: () => (sheetOf(sid).charts || []).map((c) => EmbeddedChart(sid, c, true)),
      updateChart: (chart) => {
        const spec = chart._spec(); if (!spec.id) throw new Error('This chart is not on a sheet yet: use insertChart().');
        mutate('updateChart', () => { const s = sheetOf(sid); if (!(s.charts || []).some((c) => c.id === spec.id)) throw new Error('This chart has been removed.'); s.charts = s.charts.map((c) => (c.id === spec.id ? spec : c)); });
      },
      removeChart: (chart) => { const id = chart._spec().id; mutate('removeChart', () => { const s = sheetOf(sid); s.charts = (s.charts || []).filter((c) => c.id !== id); }); },
    };
  }

  /* --- images over the cells (OverGridImage) --- */
  const IMG_MAX_BYTES = 2 * 1024 * 1024, IMG_MAX_PIXELS = 1000000;
  /** Pixel size from a PNG, GIF or JPEG header (null when unknown). */
  function imageSize(b) {
    if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) return { w: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, h: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0 };
    if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49) return { w: b[6] | b[7] << 8, h: b[8] | b[9] << 8 };
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1], len = b[i + 2] << 8 | b[i + 3];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b[i + 7] << 8 | b[i + 8], h: b[i + 5] << 8 | b[i + 6] };
        i += 2 + len;
      }
    }
    return null;
  }
  const toDataUrl = (bytes, type) => { let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return 'data:' + type + ';base64,' + (typeof btoa === 'function' ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64')); };
  function imageFrom(source) {
    let blob = source;
    if (typeof source === 'string') {
      if (!/^https:\/\//i.test(source)) throw new Error('Invalid argument: url (use an https:// address)');
      blob = services.globals.UrlFetchApp.fetch(source).getBlob();
    }
    if (!blob || typeof blob.getBytes !== 'function') throw new Error('Invalid argument: blobSource');
    const bl = blob.getBlob ? blob.getBlob() : blob;
    const bytes = bl._bytes ? bl._bytes() : Uint8Array.from(bl.getBytes(), (x) => x & 255);
    let type = String(bl.getContentType() || '').toLowerCase();
    const size = imageSize(bytes);
    if (!/^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(type)) { if (size && bytes[0] === 0x89) type = 'image/png'; else if (size && bytes[0] === 0xff) type = 'image/jpeg'; else if (size) type = 'image/gif'; else throw new Error('The image could not be inserted: it is not a PNG, JPEG, GIF, WebP or SVG image.'); }
    if (bytes.length > IMG_MAX_BYTES) throw new Error('The image could not be inserted: images must be smaller than 2 MB.');
    if (size && size.w * size.h > IMG_MAX_PIXELS) throw new Error('The image could not be inserted: images must have fewer than 1 million pixels.');
    return { src: toDataUrl(bytes, type), natW: size ? size.w : 200, natH: size ? size.h : 150 };
  }
  function OverGridImage(sid, id) {
    const cur = () => { const x = (sheetOf(sid).images || []).find((y) => y.id === id); if (!x) throw new Error('This image has been removed.'); return x; };
    const edit = (what, fn) => { mutate(what, () => { const s = sheetOf(sid); cur(); s.images = s.images.map((x) => (x.id === id ? fn({ ...x, anchor: { ...x.anchor } }) || x : x)); }); return self; };
    const px = (v, name) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error('Invalid argument: ' + name); return Math.round(n); };
    const self = complete({
      getSheet: () => Sheet(sid),
      getAnchorCell: () => { const a = cur().anchor; return Range(sid, a.r, a.c, a.r, a.c); },
      getAnchorCellXOffset: () => cur().anchor.dx || 0, getAnchorCellYOffset: () => cur().anchor.dy || 0,
      setAnchorCell: (cell) => { const g = cell._bounds(); if (g.sid !== sid) throw new Error('An image cannot move to another sheet.'); return edit('setAnchorCell', (x) => { x.anchor.r = g.r1; x.anchor.c = g.c1; return x; }); },
      setAnchorCellXOffset: (o) => edit('setAnchorCellXOffset', (x) => { x.anchor.dx = px(o, 'offset'); return x; }),
      setAnchorCellYOffset: (o) => edit('setAnchorCellYOffset', (x) => { x.anchor.dy = px(o, 'offset'); return x; }),
      getWidth: () => cur().w, getHeight: () => cur().h, getInherentWidth: () => cur().natW, getInherentHeight: () => cur().natH,
      setWidth: (w) => edit('setWidth', (x) => { x.w = px(w, 'width'); return x; }), setHeight: (h) => edit('setHeight', (x) => { x.h = px(h, 'height'); return x; }),
      resetSize: () => edit('resetSize', (x) => { x.w = x.natW; x.h = x.natH; return x; }),
      getAltTextTitle: () => cur().altTitle || '', getAltTextDescription: () => cur().altDesc || '',
      setAltTextTitle: (t) => edit('setAltTextTitle', (x) => { x.altTitle = String(t ?? ''); return x; }),
      setAltTextDescription: (t) => edit('setAltTextDescription', (x) => { x.altDesc = String(t ?? ''); return x; }),
      getScript: () => cur().script || '',
      assignScript: (fn) => { const n = String(fn ?? ''); if (n && !/^[A-Za-z_$][\w$]*$/.test(n)) throw new Error('Invalid argument: functionName'); return edit('assignScript', (x) => { if (n) x.script = n; else delete x.script; return x; }); },
      replace: (source) => { const im = imageFrom(source); return edit('replace', (x) => ({ ...x, src: im.src, natW: im.natW, natH: im.natH })); },
      remove: () => { mutate('removeImage', () => { const s = sheetOf(sid); cur(); s.images = s.images.filter((x) => x.id !== id); }); },
    }, 'OverGridImage');
    return self;
  }
  function imagesApi(sid) {
    return {
      insertImage: (source, column, row, offsetX, offsetY) => {
        if (!(column >= 1) || !(row >= 1)) throw new Error('Those rows are out of bounds.');
        const im = imageFrom(source);
        const id = 'img' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const k = Math.min(1, 480 / im.natW, 360 / im.natH);
        mutate('insertImage', () => { const s = sheetOf(sid); traceOp('insertImage', sid, row - 1, column - 1, row - 1, column - 1); s.images = [...(s.images || []), { id, src: im.src, anchor: { r: row - 1, c: column - 1, dx: Number(offsetX) || 0, dy: Number(offsetY) || 0 }, w: Math.round(im.natW * k), h: Math.round(im.natH * k), natW: im.natW, natH: im.natH }]; });
        return OverGridImage(sid, id);
      },
      getImages: () => (sheetOf(sid).images || []).map((x) => OverGridImage(sid, x.id)),
    };
  }

  /* --- pivot tables: Google's PivotTable API over one =PIVOT_TABLE(...) formula --- */
  const PIVOT_FN = makeEnum('PivotTableSummarizeFunction', ENUMS.spreadsheet.PivotTableSummarizeFunction || []);
  const sheetQ = (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : "'" + String(name).replace(/'/g, "''") + "'");
  function PivotTable(sid, r, c) {
    const raw = () => sheetOf(sid).getRaw(r, c);
    const read = () => { const p = readPivotFormula(raw()); if (!p) throw new Error('This pivot table has been removed.'); return p; };
    const source = () => { const p = read(); const g = parseA1(p.source); const s = g.sheet ? WB().sheets.find((x) => x.name.toLowerCase() === g.sheet.toLowerCase()) : sheetOf(sid); if (!s) throw new Error('The pivot table source sheet is missing.'); return { sid: s.id, r1: g.r1, c1: g.c1, r2: g.r2 == null ? s.rows - 1 : g.r2, c2: g.c2 == null ? s.cols - 1 : g.c2 }; };
    const write = (fn) => { const p = read(); fn(p); Range(sid, r, c, r, c).setFormula(writePivotFormula(p)); };
    const list = (text) => String(text || '').split(',').map((x) => x.trim()).filter(Boolean);
    const rel = (absCol) => { const g = source(); const n = Number(absCol) - g.c1; if (!(n >= 1) || n > g.c2 - g.c1 + 1) throw new Error('The column ' + absCol + ' is outside the pivot table source range.'); return n; };
    const abs = (relCol) => source().c1 + relCol;
    function Group(dim, i) {
      const key = dim === 'ROWS' ? 'rows' : 'cols';
      // One group of the formula as data, and back: "-3@YEAR{name=...;limit=5}".
      const item = () => { const x = list(read()[key])[i]; if (x == null) throw new Error('This pivot group has been removed.'); return parseGroupItem(x); };
      const edit = (fn) => { const it = item(); fn(it); write((p) => { const l = list(p[key]); l[i] = formatGroupItem(it); p[key] = l.join(','); }); return g; };
      const opt = (k, v) => edit((it) => { if (v == null) delete it.opts[k]; else it.opts[k] = v; });
      const manual = () => { try { return JSON.parse(item().opts.manual || '{}'); } catch { return {}; } };
      const limitOf = () => complete({
        getPivotGroup: () => g,
        getCountLimit: () => { const n = Number(item().opts.limit); if (!(n > 0)) throw new Error('This pivot group limit has been removed.'); return n; },
        setCountLimit: (n) => { g.setGroupLimit(n); return limitOf(); },
        remove: () => { opt('limit', null); },
      }, 'PivotGroupLimit');
      const g = complete({
        getPivotTable: () => self, getDimension: () => SS_ENUMS.Dimension[dim === 'ROWS' ? 'ROWS' : 'COLUMNS'], getIndex: () => i,
        getSourceDataColumn: () => abs(item().col),
        isSortAscending: () => !item().desc,
        sortAscending: () => edit((it) => { it.desc = false; }), sortDescending: () => edit((it) => { it.desc = true; }),
        // Order the items by a pivot value instead of by their labels. The second
        // argument picks one item of the other dimension ([] = the grand total).
        sortBy: (value, oppositeGroupKeys) => {
          const vi = self.getPivotValues().findIndex((v) => v._i() === (value && value._i ? value._i() : -1));
          if (vi < 0) throw new Error('Invalid argument: value');
          const keys = Array.isArray(oppositeGroupKeys) ? oppositeGroupKeys : [];
          return opt('sort', vi + (keys.length ? '@' + keys.map(String).join(' · ') : ''));
        },
        clearSort: () => edit((it) => { it.desc = false; delete it.opts.sort; }),
        // Totals: for the first row group the Grand Total row, for the second the
        // subtotals, for the first column group the Grand Total columns.
        showTotals: (on) => opt('totals', on === false ? 'off' : null), totalsAreShown: () => item().opts.totals !== 'off',
        // Mono repeats a row label on every row unless told otherwise. (Sheets
        // starts the other way round; a script that sets it explicitly gets what it asked for.)
        showRepeatedLabels: () => opt('repeat', null), hideRepeatedLabels: () => opt('repeat', 'off'), areLabelsRepeated: () => item().opts.repeat !== 'off',
        setDisplayName: (name) => { if (name == null || String(name) === '') throw new Error('Invalid argument: name'); return opt('name', String(name)); },
        resetDisplayName: () => opt('name', null),
        setGroupLimit: (n) => { const k = Number(n); if (!(Number.isInteger(k) && k > 0)) throw new Error('Invalid argument: countLimit'); opt('limit', String(k)); return limitOf(); },
        getGroupLimit: () => (item().opts.limit ? limitOf() : null),
        moveToIndex: (to) => { write((p) => { const l = list(p[key]); const [x] = l.splice(i, 1); l.splice(Math.max(0, Math.min(l.length, to)), 0, x); p[key] = l.join(','); }); return Group(dim, Math.max(0, to)); },
        remove: () => { write((p) => { const l = list(p[key]); l.splice(i, 1); p[key] = l.join(','); }); },
        // Grouping rules. A group has at most one kind: dates by period, numbers
        // by bucket, or named sets of items; setting one clears the others.
        setDateTimeGroupingRule: (type) => { const t = String(type); if (!DATE_RULES.includes(t)) throw new Error('Invalid argument: dateTimeGroupingRuleType'); return edit((it) => { it.rule = t; delete it.opts.hist; delete it.opts.manual; }); },
        getDateTimeGroupingRule: () => { const r = item().rule; return r ? complete({ getRuleType: () => SS_ENUMS.DateTimeGroupingRuleType[r] }, 'DateTimeGroupingRule') : null; },
        setHistogramGroupingRule: (min, max, interval) => {
          const lo = Number(min), hi = Number(max), size = Number(interval);
          if (![lo, hi, size].every(Number.isFinite) || !(size > 0) || !(hi > lo)) throw new Error('Invalid argument: the histogram rule needs a maximum above the minimum and an interval above 0.');
          return edit((it) => { it.rule = null; delete it.opts.manual; it.opts.hist = lo + ':' + hi + ':' + size; });
        },
        addManualGroupingRule: (groupName, members) => {
          if (groupName == null || String(groupName) === '' || !Array.isArray(members) || !members.length) throw new Error('Invalid argument: a manual group needs a name and at least one item.');
          const m = manual(); const names = members.map(String);
          for (const k of Object.keys(m)) { m[k] = m[k].filter((x) => !names.includes(x)); if (!m[k].length) delete m[k]; }   // an item belongs to one group
          m[String(groupName)] = names;
          return edit((it) => { it.rule = null; delete it.opts.hist; it.opts.manual = JSON.stringify(m); });
        },
        removeManualGroupingRule: (groupName) => { const m = manual(); delete m[String(groupName)]; return opt('manual', Object.keys(m).length ? JSON.stringify(m) : null); },
        clearGroupingRule: () => edit((it) => { it.rule = null; delete it.opts.hist; delete it.opts.manual; }),
      }, 'PivotGroup');
      return g;
    }
    function Value(i) {
      const item = () => { const x = list(read().values)[i]; const it = x == null ? null : parseValueItem(x); if (!it) throw new Error('This pivot value has been removed.'); return it; };
      const edit = (fn) => { const it = item(); fn(it); write((p) => { const l = list(p.values); l[i] = formatValueItem(it); p.values = l.join(', '); }); return v; };
      const v = complete({
        _i: () => i,
        getPivotTable: () => self,
        getSourceDataColumn: () => { const it = item(); if (it.fn === 'CALC') throw new Error('A calculated pivot value has no source data column.'); return abs(it.col); },
        getSummarizedBy: () => (item().fn === 'CALC' ? PIVOT_FN.CUSTOM : PIVOT_FN[item().fn]),
        summarizeBy: (f) => { const n = String(f); if (item().fn === 'CALC') { if (n !== 'CUSTOM' && n !== 'SUM') throw new Error('A calculated pivot value is summarized by its formula.'); return v; } if (!SUMMARIZE.includes(n)) throw new Error('Summarizing by ' + n + ' is not available in Mono yet.'); return edit((it) => { it.fn = n; }); },
        getDisplayType: () => SS_ENUMS.PivotValueDisplayType[item().show ? SHOW_AS[item().show] : 'DEFAULT'],
        showAs: (t) => { const k = String(t); const show = Object.keys(SHOW_AS).find((x) => SHOW_AS[x] === k) || null; if (!show && k !== 'DEFAULT') throw new Error('Invalid argument: displayType'); return edit((it) => { it.show = show; }); },
        setDisplayName: (name) => { if (name == null || String(name) === '') throw new Error('Invalid argument: name'); return edit((it) => { it.opts.name = String(name); }); },
        // Only a calculated value has a formula; setting one on an ordinary value is an error in Sheets too.
        getFormula: () => (item().fn === 'CALC' ? item().opts.f : null),
        setFormula: (formula) => { if (item().fn !== 'CALC') throw new Error('Only a calculated pivot value has a formula: use PivotTable.addCalculatedPivotValue(name, formula).'); const f = checkCalc(formula); return edit((it) => { it.opts.f = f; }); },
        remove: () => { write((p) => { const l = list(p.values); l.splice(i, 1); p.values = l.join(', '); }); },
      }, 'PivotValue');
      return v;
    }
    // A calculated value's formula is checked when it is set, against the source's headers, so a typo fails here and not as #REF! in the sheet.
    const checkCalc = (formula) => {
      const f = String(formula ?? '').trim(); if (!f) throw new Error('Invalid argument: formula');
      const g = source(); const header = []; for (let col = g.c1; col <= g.c2; col++) header.push(eng().getValue(g.sid, g.r1, col));
      try { pivotTable([header], { rows: [], cols: [], values: [{ fn: 'CALC', col: 0, calc: true, formula: f }], filters: [] }); } catch (e) { throw new Error(String(e.message).replace(/^PIVOT_TABLE /, '')); }
      return f.startsWith('=') ? f : '=' + f;
    };
    const filterParts = () => String(read().filters || '').split(';').map((x) => x.trim()).filter(Boolean);
    function Filter(i) {
      const part = () => { const x = filterParts()[i]; if (x == null) throw new Error('This pivot filter has been removed.'); const eq = x.indexOf('='); return { col: Number(x.slice(0, eq)), visible: x.slice(eq + 1).split('|') }; };
      const setPart = (txt) => write((p) => { const l = filterParts(); if (txt == null) l.splice(i, 1); else l[i] = txt; p.filters = l.join('; '); });
      const f = complete({
        getPivotTable: () => self, getSourceDataColumn: () => abs(part().col),
        getFilterCriteria: () => SpreadsheetApp.newFilterCriteria().setVisibleValues(part().visible).build(),
        setFilterCriteria: (fc) => { setPart(part().col + '=' + pivotVisible(fc).join('|')); return f; },
        remove: () => { setPart(null); },
      }, 'PivotFilter');
      return f;
    }
    const self = complete({
      getAnchorCell: () => Range(sid, r, c, r, c),
      getSourceDataRange: () => { const g = source(); return Range(g.sid, g.r1, g.c1, g.r2, g.c2); },
      addRowGroup: (col) => { const n = rel(col); write((p) => { p.rows = [...list(p.rows), String(n)].join(','); }); return Group('ROWS', list(read().rows).length - 1); },
      addColumnGroup: (col) => { const n = rel(col); write((p) => { p.cols = [...list(p.cols), String(n)].join(','); }); return Group('COLUMNS', list(read().cols).length - 1); },
      // A value computed from the others: "=SUM(Price)/SUM(Qty)". Columns are named by their header.
      addCalculatedPivotValue: (name, formula) => {
        if (name == null || String(name) === '') throw new Error('Invalid argument: name');
        const f = checkCalc(formula);
        write((p) => { p.values = [...list(p.values), formatValueItem({ fn: 'CALC', col: 0, show: null, opts: { name: String(name), f } })].join(', '); });
        return Value(list(read().values).length - 1);
      },
      addPivotValue: (col, fn) => { const n = rel(col); const f = String(fn || 'SUM'); if (!SUMMARIZE.includes(f)) throw new Error('Summarizing by ' + f + ' is not available in Mono yet.'); write((p) => { p.values = [...list(p.values), f + ':' + n].join(', '); }); return Value(list(read().values).length - 1); },
      addFilter: (col, fc) => { const n = rel(col); const vis = pivotVisible(fc); write((p) => { p.filters = [...filterParts(), n + '=' + vis.join('|')].join('; '); }); return Filter(filterParts().length - 1); },
      getRowGroups: () => list(read().rows).map((_, i) => Group('ROWS', i)), getColumnGroups: () => list(read().cols).map((_, i) => Group('COLUMNS', i)),
      getPivotValues: () => list(read().values).map((_, i) => Value(i)), getFilters: () => filterParts().map((_, i) => Filter(i)),
      remove: () => { read(); Range(sid, r, c, r, c).clearContent(); },
      getValuesDisplayOrientation: () => SS_ENUMS.Dimension.COLUMNS,
      setValuesDisplayOrientation: (d) => { if (String(d) !== 'COLUMNS') throw new Error('Mono shows pivot values as columns.'); return self; },
    }, 'PivotTable');
    return self;
  }
  // Mono pivot filters keep a list of visible values, like the Sheets filter list.
  function pivotVisible(fc) {
    const spec = fc && fc._spec ? fc._spec() : {};
    if (spec.criteria || (spec.hidden && spec.hidden.length && !(spec.visible && spec.visible.length))) throw new Error('Pivot filters in Mono use visible values: SpreadsheetApp.newFilterCriteria().setVisibleValues([...]).');
    return (spec.visible || []).map(String).map((v) => v.replace(/[|;]/g, ' '));
  }
  function pivotsOn(sid) {
    const out = []; const s = sheetOf(sid);
    for (const [k, cell] of s.cells) if (cell && typeof cell.raw === 'string' && /^=\s*PIVOT_TABLE\s*\(/i.test(cell.raw)) { const [r, c] = k.split(',').map(Number); out.push({ r, c }); }
    return out.sort((a, b) => a.r - b.r || a.c - b.c).map(({ r, c }) => PivotTable(sid, r, c));
  }

  /* --- slicers: filter controls placed on a sheet --- */
  function Slicer(sid, id) {
    const cur = () => { const x = (sheetOf(sid).slicers || []).find((y) => y.id === id); if (!x) throw new Error('This slicer has been removed.'); return x; };
    const edit = (what, fn) => { mutate(what, () => { const s = sheetOf(sid); cur(); s.slicers = s.slicers.map((x) => (x.id === id ? fn(JSON.parse(JSON.stringify(x))) || x : x)); }); return self; };
    const self = complete({
      getRange: () => { const g = cur().range; return Range(sid, g.r1, g.c1, g.r2, g.c2); },
      setRange: (rg) => { const g = rg._bounds(); if (g.sid !== sid) throw new Error('A slicer cannot use data on another sheet.'); return edit('Slicer.setRange', (x) => { x.range = { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }; if (x.col != null && (x.col < g.c1 || x.col > g.c2)) { x.col = null; x.criteria = null; } return x; }); },
      // Google numbers the column within the range: 1 = the range's first column.
      getColumnPosition: () => { const x = cur(); return x.col == null ? null : x.col - x.range.c1 + 1; },
      getFilterCriteria: () => { const x = cur(); return x.criteria ? filterCriteria(x.criteria) : null; },
      setColumnFilterCriteria: (pos, fc) => { const x = cur(); const c = x.range.c1 + Number(pos) - 1; if (!(c >= x.range.c1 && c <= x.range.c2)) throw new Error('The column position is outside the slicer range.'); return edit('Slicer.setColumnFilterCriteria', (y) => { y.col = c; y.criteria = fc ? (fc._spec ? fc._spec() : fc) : null; return y; }); },
      getContainerInfo: () => containerInfo(cur().anchor),
      setPosition: (row, col, ox, oy) => edit('Slicer.setPosition', (x) => { x.anchor = { r: Math.max(0, row - 1), c: Math.max(0, col - 1), dx: Number(ox) || 0, dy: Number(oy) || 0 }; return x; }),
      getTitle: () => cur().title || '', setTitle: (t) => edit('Slicer.setTitle', (x) => { if (t) x.title = String(t); else delete x.title; return x; }),
      getBackgroundColorObject: () => (cur().bg ? rgbColor(cur().bg) : null),
      setBackgroundColor: (c) => edit('Slicer.setBackgroundColor', (x) => { const v = colorArg(c); if (v) x.bg = v; else delete x.bg; return x; }),
      setBackgroundColorObject: (c) => self.setBackgroundColor(c),
      getTitleHorizontalAlignment: () => cur().titleAlign || 'left', setTitleHorizontalAlignment: (a) => edit('Slicer.setTitleHorizontalAlignment', (x) => { x.titleAlign = String(a).toLowerCase(); return x; }),
      // The title's own text style (bold, italic, size, colour, font), drawn by the grid on the slicer.
      getTitleTextStyle: () => textStyleOf(cur().titleStyle || {}),
      setTitleTextStyle: (st) => edit('Slicer.setTitleTextStyle', (x) => { const p = st && st._patch ? st._patch() : null; const o = {}; if (p) for (const k of Object.keys(p)) if (p[k] !== undefined) o[k] = p[k]; if (Object.keys(o).length) x.titleStyle = o; else delete x.titleStyle; return x; }),
      isAppliedToPivotTables: () => cur().pivots !== false, setApplyToPivotTables: (on) => edit('Slicer.setApplyToPivotTables', (x) => { x.pivots = !!on; return x; }),
      remove: () => { mutate('Slicer.remove', () => { const s = sheetOf(sid); cur(); s.slicers = s.slicers.filter((x) => x.id !== id); }); },
    }, 'Slicer');
    return self;
  }
  function slicersApi(sid) {
    return {
      insertSlicer: (range, row, col, ox, oy) => {
        const g = range._bounds(); if (g.sid !== sid) throw new Error('A slicer must be on the same sheet as its data.');
        if (!(row >= 1) || !(col >= 1)) throw new Error('Those rows are out of bounds.');
        const id = 'slicer' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        mutate('insertSlicer', () => { const s = sheetOf(sid); s.slicers = [...(s.slicers || []), { id, range: { r1: g.r1, c1: g.c1, r2: g.r2, c2: g.c2 }, col: null, criteria: null, anchor: { r: row - 1, c: col - 1, dx: Number(ox) || 0, dy: Number(oy) || 0 }, w: 200, h: 64 }]; });
        return Slicer(sid, id);
      },
      getSlicers: () => (sheetOf(sid).slicers || []).map((x) => Slicer(sid, x.id)),
    };
  }

  function Range(sid, r1, c1, r2, c2, open = null) {
    if (r1 < 0 || c1 < 0) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    const sh = () => { const s = sheetOf(sid); if (!s) throw new Error('Sheet not found'); return s; };
    const nr = r2 - r1 + 1, nc = c2 - c1 + 1;
    const grid = (fn) => { flush(); const out = new Array(nr); for (let r = 0; r < nr; r++) { const row = new Array(nc); for (let c = 0; c < nc; c++) row[c] = fn(r1 + r, c1 + c); out[r] = row; } return out; };
    const each = (fn) => { for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) fn(r, c); };
    const shiftCells = (dir) => {
      flush();
      mutate('shiftCells', () => {
        const s = sh(); const line = traceOp(dir === 'down' || dir === 'right' ? 'insertCells' : 'deleteCells', sid, r1, c1, r2, c2);
        const vertical = dir === 'down' || dir === 'up';
        checkProtected(s, r1, c1, vertical ? s.rows - 1 : r2, vertical ? c2 : s.cols - 1);
        const n = vertical ? nr : nc, last = vertical ? s.rows - 1 : s.cols - 1;
        const get = (i, j) => (vertical ? s.getCellObj(i, j) : s.getCellObj(j, i));
        const put = (i, j, o) => { const [r, c] = vertical ? [i, j] : [j, i]; if (!o && !s.getCellObj(r, c)) return; s.setCellObj(r, c, o ? { ...o } : null); writeRaw(s, r, c, o && o.raw != null ? o.raw : '', line); };
        const from = vertical ? r1 : c1, lo = vertical ? c1 : r1, hi = vertical ? c2 : r2;
        for (let j = lo; j <= hi; j++) {
          if (dir === 'down' || dir === 'right') { for (let i = last; i >= from; i--) put(i + n, j, get(i, j)); for (let i = from; i < from + n; i++) put(i, j, null); }
          else { for (let i = from; i <= last; i++) put(i, j, i + n <= last ? get(i + n, j) : null); }
        }
        R.lastRow.delete(sid);
      });
    };
    const styleAt = (r, c) => sh().getStyle(r, c) || {};
    // A cell's link is its HYPERLINK formula's first argument, when that is a literal.
    const linkAt = (r, c) => { const m = /^=\s*HYPERLINK\s*\(\s*"((?:[^"]|"")*)"/i.exec(sh().getRaw(r, c) || ''); return m ? m[1].replace(/""/g, '"') : null; };
    const setStyleAll = (what, patch) => mutate(what, () => { const s = sh(); checkProtected(s, r1, c1, r2, c2); traceOp(what, sid, r1, c1, r2, c2); each((r, c) => s.setStyle(r, c, patch)); });
    const setStyle2D = (what, vals, toPatch) => mutate(what, () => {
      const s = sh(); dims(vals, what); checkProtected(s, r1, c1, r2, c2); traceOp(what, sid, r1, c1, r2, c2);
      for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) s.setStyle(r1 + r, c1 + c, toPatch(vals[r][c]));
    });
    const dims = (vals, what) => {
      if (!Array.isArray(vals) || !vals.every(Array.isArray)) throw new Error('The parameters (' + typeof vals + ') don\'t match the method signature for SpreadsheetApp.Range.' + what + '.');
      if (vals.length !== nr) throw new Error('The number of rows in the data does not match the number of rows in the range. The data has ' + vals.length + ' but the range has ' + nr + '.');
      for (const row of vals) if (row.length !== nc) throw new Error('The number of columns in the data does not match the number of columns in the range. The data has ' + row.length + ' but the range has ' + nc + '.');
    };
    const writeAll = (what, valueFn) => mutate(what, () => {
      const s = sh(); checkProtected(s, r1, c1, r2, c2);
      const line = traceOp(what, sid, r1, c1, r2, c2);
      each((r, c) => valueFn(s, r, c, line));
    });
    const pair = (single, plural, fn) => { self[single] = () => { flush(); return fn(r1, c1); }; self[plural] = () => grid(fn); };
    const haOut = (v) => ({ left: 'left', center: 'center', right: 'right', l: 'left', c: 'center', r: 'right' }[v] || 'general');
    const vaOut = (v) => ({ top: 'top', middle: 'middle', bottom: 'bottom', t: 'top', m: 'middle', b: 'bottom' }[v] || 'bottom');
    const haIn = (v) => { if (v == null || v === 'normal' || v === 'general') return false; const s = String(v).toLowerCase(); if (!['left', 'center', 'right'].includes(s)) throw new Error('Invalid argument: ' + v); return s; };
    const vaIn = (v) => { if (v == null) return false; const s = String(v).toLowerCase(); if (!['top', 'middle', 'bottom'].includes(s)) throw new Error('Invalid argument: ' + v); return s; };
    const lineOut = (st) => st.u && st.s ? 'underline' : st.u ? 'underline' : st.s ? 'line-through' : 'none';
    const lineIn = (v) => { const s = v == null ? 'none' : String(v); if (s === 'underline') return { u: 1, s: false }; if (s === 'line-through') return { u: false, s: 1 }; if (s === 'none') return { u: false, s: false }; throw new Error('Invalid argument: ' + v); };
    const WS = SS_ENUMS.WrapStrategy;
    const wsOut = (st) => { const w = st.ws || (st.wrap ? 'wrap' : 'overflow'); return WS[w === 'wrap' ? 'WRAP' : w === 'clip' ? 'CLIP' : 'OVERFLOW']; };
    const wsIn = (v) => { const s = String(v).toUpperCase(); return { ws: s === 'WRAP' ? 'wrap' : s === 'CLIP' ? 'clip' : 'overflow', wrap: false }; };
    const nfOut = (r, c) => { const nf = sh().getFormat(r, c); if (!nf) return '0.###############'; const sp = resolveSpec(nf); return sp === 'date' ? 'dd/MM/yyyy' : sp === 'time' ? 'HH:mm:ss' : sp === 'datetime' ? 'dd/MM/yyyy HH:mm' : sp === 'plain' ? '@' : sp === 'sci' ? '0.00E+00' : String(sp); };
    const bandOf = (a, b) => ({ r1: a, r2: b });

    const self = {
      toString: () => 'Range',
      /* --- shape --- */
      // A range that was asked for as whole columns or rows reads back that
      // way ("B:B", "2:5"), as in Sheets - not as the cells it covers today.
      getA1Notation: () => {
        if (open && open.rows && !open.cols) return (r1 === 0 ? colToLetters(c1) : a1(r1, c1)) + ':' + colToLetters(c2);   // "B:B", or "B2:B"
        if (open && open.cols && !open.rows) return (c1 === 0 ? String(r1 + 1) : a1(r1, c1)) + ':' + (r2 + 1);               // "2:5", or "B2:5"
        return (nr === 1 && nc === 1) ? a1(r1, c1) : a1(r1, c1) + ':' + a1(r2, c2);
      },
      getRow: () => r1 + 1, getRowIndex: () => r1 + 1, getColumn: () => c1 + 1,
      getLastRow: () => r2 + 1, getLastColumn: () => c2 + 1,
      getNumRows: () => nr, getNumColumns: () => nc, getHeight: () => nr, getWidth: () => nc,
      getSheet: () => Sheet(sid), getGridId: () => gridId(sid),
      isStartRowBounded: () => true, isStartColumnBounded: () => true, isEndRowBounded: () => true, isEndColumnBounded: () => true,
      getCell: (row, col) => { if (row < 1 || col < 1 || row > nr || col > nc) throw new Error('Cell reference out of range'); return Range(sid, r1 + row - 1, c1 + col - 1, r1 + row - 1, c1 + col - 1); },
      offset: (dr, dc, rows, cols) => { const h = rows == null ? nr : rows, w = cols == null ? nc : cols; if (h < 1 || w < 1) throw new Error('The number of rows and columns must be at least 1.'); return Range(sid, r1 + dr, c1 + dc, r1 + dr + h - 1, c1 + dc + w - 1); },
      getDataRegion: (dimension) => {
        flush(); const s = sh();
        const filled = (r, c) => r >= 0 && c >= 0 && r < s.rows && c < s.cols && !isBlankCell(sid, r, c);
        let a = r1, b = r2, l = c1, rr = c2, grew = true;
        const byRow = dimension == null || String(dimension) === 'ROWS', byCol = dimension == null || String(dimension) === 'COLUMNS';
        while (grew) {
          grew = false;
          if (byRow) { for (let c = l - (byCol ? 1 : 0); c <= rr + (byCol ? 1 : 0); c++) { if (filled(a - 1, c)) { a--; grew = true; break; } } for (let c = l - (byCol ? 1 : 0); c <= rr + (byCol ? 1 : 0); c++) { if (filled(b + 1, c)) { b++; grew = true; break; } } }
          if (byCol) { for (let r = a - (byRow ? 1 : 0); r <= b + (byRow ? 1 : 0); r++) { if (filled(r, l - 1)) { l--; grew = true; break; } } for (let r = a - (byRow ? 1 : 0); r <= b + (byRow ? 1 : 0); r++) { if (filled(r, rr + 1)) { rr++; grew = true; break; } } }
        }
        return Range(sid, Math.max(0, a), Math.max(0, l), b, rr);
      },
      getNextDataCell: (direction) => {
        flush(); const s = sh(); const d = String(direction);
        const step = { UP: [-1, 0], DOWN: [1, 0], PREVIOUS: [0, -1], NEXT: [0, 1] }[d];
        if (!step) throw new Error('Invalid argument: direction');
        let r = d === 'DOWN' ? r2 : r1, c = d === 'NEXT' ? c2 : c1;
        const inb = (rr, cc) => rr >= 0 && cc >= 0 && rr < s.rows && cc < s.cols;
        const startBlank = isBlankCell(sid, r, c);
        const nextBlank = inb(r + step[0], c + step[1]) ? isBlankCell(sid, r + step[0], c + step[1]) : true;
        if (!startBlank && !nextBlank) { while (inb(r + step[0], c + step[1]) && !isBlankCell(sid, r + step[0], c + step[1])) { r += step[0]; c += step[1]; } }
        else { r += step[0]; c += step[1]; while (inb(r, c) && isBlankCell(sid, r, c)) { r += step[0]; c += step[1]; } if (!inb(r, c)) { r -= step[0]; c -= step[1]; } }
        return Range(sid, r, c, r, c);
      },
      isBlank: () => { flush(); for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (!isBlankCell(sid, r, c)) return false; return true; },
      /* --- values --- */
      getValue: () => { flush(); return asCellImage(toScriptValue(eng(), sid, r1, c1, tz())); },
      getValues: () => grid((r, c) => asCellImage(toScriptValue(eng(), sid, r, c, tz()))),
      getDisplayValue: () => { flush(); return eng().getDisplay(sid, r1, c1); },
      getDisplayValues: () => grid((r, c) => eng().getDisplay(sid, r, c)),
      setValue: (v) => { writeAll('setValue', (s, r, c, line) => writeValue(s, r, c, v, line)); return self; },
      setValues: (vals) => { dims(vals, 'setValues'); mutate('setValues', () => { const s = sh(); checkProtected(s, r1, c1, r2, c2); const line = traceOp('setValues', sid, r1, c1, r2, c2); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) writeValue(s, r1 + r, c1 + c, vals[r][c], line); }); return self; },
      getFormula: () => { const raw = eng().getRaw(sid, r1, c1); return typeof raw === 'string' && raw[0] === '=' ? raw : ''; },
      getFormulas: () => grid((r, c) => { const raw = eng().getRaw(sid, r, c); return typeof raw === 'string' && raw[0] === '=' ? raw : ''; }),
      setFormula: (f) => { writeAll('setFormula', (s, r, c, line) => writeRaw(s, r, c, shiftFormula(String(f), r - r1, c - c1), line)); return self; },
      setFormulas: (fs) => { dims(fs, 'setFormulas'); mutate('setFormulas', () => { const s = sh(); checkProtected(s, r1, c1, r2, c2); const line = traceOp('setFormulas', sid, r1, c1, r2, c2); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) writeRaw(s, r1 + r, c1 + c, String(fs[r][c] ?? ''), line); }); return self; },
      getFormulaR1C1: () => { const f = self.getFormula(); return f ? a1ToR1C1(f, r1, c1) : null; },
      getFormulasR1C1: () => grid((r, c) => { const raw = eng().getRaw(sid, r, c); return typeof raw === 'string' && raw[0] === '=' ? a1ToR1C1(raw, r, c) : ''; }),
      setFormulaR1C1: (f) => { writeAll('setFormulaR1C1', (s, r, c, line) => writeRaw(s, r, c, r1c1ToA1(String(f), r, c), line)); return self; },
      setFormulasR1C1: (fs) => { dims(fs, 'setFormulasR1C1'); mutate('setFormulasR1C1', () => { const s = sh(); const line = traceOp('setFormulasR1C1', sid, r1, c1, r2, c2); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) writeRaw(s, r1 + r, c1 + c, r1c1ToA1(String(fs[r][c] ?? ''), r1 + r, c1 + c), line); }); return self; },
      clearContent: () => { writeAll('clearContent', (s, r, c, line) => { if (s.getRaw(r, c) !== '') writeRaw(s, r, c, '', line); }); return self; },
      clearFormat: () => { mutate('clearFormat', () => { const s = sh(); traceOp('clearFormat', sid, r1, c1, r2, c2); each((r, c) => { const o = s.getCellObj(r, c); if (o && (o.st || o.nf)) { delete o.st; delete o.nf; s.setCellObj(r, c, o); } }); }); return self; },
      clearNote: () => { mutate('clearNote', () => { const s = sh(); each((r, c) => { if (s.getNote(r, c)) s.setNote(r, c, ''); }); }); return self; },
      clearDataValidations: () => { mutate('clearDataValidations', () => { removeValidations(sh(), r1, c1, r2, c2); }); return self; },
      clear: (opts) => {
        const o = opts || {};
        const all = !opts || (!o.contentsOnly && !o.formatOnly && !o.commentsOnly && !o.validationsOnly);
        if (all || o.contentsOnly) self.clearContent();
        if (all || o.formatOnly) self.clearFormat();
        if (all || o.commentsOnly) mutate('clear', () => { const s = sh(); each((r, c) => s.clearNotesAndComments(r, c)); });
        if (o.validationsOnly || (all && !o.skipFilteredRows)) { if (o.validationsOnly) self.clearDataValidations(); }
        return self;
      },
      /* --- notes --- */
      getNote: () => sh().getNote(r1, c1) || '',
      getNotes: () => grid((r, c) => sh().getNote(r, c) || ''),
      setNote: (t) => { mutate('setNote', () => { const s = sh(); each((r, c) => s.setNote(r, c, t == null ? '' : String(t))); }); return self; },
      setNotes: (ts) => { dims(ts, 'setNotes'); mutate('setNotes', () => { const s = sh(); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) s.setNote(r1 + r, c1 + c, ts[r][c] == null ? '' : String(ts[r][c])); }); return self; },
      /* --- formats --- */
      getNumberFormat: () => nfOut(r1, c1), getNumberFormats: () => grid(nfOut),
      setNumberFormat: (f) => { mutate('setNumberFormat', () => { const s = sh(); traceOp('setNumberFormat', sid, r1, c1, r2, c2); each((r, c) => s.setFormat(r, c, f == null ? null : String(f))); }); return self; },
      setNumberFormats: (fs) => { dims(fs, 'setNumberFormats'); mutate('setNumberFormats', () => { const s = sh(); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) s.setFormat(r1 + r, c1 + c, fs[r][c] == null ? null : String(fs[r][c])); }); return self; },
      setBackground: (col) => { setStyleAll('setBackground', { bg: normColor(col) || false }); return self; },
      setBackgroundRGB: (r, g, b) => self.setBackground('#' + [r, g, b].map((x) => Math.max(0, Math.min(255, x | 0)).toString(16).padStart(2, '0')).join('')),
      setBackgrounds: (vals) => { setStyle2D('setBackgrounds', vals, (v) => ({ bg: normColor(v) || false })); return self; },
      setBackgroundObject: (o) => { const v = colorValue(o); if (v && v.startsWith('theme:')) { setStyleAll('setBackgroundObject', { bg: v }); return self; } return self.setBackground(v); },
      setBackgroundObjects: (vals) => { dims(vals, 'setBackgroundObjects'); setStyle2D('setBackgroundObjects', vals, (o) => { const v = colorValue(o); return { bg: v && v.startsWith('theme:') ? v : normColor(v) || false }; }); return self; },
      setFontColor: (col) => { setStyleAll('setFontColor', { fg: normColor(col) || false, fc: false }); return self; },
      setFontColors: (vals) => { setStyle2D('setFontColors', vals, (v) => ({ fg: normColor(v) || false, fc: false })); return self; },
      setFontColorObject: (o) => { const v = colorValue(o); if (v && v.startsWith('theme:')) { setStyleAll('setFontColorObject', { fg: v }); return self; } return self.setFontColor(v); },
      setFontColorObjects: (vals) => { dims(vals, 'setFontColorObjects'); setStyle2D('setFontColorObjects', vals, (o) => { const v = colorValue(o); return { fg: v && v.startsWith('theme:') ? v : normColor(v) || false }; }); return self; },
      setFontFamily: (f) => { setStyleAll('setFontFamily', { ff: f || false }); return self; },
      setFontFamilies: (vals) => { setStyle2D('setFontFamilies', vals, (v) => ({ ff: v || false })); return self; },
      setFontSize: (n) => { setStyleAll('setFontSize', { fs: n || false }); return self; },
      setFontSizes: (vals) => { setStyle2D('setFontSizes', vals, (v) => ({ fs: v || false })); return self; },
      setFontWeight: (w) => { setStyleAll('setFontWeight', { b: w === 'bold' ? 1 : false }); return self; },
      setFontWeights: (vals) => { setStyle2D('setFontWeights', vals, (v) => ({ b: v === 'bold' ? 1 : false })); return self; },
      setFontStyle: (v) => { setStyleAll('setFontStyle', { i: v === 'italic' ? 1 : false }); return self; },
      setFontStyles: (vals) => { setStyle2D('setFontStyles', vals, (v) => ({ i: v === 'italic' ? 1 : false })); return self; },
      setFontLine: (v) => { setStyleAll('setFontLine', lineIn(v)); return self; },
      setFontLines: (vals) => { setStyle2D('setFontLines', vals, lineIn); return self; },
      setHorizontalAlignment: (v) => { setStyleAll('setHorizontalAlignment', { ha: haIn(v) }); return self; },
      setHorizontalAlignments: (vals) => { setStyle2D('setHorizontalAlignments', vals, (v) => ({ ha: haIn(v) })); return self; },
      setVerticalAlignment: (v) => { setStyleAll('setVerticalAlignment', { va: vaIn(v) }); return self; },
      setVerticalAlignments: (vals) => { setStyle2D('setVerticalAlignments', vals, (v) => ({ va: vaIn(v) })); return self; },
      setWrap: (on) => { setStyleAll('setWrap', { ws: on ? 'wrap' : 'overflow', wrap: false }); return self; },
      setWraps: (vals) => { setStyle2D('setWraps', vals, (v) => ({ ws: v ? 'wrap' : 'overflow', wrap: false })); return self; },
      setWrapStrategy: (s) => { setStyleAll('setWrapStrategy', wsIn(s)); return self; },
      setWrapStrategies: (vals) => { setStyle2D('setWrapStrategies', vals, wsIn); return self; },
      setTextRotation: (deg) => { const d = typeof deg === 'number' ? deg : deg && deg.getDegrees ? deg.getDegrees() : 0; if (d < -90 || d > 90) throw new Error('Invalid argument: degrees'); setStyleAll('setTextRotation', { rot: d || false, vt: false }); return self; },
      setTextRotations: (vals) => { setStyle2D('setTextRotations', vals, (v) => ({ rot: (v && v.getDegrees ? v.getDegrees() : v) || false })); return self; },
      setVerticalText: (on) => { setStyleAll('setVerticalText', { vt: on ? 1 : false }); return self; },
      setTextDirection: (d) => { setStyleAll('setTextDirection', { dir: d == null ? false : String(d) }); return self; },
      setTextDirections: (vals) => { setStyle2D('setTextDirections', vals, (d) => ({ dir: d == null ? false : String(d) })); return self; },
      setShowHyperlink: (on) => { setStyleAll('setShowHyperlink', { nolink: on ? false : 1 }); return self; },
      setTextStyle: (ts) => { const p = ts && ts._patch ? ts._patch() : {}; const patch = {}; for (const k of Object.keys(p)) if (p[k] !== undefined) patch[k] = p[k]; setStyleAll('setTextStyle', patch); return self; },
      setTextStyles: (vals) => { setStyle2D('setTextStyles', vals, (ts) => { const p = ts && ts._patch ? ts._patch() : {}; const o = {}; for (const k of Object.keys(p)) if (p[k] !== undefined) o[k] = p[k]; return o; }); return self; },
      setRichTextValue: (rtv) => { writeAll('setRichTextValue', (s, r, c, line) => { const url = rtv && rtv.getLinkUrl && rtv.getLinkUrl(); const q = (x) => '"' + String(x).replace(/"/g, '""') + '"'; writeRaw(s, r, c, !rtv ? '' : url ? '=HYPERLINK(' + q(url) + ',' + q(rtv.getText()) + ')' : rtv.getText(), line); const st = rtv && rtv.getTextStyle && rtv.getTextStyle()._patch(); if (st) { const o = {}; for (const k of Object.keys(st)) if (st[k] !== undefined) o[k] = st[k]; s.setStyle(r, c, o); } }); return self; },
      setRichTextValues: (vals) => { dims(vals, 'setRichTextValues'); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) Range(sid, r1 + r, c1 + c, r1 + r, c1 + c).setRichTextValue(vals[r][c]); return self; },
      setBorder: (top, left, bottom, right, vertical, horizontal, color, style) => {
        mutate('setBorder', () => {
          const s = sh(); traceOp('setBorder', sid, r1, c1, r2, c2);
          const side = () => ({ style: style ? String(style).toLowerCase().replace('solid_medium', 'solid').replace('solid_thick', 'solid') : 'solid', color: normColor(color) || '#000000', w: String(style || '').includes('THICK') ? 3 : String(style || '').includes('MEDIUM') ? 2 : 1 });
          each((r, c) => {
            const cur = s.getStyle(r, c) || {};
            const bd = cur.bd && typeof cur.bd === 'object' ? { ...cur.bd } : cur.bd === 'all' ? { t: side(), b: side(), l: side(), r: side() } : {};
            const apply = (key, flag) => { if (flag === true) bd[key] = side(); else if (flag === false) delete bd[key]; };
            apply('t', r === r1 ? top : horizontal); apply('b', r === r2 ? bottom : horizontal);
            apply('l', c === c1 ? left : vertical); apply('r', c === c2 ? right : vertical);
            s.setStyle(r, c, { bd: Object.keys(bd).length ? bd : false });
          });
        });
        return self;
      },
      copyFormatToRange: (sheetOrId, col, colEnd, row, rowEnd) => { const dsid = sheetIdArg(sheetOrId); copyBlock(sid, r1, c1, r2, c2, dsid, row - 1, col - 1, rowEnd - 1, colEnd - 1, 'format'); return self; },
      copyValuesToRange: (sheetOrId, col, colEnd, row, rowEnd) => { const dsid = sheetIdArg(sheetOrId); copyBlock(sid, r1, c1, r2, c2, dsid, row - 1, col - 1, rowEnd - 1, colEnd - 1, 'values'); return self; },
      copyTo: (dest, a, b) => {
        const d = dest._bounds();
        let mode = 'all', transposed = false;
        if (a && typeof a === 'object' && !a.name) { if (a.contentsOnly) mode = 'values'; if (a.formatOnly) mode = 'format'; }   // contentsOnly is Google's "paste values only": results, not formulas
        else if (a != null) { const t = String(a); mode = t === 'PASTE_VALUES' ? 'values' : t === 'PASTE_FORMAT' ? 'format' : t === 'PASTE_FORMULA' ? 'contents' : t === 'PASTE_NO_BORDERS' ? 'noborders' : t === 'PASTE_DATA_VALIDATION' ? 'validation' : t === 'PASTE_CONDITIONAL_FORMATTING' ? 'cf' : 'all'; transposed = !!b; }
        const rowsOut = transposed ? nc : nr, colsOut = transposed ? nr : nc;
        // Like Sheets: a single-cell destination expands to the source size; a bigger one tiles.
        const er = d.nr === 1 && d.nc === 1 ? d.r1 + rowsOut - 1 : d.r2, ec = d.nr === 1 && d.nc === 1 ? d.c1 + colsOut - 1 : d.c2;
        copyBlock(sid, r1, c1, r2, c2, d.sid, d.r1, d.c1, er, ec, mode, transposed);
      },
      moveTo: (dest) => {
        const d = dest._bounds();
        flush();
        mutate('moveTo', () => {
          const s = sh(), t = sheetOf(d.sid);
          checkProtected(s, r1, c1, r2, c2); checkProtected(t, d.r1, d.c1, d.r1 + nr - 1, d.c1 + nc - 1);
          const line = traceOp('moveTo', sid, r1, c1, r2, c2);
          const objs = []; for (let r = 0; r < nr; r++) { objs.push([]); for (let c = 0; c < nc; c++) objs[r].push(s.getCellObj(r1 + r, c1 + c)); }
          each((r, c) => { if (s.getCellObj(r, c)) { s.setCellObj(r, c, null); writeRaw(s, r, c, '', line); } });
          for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) { const o = objs[r][c]; const rr = d.r1 + r, cc = d.c1 + c; t.setCellObj(rr, cc, o ? { ...o } : null); writeRaw(t, rr, cc, o && o.raw != null ? o.raw : '', line); }
        });
      },
      /* --- insert / delete cells (shift the rest of the rows or columns) --- */
      // ponytail: moves cells like the grid's own Insert/Delete cells; formulas
      // pointing at shifted cells are not re-pointed (Google re-points them).
      insertCells: (dim) => { shiftCells(String(dim) === 'COLUMNS' ? 'right' : 'down'); return self; },
      /* --- alternating colours, groups, developer metadata (Phase 3) --- */
      applyRowBanding: (theme, showHeader, showFooter) => applyBanding(sid, { r1, c1, r2, c2 }, 'row', theme, showHeader, showFooter),
      applyColumnBanding: (theme, showHeader, showFooter) => applyBanding(sid, { r1, c1, r2, c2 }, 'col', theme, showHeader, showFooter),
      getBandings: () => bandingsIn(sid, { r1, c1, r2, c2 }),
      createPivotTable: (sourceData) => {
        const g = sourceData._bounds(); const src = sheetOf(g.sid);
        const ref = (g.sid === sid ? '' : sheetQ(src.name) + '!') + a1(g.r1, g.c1) + ':' + a1(g.r2, g.c2);
        Range(sid, r1, c1, r1, c1).setFormula(writePivotFormula({ source: ref, rows: '', cols: '', values: '' }));
        return PivotTable(sid, r1, c1);
      },
      getPivotTables: () => pivotsOn(sid).filter((p) => { const a = p.getAnchorCell(); const rr = a.getRow() - 1, cc = a.getColumn() - 1; return rr >= r1 && rr <= r2 && cc >= c1 && cc <= c2; }),
      shiftRowGroupDepth: (delta) => { shiftGroupDepth(sid, 'row', r1, r2, Math.trunc(Number(delta) || 0)); return self; },
      shiftColumnGroupDepth: (delta) => { shiftGroupDepth(sid, 'col', c1, c2, Math.trunc(Number(delta) || 0)); return self; },
      collapseGroups: () => {
        for (const [axis, a, b] of [['row', r1, r2], ['col', c1, c2]]) {
          const all = groupsOf(groupsData(sid, axis));
          let pick = all.filter((g) => g.start >= a && g.end <= b && !g.collapsed);
          if (!pick.length) { const part = all.filter((g) => !g.collapsed && !(g.end < a || g.start > b)).sort((x, y) => y.depth - x.depth); pick = part.slice(0, 1); }
          if (pick.length) writeGroups(sid, axis, 'collapseGroups', (d) => { for (const g of pick) d.collapsed.push(g.depth + ':' + g.start); });
        }
        return self;
      },
      expandGroups: () => {
        for (const [axis, a, b] of [['row', r1, r2], ['col', c1, c2]]) {
          const ctl = groupsData(sid, axis).control === 'BEFORE' ? (g) => g.start - 1 : (g) => g.end + 1;
          const hit = groupsOf(groupsData(sid, axis)).filter((g) => g.collapsed && (!(g.end < a || g.start > b) || (ctl(g) >= a && ctl(g) <= b)));
          if (hit.length) writeGroups(sid, axis, 'expandGroups', (d) => { const ids = new Set(hit.map((g) => g.depth + ':' + g.start)); d.collapsed = d.collapsed.filter((x) => !ids.has(x)); });
        }
        return self;
      },
      addDeveloperMetadata: (key, value, visibility) => { addMeta(sid, metaLocOfRange(sid, { r1, c1, r2, c2 }), key, value, visibility); return self; },
      getDeveloperMetadata: () => { let loc; try { loc = metaLocOfRange(sid, { r1, c1, r2, c2 }); } catch { return []; } return MetaFinder({ sid, loc }).find(); },
      createDeveloperMetadataFinder: () => { let loc; try { loc = metaLocOfRange(sid, { r1, c1, r2, c2 }); } catch { loc = { type: 'NONE', start: -1, end: -1 }; } return MetaFinder({ sid, loc }); },
      deleteCells: (dim) => { shiftCells(String(dim) === 'COLUMNS' ? 'left' : 'up'); },
      /* --- merges --- */
      merge: () => { mutate('merge', () => { const s = sh(); s.merges = s.merges.filter((m) => !overlaps(m, r1, c1, r2, c2)); if (nr > 1 || nc > 1) s.merges.push({ r1, c1, r2, c2 }); }); return self; },
      mergeAcross: () => { mutate('mergeAcross', () => { const s = sh(); s.merges = s.merges.filter((m) => !overlaps(m, r1, c1, r2, c2)); if (nc > 1) for (let r = r1; r <= r2; r++) s.merges.push({ r1: r, c1, r2: r, c2 }); }); return self; },
      mergeVertically: () => { mutate('mergeVertically', () => { const s = sh(); s.merges = s.merges.filter((m) => !overlaps(m, r1, c1, r2, c2)); if (nr > 1) for (let c = c1; c <= c2; c++) s.merges.push({ r1, c1: c, r2, c2: c }); }); return self; },
      breakApart: () => { mutate('breakApart', () => { const s = sh(); for (const m of s.merges) if (overlaps(m, r1, c1, r2, c2) && !(m.r1 >= r1 && m.r2 <= r2 && m.c1 >= c1 && m.c2 <= c2)) throw new Error('You must select all cells in a merged range to merge or unmerge them.'); s.merges = s.merges.filter((m) => !overlaps(m, r1, c1, r2, c2)); }); return self; },
      isPartOfMerge: () => sh().merges.some((m) => overlaps(m, r1, c1, r2, c2)),
      getMergedRanges: () => sh().merges.filter((m) => overlaps(m, r1, c1, r2, c2)).map((m) => Range(sid, m.r1, m.c1, m.r2, m.c2)),
      /* --- checkboxes --- */
      insertCheckboxes: (checked, unchecked) => {
        mutate('insertCheckboxes', () => {
          const s = sh(); removeValidations(s, r1, c1, r2, c2);
          const rule = { range: { r1, c1, r2, c2 }, kind: 'checkbox', reject: true };
          if (checked !== undefined) { rule.criteria = 'CHECKBOX'; rule.args = [checked, unchecked]; rule.checked = checked; rule.unchecked = unchecked; }
          s.validations.push(rule);
          const off = unchecked !== undefined ? unchecked : (checked !== undefined ? '' : false);
          const line = traceOp('insertCheckboxes', sid, r1, c1, r2, c2);
          each((r, c) => { if (s.getRaw(r, c) === '' && off !== '') writeValue(s, r, c, off, line); });
        });
        return self;
      },
      removeCheckboxes: () => { mutate('removeCheckboxes', () => { const s = sh(); s.validations = s.validations.filter((v) => !(v.kind === 'checkbox' && overlaps(v.range, r1, c1, r2, c2))); }); return self; },
      check: () => { setChecked(true); return self; },
      uncheck: () => { setChecked(false); return self; },
      isChecked: () => {
        flush(); let any = null;
        for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
          const v = validationAt(sh(), r, c); if (!v || v.kind !== 'checkbox') return null;
          const val = eng().getValue(sid, r, c); const on = v.checked !== undefined ? String(val) === String(v.checked) : val === true;
          if (any === null) any = on; else if (any !== on) return null;
        }
        return any;
      },
      /* --- validation --- */
      getDataValidation: () => validationFromRule(validationAt(sh(), r1, c1)),
      getDataValidations: () => grid((r, c) => validationFromRule(validationAt(sh(), r, c))),
      setDataValidation: (rule) => { mutate('setDataValidation', () => { const s = sh(); removeValidations(s, r1, c1, r2, c2); if (rule) { const v = rule._rule || (rule.build ? rule.build()._rule : null); if (v) s.validations.push({ ...v, range: { r1, c1, r2, c2 } }); } }); return self; },
      setDataValidations: (rules) => { dims(rules, 'setDataValidations'); mutate('setDataValidations', () => { const s = sh(); removeValidations(s, r1, c1, r2, c2); for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) { const v = rules[r][c] && rules[r][c]._rule; if (v) s.validations.push({ ...v, range: { r1: r1 + r, c1: c1 + c, r2: r1 + r, c2: c1 + c } }); } }); return self; },
      /* --- data tools --- */
      sort: (spec) => { sortRange(sid, r1, c1, r2, c2, spec); return self; },
      randomize: () => { flush(); mutate('randomize', () => { const s = sh(); const rows = []; for (let r = r1; r <= r2; r++) { const row = []; for (let c = c1; c <= c2; c++) row.push(s.getCellObj(r, c)); rows.push(row); } for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]]; } placeRows(s, rows, r1, c1); }); return self; },
      trimWhitespace: () => { flush(); writeAll('trimWhitespace', (s, r, c, line) => { const raw = s.getRaw(r, c); if (typeof raw === 'string' && raw[0] !== '=') { const t = raw.replace(/[ \t\u00a0]+/g, ' ').trim(); if (t !== raw) writeRaw(s, r, c, t, line); } }); return self; },
      removeDuplicates: (cols) => {
        flush();
        const keyCols = (cols && cols.length ? cols.map((x) => (typeof x === 'number' ? x - 1 : x.getColumn() - 1)) : null);
        mutate('removeDuplicates', () => {
          const s = sh(); const seen = new Set(); const keep = [];
          for (let r = r1; r <= r2; r++) {
            const key = JSON.stringify((keyCols || Array.from({ length: nc }, (_, i) => c1 + i)).map((c) => { const v = eng().getValue(sid, r, c); return v == null ? '' : isError(v) ? v.type : typeof v === 'string' ? v.toLowerCase() : v; }));
            if (seen.has(key)) continue; seen.add(key);
            const row = []; for (let c = c1; c <= c2; c++) row.push(s.getCellObj(r, c)); keep.push(row);
          }
          while (keep.length < nr) keep.push(new Array(nc).fill(null));
          placeRows(s, keep, r1, c1);
        });
        return self;
      },
      splitTextToColumns: (delim) => {
        flush();
        const d = delim == null ? null : String(delim);
        const re = d == null || d === 'AUTODETECT' ? /[,;\t]|\s{2,}/ : d === 'COMMA' ? ',' : d === 'SEMICOLON' ? ';' : d === 'PERIOD' ? '.' : d === 'SPACE' ? ' ' : d;
        mutate('splitTextToColumns', () => {
          const s = sh(); const line = traceOp('splitTextToColumns', sid, r1, c1, r2, c2);
          for (let r = r1; r <= r2; r++) { const raw = String(s.getRaw(r, c1) ?? ''); if (raw === '' || raw[0] === '=') continue; const parts = raw.split(re); parts.forEach((p, i) => writeRaw(s, r, c1 + i, p, line)); }
        });
        return self;
      },
      autoFill: (dest, series) => { autoFill(sid, r1, c1, r2, c2, dest._bounds(), String(series || 'DEFAULT_SERIES')); },
      autoFillToNeighbor: (series) => {
        flush(); const s = sh(); let end = r2;
        const nb = c1 > 0 && !isBlankCell(sid, r2 + 1, c1 - 1) ? c1 - 1 : (!isBlankCell(sid, r2 + 1, c2 + 1) ? c2 + 1 : -1);
        if (nb < 0) return;
        while (end + 1 < s.rows && !isBlankCell(sid, end + 1, nb)) end++;
        autoFill(sid, r1, c1, r2, c2, { sid, r1, c1, r2: end, c2 }, String(series || 'DEFAULT_SERIES'));
      },
      createFilter: () => { mutate('createFilter', () => { const s = sh(); if (s.filter) throw new Error('You can\'t create a filter in a sheet that already has a filter.'); s.filter = { range: { r1, c1, r2, c2 }, cols: {} }; }); return Filter(sid); },
      getFilter: () => { const f = sh().filter; return f && overlaps(f.range, r1, c1, r2, c2) ? Filter(sid) : null; },
      createTextFinder: (text) => TextFinder(String(text), [{ sid, r1, c1, r2, c2 }]),
      protect: () => { let p; mutate('protect', () => { const s = sh(); p = { r1, c1, r2, c2, reason: '' }; s.protectedRanges.push(p); }); return Protection(sid, p, 'RANGE'); },
      canEdit: () => { if (host.canEdit && !host.canEdit()) return false; const s = sh(); return !(s.protectedRanges || []).some((p) => overlaps(p, r1, c1, r2, c2)); },
      /* --- rich text & styles --- */
      // The range as a Charts DataTable: a column is NUMBER or DATE when every
      // filled cell in it is, otherwise STRING.
      getDataTable: (firstRowIsHeader = false) => {
        const vals = self.getValues(); const C = services.globals.Charts; const b = C.newDataTable();
        const head = firstRowIsHeader ? vals[0] || [] : null, body = firstRowIsHeader ? vals.slice(1) : vals;
        const types = [];
        for (let c = 0; c < nc; c++) {
          const col = body.map((row) => row[c]).filter((v) => v !== '' && v != null);
          const t = col.length && col.every((v) => typeof v === 'number') ? 'NUMBER' : col.length && col.every((v) => v instanceof Date) ? 'DATE' : 'STRING';
          types.push(t); b.addColumn(C.ColumnType[t], head ? String(head[c] ?? '') : '');
        }
        for (const row of body) b.addRow(row.map((v, c) => (v === '' || v == null ? null : types[c] === 'STRING' ? String(v) : v)));
        return b.build();
      },
      getRichTextValue: () => { flush(); return richText(eng().getDisplay(sid, r1, c1), styleAt(r1, c1), linkAt(r1, c1)); },
      getRichTextValues: () => grid((r, c) => richText(eng().getDisplay(sid, r, c), styleAt(r, c), linkAt(r, c))),
      getTextStyle: () => textStyleOf(styleAt(r1, c1)), getTextStyles: () => grid((r, c) => textStyleOf(styleAt(r, c))),
      getTextRotation: () => { const d = styleAt(r1, c1).rot || 0; return complete({ getDegrees: () => d, isVertical: () => !!styleAt(r1, c1).vt }, 'TextRotation'); },
      getTextRotations: () => grid((r, c) => { const d = styleAt(r, c).rot || 0; return complete({ getDegrees: () => d, isVertical: () => !!styleAt(r, c).vt }, 'TextRotation'); }),
      getWrapStrategy: () => wsOut(styleAt(r1, c1)), getWrapStrategies: () => grid((r, c) => wsOut(styleAt(r, c))),
      getWrap: () => wsOut(styleAt(r1, c1)) === WS.WRAP, getWraps: () => grid((r, c) => wsOut(styleAt(r, c)) === WS.WRAP),
      getBackgroundObject: () => colorOf(styleAt(r1, c1).bg, '#ffffff'),
      getBackgroundObjects: () => grid((r, c) => colorOf(styleAt(r, c).bg, '#ffffff')),
      getFontColorObject: () => colorOf(styleAt(r1, c1).fg || styleAt(r1, c1).fc, '#000000'),
      getFontColorObjects: () => grid((r, c) => colorOf(styleAt(r, c).fg || styleAt(r, c).fc, '#000000')),
      activate: () => { host.select && host.select({ sid, r1, c1, r2, c2 }); return self; },
      activateAsCurrentCell: () => { host.select && host.select({ sid, r1, c1, r2, c2, current: true }); return self; },
      _bounds: () => ({ sid, r1, c1, r2, c2, nr, nc }),
    };
    // Theme colours read back as the colour they show now, like Sheets.
    pair('getBackground', 'getBackgrounds', (r, c) => normColor(resolveColor(WB(), styleAt(r, c).bg)) || '#ffffff');
    pair('getFontColor', 'getFontColors', (r, c) => normColor(resolveColor(WB(), styleAt(r, c).fg || styleAt(r, c).fc)) || '#000000');
    pair('getFontFamily', 'getFontFamilies', (r, c) => styleAt(r, c).ff || 'Arial');
    pair('getFontSize', 'getFontSizes', (r, c) => styleAt(r, c).fs || 10);
    pair('getFontWeight', 'getFontWeights', (r, c) => (styleAt(r, c).b ? 'bold' : 'normal'));
    pair('getFontStyle', 'getFontStyles', (r, c) => (styleAt(r, c).i ? 'italic' : 'normal'));
    pair('getFontLine', 'getFontLines', (r, c) => lineOut(styleAt(r, c)));
    pair('getHorizontalAlignment', 'getHorizontalAlignments', (r, c) => haOut(styleAt(r, c).ha));
    pair('getVerticalAlignment', 'getVerticalAlignments', (r, c) => vaOut(styleAt(r, c).va));
    pair('getTextDirection', 'getTextDirections', (r, c) => { const d = styleAt(r, c).dir; return d ? SS_ENUMS.TextDirection[d] || d : null; });
    void bandOf;

    function setChecked(on) {
      mutate(on ? 'check' : 'uncheck', () => {
        const s = sh(); const line = traceOp(on ? 'check' : 'uncheck', sid, r1, c1, r2, c2);
        each((r, c) => { const v = validationAt(s, r, c); if (!v || v.kind !== 'checkbox') return; writeValue(s, r, c, v.checked !== undefined ? (on ? v.checked : v.unchecked) : on, line); });
      });
    }
    return complete(self, 'Range');
  }

  /* ---------- helpers that need Range ---------- */
  function overlaps(m, r1, c1, r2, c2) { return !(m.r2 < r1 || m.r1 > r2 || m.c2 < c1 || m.c1 > c2); }
  function validationAt(s, r, c) { for (let i = (s.validations || []).length - 1; i >= 0; i--) { const v = s.validations[i]; const g = v.range; if (g && r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2) return v; } return null; }
  function removeValidations(s, r1, c1, r2, c2) {
    const out = [];
    for (const v of s.validations || []) {
      const g = v.range;
      if (!g || !overlaps(g, r1, c1, r2, c2)) { out.push(v); continue; }
      // keep the parts of the rule outside the cleared block
      const pieces = [];
      if (g.r1 < r1) pieces.push({ r1: g.r1, c1: g.c1, r2: r1 - 1, c2: g.c2 });
      if (g.r2 > r2) pieces.push({ r1: r2 + 1, c1: g.c1, r2: g.r2, c2: g.c2 });
      const top = Math.max(g.r1, r1), bot = Math.min(g.r2, r2);
      if (g.c1 < c1) pieces.push({ r1: top, c1: g.c1, r2: bot, c2: c1 - 1 });
      if (g.c2 > c2) pieces.push({ r1: top, c1: c2 + 1, r2: bot, c2: g.c2 });
      for (const p of pieces) out.push({ ...v, range: p });
    }
    s.validations = out;
  }
  function sheetIdArg(x) { if (x && x.getSheetId) return x._sid(); const s = WB().sheets.find((sh) => gridId(sh.id) === x || sh.id === x); if (!s) throw new Error('Sheet not found'); return s.id; }
  function shiftFormula(f, dr, dc) { return (dr || dc) && f[0] === '=' ? r1c1ToA1(a1ToR1C1(f, 0, 0), dr, dc) : f; }
  function placeRows(s, rows, r1, c1) {
    const line = callerLine();
    for (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) {
      const o = rows[i][j]; const r = r1 + i, c = c1 + j;
      s.setCellObj(r, c, o ? { ...o } : null);
      writeRaw(s, r, c, o && o.raw != null ? o.raw : '', line);
    }
  }
  function copyBlock(ssid, r1, c1, r2, c2, dsid, dr1, dc1, dr2, dc2, mode, transposed = false) {
    flush();
    mutate('copyTo', () => {
      const s = sheetOf(ssid), t = sheetOf(dsid); if (!t) throw new Error('Sheet not found');
      if (mode !== 'format' && mode !== 'cf' && mode !== 'validation') checkProtected(t, dr1, dc1, dr2, dc2);
      const line = traceOp('copyTo', dsid, dr1, dc1, dr2, dc2);
      const h = r2 - r1 + 1, w = c2 - c1 + 1;
      const src = []; for (let r = 0; r < h; r++) { const row = []; for (let c = 0; c < w; c++) row.push({ obj: s.getCellObj(r1 + r, c1 + c), val: eng().getValue(ssid, r1 + r, c1 + c) }); src.push(row); }
      for (let r = dr1; r <= dr2; r++) for (let c = dc1; c <= dc2; c++) {
        let i = r - dr1, j = c - dc1; if (transposed) [i, j] = [j, i];
        const cell = src[((i % h) + h) % h][((j % w) + w) % w]; const o = cell.obj;
        const di = transposed ? c - dc1 : r - dr1, dj = transposed ? r - dr1 : c - dc1;
        if (mode === 'all' || mode === 'contents' || mode === 'noborders') {
          let raw = o && o.raw != null ? o.raw : '';
          if (typeof raw === 'string' && raw[0] === '=') raw = r1c1ToA1(a1ToR1C1(raw, r1 + (transposed ? dj : di) % h, c1 + (transposed ? di : dj) % w), r, c);
          writeRaw(t, r, c, raw, line);
        } else if (mode === 'values') {
          const v = cell.val; writeRaw(t, r, c, v == null ? '' : isError(v) ? v.type : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : v.__array ? String(v.data[0][0] ?? '') : String(v), line);
        }
        if (mode === 'all' || mode === 'format' || mode === 'noborders') {
          const st = o && o.st ? { ...o.st } : null; if (st && mode === 'noborders') delete st.bd;
          const cur = t.getCellObj(r, c) || {}; const next = { ...cur }; if (st) next.st = st; else delete next.st; if (o && o.nf) next.nf = o.nf; else delete next.nf;
          t.setCellObj(r, c, Object.keys(next).length ? next : null);
        }
      }
    });
  }
  function sortRange(sid, r1, c1, r2, c2, spec) {
    flush();
    const specs = (Array.isArray(spec) ? spec : [spec]).map((x) => (typeof x === 'number' ? { column: x, ascending: true } : { column: x.column, ascending: x.ascending !== false }));
    for (const s of specs) if (s.column < c1 + 1 || s.column > c2 + 1) throw new Error('The coordinates or dimensions of the range are invalid.');
    mutate('sort', () => {
      const sh = sheetOf(sid); checkProtected(sh, r1, c1, r2, c2); traceOp('sort', sid, r1, c1, r2, c2);
      const rows = [];
      for (let r = r1; r <= r2; r++) { const objs = []; for (let c = c1; c <= c2; c++) objs.push(sh.getCellObj(r, c)); rows.push({ objs, keys: specs.map((s) => eng().getValue(sid, r, s.column - 1)) }); }
      const rank = (v) => (v == null || v === '' ? 4 : typeof v === 'number' ? 0 : typeof v === 'boolean' ? 2 : isError(v) ? 3 : 1);
      rows.sort((a, b) => {
        for (let k = 0; k < specs.length; k++) {
          const x = a.keys[k], y = b.keys[k]; const rx = rank(x), ry = rank(y);
          if (rx === 4 || ry === 4) { if (rx !== ry) return rx === 4 ? 1 : -1; continue; }   // blanks last, both directions
          let cmp = rx !== ry ? rx - ry : rx === 0 ? x - y : rx === 1 ? String(x).localeCompare(String(y), undefined, { sensitivity: 'base' }) : rx === 2 ? (x === y ? 0 : x ? 1 : -1) : 0;
          if (!specs[k].ascending) cmp = -cmp;
          if (cmp) return cmp;
        }
        return 0;
      });
      placeRows(sh, rows.map((x) => x.objs), r1, c1);
    });
  }
  function autoFill(sid, r1, c1, r2, c2, dest, series) {
    flush();
    mutate('autoFill', () => {
      const s = sheetOf(sid); const line = traceOp('autoFill', sid, dest.r1, dest.c1, dest.r2, dest.c2);
      const vertical = dest.c1 === c1 && dest.c2 === c2;
      const n = vertical ? r2 - r1 + 1 : c2 - c1 + 1;
      const lanes = vertical ? c2 - c1 + 1 : r2 - r1 + 1;
      for (let lane = 0; lane < lanes; lane++) {
        const src = []; for (let k = 0; k < n; k++) { const r = vertical ? r1 + k : r1 + lane, c = vertical ? c1 + lane : c1 + k; src.push({ raw: s.getRaw(r, c), v: eng().getValue(sid, r, c), r, c }); }
        const nums = src.every((x) => typeof x.v === 'number' && !(typeof x.raw === 'string' && x.raw[0] === '='));
        const step = nums && n > 1 && series !== 'ALTERNATE_SERIES' ? (src[n - 1].v - src[0].v) / (n - 1) : nums && n === 1 && series !== 'ALTERNATE_SERIES' ? 0 : null;
        const total = vertical ? dest.r2 - dest.r1 + 1 : dest.c2 - dest.c1 + 1;
        for (let k = 0; k < total; k++) {
          const r = vertical ? dest.r1 + k : dest.r1 + lane, c = vertical ? dest.c1 + lane : dest.c1 + k;
          if (r >= r1 && r <= r2 && c >= c1 && c <= c2) continue;
          const offset = vertical ? r - r1 : c - c1;
          let raw;
          if (step != null) raw = String(+(src[0].v + step * offset).toFixed(10));
          else { const from = src[((offset % n) + n) % n]; raw = from.raw; if (typeof raw === 'string' && raw[0] === '=') raw = r1c1ToA1(a1ToR1C1(raw, from.r, from.c), r, c); }
          writeRaw(s, r, c, raw, line);
        }
      }
    });
  }

  /* ============================================================
     RangeList, Filter, TextFinder, Protection, NamedRange
     ==========================================================*/
  function RangeList(ranges) {
    const fan = (name) => (...a) => { for (const r of ranges) r[name](...a); return self; };
    const self = { getRanges: () => ranges.slice(), activate: () => { if (ranges[0]) ranges[0].activate(); return self; } };
    for (const name of Object.keys(API_INDEX['RangeList@spreadsheet'] || {})) if (!self[name]) self[name] = fan(name);
    return self;
  }
  function Filter(sid) {
    const f = () => { const s = sheetOf(sid); if (!s.filter) throw new Error('The filter has been removed.'); return s.filter; };
    const self = complete({
      getRange: () => { const g = f().range; return Range(sid, g.r1, g.c1, g.r2, g.c2); },
      remove: () => { mutate('Filter.remove', () => { sheetOf(sid).filter = null; }); },
      getColumnFilterCriteria: (col) => { const c = f().cols && f().cols[col - 1]; return c ? filterCriteria(c) : null; },
      setColumnFilterCriteria: (col, criteria) => { mutate('setColumnFilterCriteria', () => { const fl = f(); fl.cols = { ...(fl.cols || {}) }; if (criteria) fl.cols[col - 1] = criteria._spec ? criteria._spec() : criteria; else delete fl.cols[col - 1]; }); return self; },
      removeColumnFilterCriteria: (col) => self.setColumnFilterCriteria(col, null),
      sort: (col, asc) => { const g = f().range; sortRange(sid, g.r1 + 1, g.c1, g.r2, g.c2, { column: col, ascending: asc }); return self; },
    }, 'Filter');
    return self;
  }
  function filterCriteria(spec) {
    const s = { ...spec };
    return complete({
      getHiddenValues: () => (s.hidden || []).slice(), getVisibleValues: () => (s.visible || []).slice(),
      getCriteriaType: () => critType(s), getCriteriaValues: () => (s.args || []).slice(),
      getVisibleBackgroundColor: () => (s.visibleBg ? rgbColor(s.visibleBg) : null), getVisibleForegroundColor: () => (s.visibleFg ? rgbColor(s.visibleFg) : null),
      copy: () => filterCriteriaBuilder(s), _spec: () => ({ ...s }),
    }, 'FilterCriteria');
  }
  function filterCriteriaBuilder(init = {}) {
    const s = { ...init };
    const crit = (name, args) => { s.criteria = name; s.args = args; return b; };
    const b = complete({
      setHiddenValues: (v) => { s.hidden = v.map(String); return b; }, setVisibleValues: (v) => { s.visible = v.map(String); return b; },
      whenCellEmpty: () => crit('CELL_EMPTY', []), whenCellNotEmpty: () => crit('CELL_NOT_EMPTY', []),
      whenNumberGreaterThan: (n) => crit('NUMBER_GREATER_THAN', [n]), whenNumberGreaterThanOrEqualTo: (n) => crit('NUMBER_GREATER_THAN_OR_EQUAL_TO', [n]),
      whenNumberLessThan: (n) => crit('NUMBER_LESS_THAN', [n]), whenNumberLessThanOrEqualTo: (n) => crit('NUMBER_LESS_THAN_OR_EQUAL_TO', [n]),
      whenNumberEqualTo: (n) => crit('NUMBER_EQUAL_TO', [n]), whenNumberNotEqualTo: (n) => crit('NUMBER_NOT_EQUAL_TO', [n]),
      whenNumberBetween: (a, c) => crit('NUMBER_BETWEEN', [a, c]), whenNumberNotBetween: (a, c) => crit('NUMBER_NOT_BETWEEN', [a, c]),
      whenTextContains: (t) => crit('TEXT_CONTAINS', [t]), whenTextDoesNotContain: (t) => crit('TEXT_DOES_NOT_CONTAIN', [t]),
      whenTextStartsWith: (t) => crit('TEXT_STARTS_WITH', [t]), whenTextEndsWith: (t) => crit('TEXT_ENDS_WITH', [t]),
      whenTextEqualTo: (t) => crit('TEXT_EQUAL_TO', [t]), whenTextNotEqualTo: (t) => crit('TEXT_NOT_EQUAL_TO', [t]),
      whenFormulaSatisfied: (f) => crit('CUSTOM_FORMULA', [f]),
      whenNumberEqualToAny: (ns) => crit('NUMBER_EQ_ANY', ns.map(Number)), whenNumberNotEqualToAny: (ns) => crit('NUMBER_NOT_EQ_ANY', ns.map(Number)),
      whenTextEqualToAny: (ts) => crit('TEXT_EQ_ANY', ts.map(String)), whenTextNotEqualToAny: (ts) => crit('TEXT_NOT_EQ_ANY', ts.map(String)),
      whenDateBefore: (d) => crit('DATE_BEFORE', [dateArg(d)]), whenDateAfter: (d) => crit('DATE_AFTER', [dateArg(d)]),
      whenDateEqualTo: (d) => crit('DATE_EQUAL_TO', [dateArg(d)]), whenDateNotEqualTo: (d) => crit('DATE_NOT_EQUAL_TO', [dateArg(d)]),
      whenDateEqualToAny: (ds) => crit('DATE_EQ_ANY', ds.map(dateArg)), whenDateNotEqualToAny: (ds) => crit('DATE_NOT_EQ_ANY', ds.map(dateArg)),
      setVisibleBackgroundColor: (c) => { s.visibleBg = c ? normColor(c.asRgbColor ? c.asRgbColor().asHexString() : c) : undefined; return b; },
      setVisibleForegroundColor: (c) => { s.visibleFg = c ? normColor(c.asRgbColor ? c.asRgbColor().asHexString() : c) : undefined; return b; },
      getVisibleBackgroundColor: () => (s.visibleBg ? rgbColor(s.visibleBg) : null), getVisibleForegroundColor: () => (s.visibleFg ? rgbColor(s.visibleFg) : null),
      withCriteria: (c, args) => crit(String(c), args),
      getHiddenValues: () => (s.hidden || []).slice(), getVisibleValues: () => (s.visible || []).slice(),
      getCriteriaType: () => critType(s), getCriteriaValues: () => (s.args || []).slice(),
      copy: () => filterCriteriaBuilder(s), build: () => filterCriteria(s),
    }, 'FilterCriteriaBuilder');
    return b;
  }
  function TextFinder(text, scopes) {
    const opt = { matchCase: false, entire: false, regex: false, formula: false, from: null };
    let hits = null, idx = -1;
    const test = () => {
      const body = opt.regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(opt.entire ? '^(?:' + body + ')$' : body, opt.matchCase ? 'g' : 'gi');
    };
    const scan = () => {
      if (hits) return hits;
      flush(); hits = []; const rx = test();
      for (const sc of scopes) {
        const s = sheetOf(sc.sid);
        const r2 = sc.r2 == null ? s.rows - 1 : sc.r2, c2 = sc.c2 == null ? s.cols - 1 : sc.c2;
        for (let r = sc.r1; r <= r2; r++) for (let c = sc.c1; c <= c2; c++) {
          const raw = s.getRaw(r, c);
          const hay = opt.formula && typeof raw === 'string' && raw[0] === '=' ? raw : eng().getDisplay(sc.sid, r, c);
          if (hay === '' || hay == null) continue;
          rx.lastIndex = 0;
          if (rx.test(String(hay))) hits.push({ sid: sc.sid, r, c });
        }
      }
      if (opt.from) { const k = hits.findIndex((h) => h.sid === opt.from.sid && h.r === opt.from.r && h.c === opt.from.c); idx = k; }
      return hits;
    };
    const opts = (k) => (v) => { opt[k] = v !== false; hits = null; idx = -1; return self; };
    const at = (h) => (h ? Range(h.sid, h.r, h.c, h.r, h.c) : null);
    const self = complete({
      matchCase: opts('matchCase'), matchEntireCell: opts('entire'), useRegularExpression: opts('regex'), matchFormulaText: opts('formula'),
      ignoreDiacritics: () => self,
      startFrom: (range) => { const b = range._bounds(); opt.from = { sid: b.sid, r: b.r1, c: b.c1 }; hits = null; idx = -1; return self; },
      findAll: () => scan().map(at),
      findNext: () => { const h = scan(); if (!h.length || idx >= h.length - 1) { idx = h.length; return null; } idx++; return at(h[idx]); },
      findPrevious: () => { const h = scan(); if (!h.length || idx <= 0) { idx = -1; return null; } idx--; return at(h[idx]); },
      getCurrentMatch: () => (hits && idx >= 0 && idx < hits.length ? at(hits[idx]) : null),
      replaceAllWith: (repl) => {
        const h = scan(); let n = 0;
        mutate('replaceAllWith', () => {
          const line = callerLine();
          for (const x of h) {
            const s = sheetOf(x.sid); const raw = String(s.getRaw(x.r, x.c) ?? '');
            if (!opt.formula && raw[0] === '=') continue;
            checkProtected(s, x.r, x.c, x.r, x.c);
            const next = opt.entire ? String(repl) : raw.replace(test(), String(repl));
            if (next !== raw) { writeRaw(s, x.r, x.c, next, line); n++; }
          }
        });
        hits = null; return n;
      },
      replaceWith: (repl) => {
        if (!hits || idx < 0 || idx >= hits.length) return 0;
        const x = hits[idx]; const s = sheetOf(x.sid); const raw = String(s.getRaw(x.r, x.c) ?? '');
        const next = opt.entire ? String(repl) : raw.replace(test(), String(repl));
        mutate('replaceWith', () => { checkProtected(s, x.r, x.c, x.r, x.c); writeRaw(s, x.r, x.c, next, callerLine()); });
        return next !== raw ? 1 : 0;
      },
    }, 'TextFinder');
    return self;
  }
  function Protection(sid, rec, type) {
    const self = complete({
      getProtectionType: () => SS_ENUMS.ProtectionType[type],
      getRange: () => (type === 'SHEET' ? Sheet(sid).getRange(1, 1, sheetOf(sid).rows, sheetOf(sid).cols) : Range(sid, rec.r1, rec.c1, rec.r2, rec.c2)),
      getRangeName: () => rec.name || null, setRangeName: (n) => { rec.name = n; return self; },
      getDescription: () => rec.reason || '', setDescription: (d) => { mutate('Protection.setDescription', () => { rec.reason = String(d); }); return self; },
      isWarningOnly: () => !!rec.warningOnly, setWarningOnly: (w) => { rec.warningOnly = !!w; return self; },
      canEdit: () => !!(host.isOwner && host.isOwner()),
      canDomainEdit: () => false, setDomainEdit: () => self,
      getEditors: () => [], addEditor: () => self, addEditors: () => self, removeEditor: () => self, removeEditors: () => self,
      getUnprotectedRanges: () => (rec.unprotected || []).map((g) => Range(sid, g.r1, g.c1, g.r2, g.c2)),
      setUnprotectedRanges: (rs) => { rec.unprotected = rs.map((r) => { const b = r._bounds(); return { r1: b.r1, c1: b.c1, r2: b.r2, c2: b.c2 }; }); return self; },
      remove: () => { mutate('Protection.remove', () => { const s = sheetOf(sid); s.protectedRanges = s.protectedRanges.filter((p) => p !== rec); }); },
      setRange: (rng) => { const b = rng._bounds(); mutate('Protection.setRange', () => { Object.assign(rec, { r1: b.r1, c1: b.c1, r2: b.r2, c2: b.c2 }); }); return self; },
      setNamedRange: (nr) => self.setRange(nr.getRange()),
      getTargetAudiences: () => [], addTargetAudience: () => self, removeTargetAudience: () => self,
    }, 'Protection');
    return self;
  }
  function NamedRange(name) {
    const spec = () => { const s = WB().getNamedRange(name); if (!s) throw new Error('Named range not found: ' + name); return s; };
    const self = complete({
      getName: () => name,
      getRange: () => { const s = spec(); return Range(s.sid, s.r1, s.c1, s.r2, s.c2); },
      remove: () => { mutate('NamedRange.remove', () => WB().removeNamedRange(name)); },
      setName: (n) => { mutate('NamedRange.setName', () => { const s = spec(); WB().removeNamedRange(name); WB().addNamedRange(n, s); name = n; }); return self; },
      setRange: (rng) => { const b = rng._bounds(); mutate('NamedRange.setRange', () => WB().addNamedRange(name, { sid: b.sid, r1: b.r1, c1: b.c1, r2: b.r2, c2: b.c2 })); return self; },
    }, 'NamedRange');
    return self;
  }
  // A date argument is a Date or a RelativeDate; rules keep a serial or the
  // RelativeDate's name (re-read daily by the renderer).
  const dateArg = (d) => (d instanceof Date || Object.prototype.toString.call(d) === '[object Date]' ? Math.floor(dateToSerialTz(d)) : String(d));
  const dateToSerialTz = (d) => { const { raw } = fromScriptValue(d, tz()); return Number(raw); };
  const INTERP = (t) => String(t || 'MIN').toLowerCase();
  function gradientCondition(r) {
    const pt = (k) => ({ color: r[k], type: r[k + 'Type'] || (k === 'lo' ? 'MIN' : k === 'hi' ? 'MAX' : 'PERCENT'), value: r[k + 'Value'] ?? '' });
    const mk = (k) => { const p = pt(k); return { c: () => (p.color ? rgbColor(p.color) : null), t: () => (p.color ? SS_ENUMS.InterpolationType[p.type] || null : null), v: () => (p.color ? String(p.value) : '') }; };
    const lo = mk('lo'), mid = mk('mid'), hi = mk('hi');
    return complete({
      getMinColorObject: lo.c, getMinType: lo.t, getMinValue: lo.v,
      getMidColorObject: mid.c, getMidType: mid.t, getMidValue: mid.v,
      getMaxColorObject: hi.c, getMaxType: hi.t, getMaxValue: hi.v,
    }, 'GradientCondition');
  }
  function cfRule(rule) {
    const r = rule;
    const style = r.style || {};
    const cond = r.cond ? complete({
      getCriteriaType: () => SS_ENUMS.BooleanCriteria[CF_BACK[r.cond.op]] || null,
      getCriteriaValues: () => [r.cond.v1, r.cond.v2].filter((x) => x !== undefined).map((x) => (typeof x === 'string' && SS_ENUMS.RelativeDate[x] ? SS_ENUMS.RelativeDate[x] : x)),
      getBackgroundObject: () => (style.bg ? rgbColor(style.bg) : null), getFontColorObject: () => (style.fg ? rgbColor(style.fg) : null),
      getBold: () => (style.bold == null ? null : !!style.bold), getItalic: () => (style.italic == null ? null : !!style.italic),
      getUnderline: () => (style.underline == null ? null : !!style.underline), getStrikethrough: () => (style.strike == null ? null : !!style.strike),
    }, 'BooleanCondition') : null;
    return complete({
      getRanges: () => [Range(r._sid, r.range.r1, r.range.c1, r.range.r2, r.range.c2)],
      getBooleanCondition: () => cond, getGradientCondition: () => (r.type === 'scale' ? gradientCondition(r) : null),
      copy: () => cfBuilder(r), _rule: () => r,
    }, 'ConditionalFormatRule');
  }
  function cfBuilder(init) {
    const r = init ? JSON.parse(JSON.stringify({ range: init.range, type: init.type, cond: init.cond || null, style: init.style || {}, lo: init.lo, mid: init.mid, hi: init.hi, loType: init.loType, midType: init.midType, hiType: init.hiType, loValue: init.loValue, midValue: init.midValue, hiValue: init.hiValue })) : { cond: null, style: {} };
    const sid0 = init ? init._sid : null;
    let ranges = init && init.range && sid0 ? [Range(sid0, init.range.r1, init.range.c1, init.range.r2, init.range.c2)] : [];
    const when = (op, v1, v2) => { r.type = undefined; r.cond = { op, v1, v2 }; return b; };
    const grad = (k, color, type, value) => { r.type = 'scale'; r.cond = null; r[k] = normColor(color && color.asHexString ? color.asHexString() : color); r[k + 'Type'] = String(type || (k === 'lo' ? 'MIN' : k === 'hi' ? 'MAX' : 'PERCENT')); if (value !== undefined) r[k + 'Value'] = String(value); return b; };
    const b = complete({
      setBackground: (c) => { r.style.bg = normColor(c) || undefined; return b; }, setBackgroundObject: (c) => { r.style.bg = c ? String(c.asHexString ? c.asHexString() : c) : undefined; return b; },
      setFontColor: (c) => { r.style.fg = normColor(c) || undefined; return b; }, setFontColorObject: (c) => { r.style.fg = c ? String(c.asHexString ? c.asHexString() : c) : undefined; return b; },
      setBold: (v) => { r.style.bold = v; return b; }, setItalic: (v) => { r.style.italic = v; return b; },
      setUnderline: (v) => { r.style.underline = v; return b; }, setStrikethrough: (v) => { r.style.strike = v; return b; },
      setRanges: (rs) => { ranges = rs.slice(); return b; }, getRanges: () => ranges.slice(),
      whenCellEmpty: () => when('empty'), whenCellNotEmpty: () => when('notEmpty'),
      whenNumberGreaterThan: (n) => when('gt', n), whenNumberGreaterThanOrEqualTo: (n) => when('gte', n),
      whenNumberLessThan: (n) => when('lt', n), whenNumberLessThanOrEqualTo: (n) => when('lte', n),
      whenNumberEqualTo: (n) => when('eq', n), whenNumberNotEqualTo: (n) => when('ne', n),
      whenNumberBetween: (a, c) => when('between', Math.min(a, c), Math.max(a, c)), whenNumberNotBetween: (a, c) => when('notBetween', Math.min(a, c), Math.max(a, c)),
      whenTextContains: (t) => when('contains', String(t)), whenTextDoesNotContain: (t) => when('notContains', String(t)),
      whenTextStartsWith: (t) => when('startsWith', String(t)), whenTextEndsWith: (t) => when('endsWith', String(t)), whenTextEqualTo: (t) => when('eq', String(t)),
      whenDateBefore: (d) => when('dateBefore', dateArg(d)), whenDateAfter: (d) => when('dateAfter', dateArg(d)), whenDateEqualTo: (d) => when('dateEq', dateArg(d)),
      whenFormulaSatisfied: (f) => { if (String(f)[0] !== '=') throw new Error('Invalid formula: a custom formula must start with ='); return when('formula', String(f)); },
      withCriteria: (c, args) => when(CF_OPS[String(c)] || String(c), args[0] && args[0].name ? String(args[0]) : args[0], args[1]),
      setGradientMinpoint: (c) => grad('lo', c, 'MIN'), setGradientMinpointObject: (c) => grad('lo', c, 'MIN'),
      setGradientMaxpoint: (c) => grad('hi', c, 'MAX'), setGradientMaxpointObject: (c) => grad('hi', c, 'MAX'),
      setGradientMinpointWithValue: (c, t, v) => grad('lo', c, t, v), setGradientMinpointObjectWithValue: (c, t, v) => grad('lo', c, t, v),
      setGradientMidpointWithValue: (c, t, v) => grad('mid', c, t, v), setGradientMidpointObjectWithValue: (c, t, v) => grad('mid', c, t, v),
      setGradientMaxpointWithValue: (c, t, v) => grad('hi', c, t, v), setGradientMaxpointObjectWithValue: (c, t, v) => grad('hi', c, t, v),
      getBooleanCondition: () => (r.cond ? cfRule({ ...r, _sid: sid0, range: r.range || { r1: 0, c1: 0, r2: 0, c2: 0 } }).getBooleanCondition() : null),
      getGradientCondition: () => (r.type === 'scale' ? gradientCondition(r) : null),
      copy: () => cfBuilder({ ...JSON.parse(JSON.stringify(r)), _sid: sid0 }),
      build: () => {
        if (!r.cond && r.type !== 'scale') throw new Error('A conditional format rule needs a condition or a gradient.');
        if (r.type === 'scale' && (!r.lo || !r.hi)) { r.lo = r.lo || '#ffffff'; r.hi = r.hi || '#57bb8a'; }
        const make = (bb) => { const base = { _sid: bb.sid, range: { r1: bb.r1, c1: bb.c1, r2: bb.r2, c2: bb.c2 } }; return r.type === 'scale' ? { ...base, type: 'scale', lo: r.lo, hi: r.hi, mid: r.mid, loType: r.loType, midType: r.midType, hiType: r.hiType, loValue: r.loValue, midValue: r.midValue, hiValue: r.hiValue } : { ...base, cond: { ...r.cond }, style: { ...r.style } }; };
        const rules = ranges.map((rg) => make(rg._bounds()));
        const out = cfRule(rules[0] || { _sid: sid0, range: { r1: 0, c1: 0, r2: 0, c2: 0 }, type: r.type, cond: r.cond, style: r.style, lo: r.lo, hi: r.hi });
        out._rules = rules;
        return out;
      },
    }, 'ConditionalFormatRuleBuilder');
    return b;
  }

  /* ============================================================
     Sheet
     ==========================================================*/
  function Sheet(sid) {
    const sh = () => { const s = sheetOf(sid); if (!s) throw new Error('Sheet not found'); return s; };
    const rng = (r1, c1, r2, c2) => Range(sid, r1, c1, r2, c2);
    // Writes AFTER a structural change start a new journal segment: a flat
    // transaction can't hold cell writes on both sides of a shift (see
    // applyInverse). Writes before it are fine - the journal records them in
    // pre-shift coordinates, which is what replaying the shift back expects.
    const struct = (what, fn) => { flush(); mutate(what, () => { traceOp(what, sid, 0, 0, 0, 0); fn(); }); if (rt) rt.splitSegment(R); R.structural = true; R.lastRow.delete(sid); };
    const rowArg = (n, name) => { if (typeof n !== 'number' || n < 1 || n !== Math.floor(n)) throw new Error('Those rows are out of bounds.'); return n; };
    const self = {
      toString: () => 'Sheet',
      _sid: () => sid,
      getName: () => sh().name, getSheetName: () => sh().name,
      getBandings: () => bandingsIn(sid, null),
      ...groupApi(sid, 'row'), ...groupApi(sid, 'col'),
      ...chartsApi(sid), ...imagesApi(sid),
      getPivotTables: () => pivotsOn(sid),
      ...slicersApi(sid),
      addDeveloperMetadata: (key, value, visibility) => { addMeta(sid, { type: 'SHEET' }, key, value, visibility); return self; },
      getDeveloperMetadata: () => MetaFinder({ sid, loc: null }).withLocationType('SHEET').find(),
      createDeveloperMetadataFinder: () => MetaFinder({ sid, sheetOnly: true }),
      setName: (n) => { const name = String(n).trim(); if (!name) throw new Error('Sheet name cannot be empty.'); if (WB().sheets.some((s) => s.id !== sid && s.name.toLowerCase() === name.toLowerCase())) throw new Error('A sheet with the name "' + name + '" already exists. Please enter another name.'); mutate('setName', () => WB().renameSheet(sid, name)); host.markStructure && host.markStructure(); return self; },
      getSheetId: () => gridId(sid), getIndex: () => WB().sheets.findIndex((s) => s.id === sid) + 1,
      getParent: () => Spreadsheet(),
      getType: () => SS_ENUMS.SheetType.GRID,
      getRange: (a, b, c, d) => {
        if (typeof a === 'string') {
          const p = parseA1(a);
          let s = sid; if (p.sheet) { const t = WB().sheets.find((x) => x.name.toLowerCase() === p.sheet.toLowerCase()); if (!t) throw new Error('Range not found'); s = t.id; }
          const tgt = sheetOf(s);
          return Range(s, p.r1, p.c1, p.r2 == null ? tgt.rows - 1 : p.r2, p.c2 == null ? tgt.cols - 1 : p.c2, (p.openRow || p.openCol) ? { rows: p.openRow, cols: p.openCol } : null);
        }
        if (typeof a !== 'number' || typeof b !== 'number') throw new Error('The parameters (' + typeof a + ',' + typeof b + ') don\'t match the method signature for SpreadsheetApp.Sheet.getRange.');
        const h = c == null ? 1 : c, w = d == null ? 1 : d;
        if (a < 1 || b < 1) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
        if (h < 1 || w < 1) throw new Error('The number of ' + (h < 1 ? 'rows' : 'columns') + ' in the range must be at least 1.');
        return Range(sid, a - 1, b - 1, a - 1 + h - 1, b - 1 + w - 1);
      },
      getRangeList: (list) => RangeList(list.map((x) => self.getRange(x))),
      getDataRange: () => { flush(); const lr = lastRow(sid), lc = lastCol(sid); return Range(sid, 0, 0, Math.max(0, lr - 1), Math.max(0, lc - 1)); },
      getSheetValues: (sr, sc, nr, nc) => { flush(); const lr = lastRow(sid), lc = lastCol(sid); const h = nr === -1 ? lr - sr + 1 : nr, w = nc === -1 ? lc - sc + 1 : nc; if (h < 1 || w < 1) return []; return self.getRange(sr, sc, h, w).getValues(); },
      getLastRow: () => { flush(); return lastRow(sid); }, getLastColumn: () => { flush(); return lastCol(sid); },
      getMaxRows: () => sh().rows, getMaxColumns: () => sh().cols,
      appendRow: (arr) => {
        if (!Array.isArray(arr)) throw new Error('The parameters (' + typeof arr + ') don\'t match the method signature for SpreadsheetApp.Sheet.appendRow.');
        flush();
        mutate('appendRow', () => {
          const s = sh(); const r = lastRow(sid);
          if (r + 1 > s.rows) s.rows = r + 1;
          if (arr.length > s.cols) s.cols = arr.length;
          checkProtected(s, r, 0, r, Math.max(0, arr.length - 1));
          const line = traceOp('appendRow', sid, r, 0, r, Math.max(0, arr.length - 1));
          arr.forEach((v, i) => writeValue(s, r, i, v, line));
          R.lastRow.set(sid, arr.some((v) => v !== '' && v != null) ? r + 1 : r);
        });
        return self;
      },
      clear: (opts) => { self.getRange(1, 1, sh().rows, sh().cols).clear(opts); return self; },
      clearContents: () => { mutate('clearContents', () => { const s = sh(); const line = traceOp('clearContents', sid, 0, 0, s.rows - 1, s.cols - 1); for (const [k, cell] of [...s.cells]) { if (cell && cell.raw !== undefined && cell.raw !== '') { const [r, c] = k.split(',').map(Number); writeRaw(s, r, c, '', line); } } }); return self; },
      clearFormats: () => { mutate('clearFormats', () => { const s = sh(); for (const [k, cell] of [...s.cells]) { if (cell && (cell.st || cell.nf)) { const [r, c] = k.split(',').map(Number); const o = { ...cell }; delete o.st; delete o.nf; s.setCellObj(r, c, o); } } }); return self; },
      clearNotes: () => { mutate('clearNotes', () => { const s = sh(); for (const [k, cell] of [...s.cells]) { if (cell && cell.note) { const [r, c] = k.split(',').map(Number); s.setNote(r, c, ''); } } }); return self; },
      clearConditionalFormatRules: () => { mutate('clearConditionalFormatRules', () => { sh().conditionalFormats = []; }); },
      getConditionalFormatRules: () => (sh().conditionalFormats || []).filter((r) => r.range && (r.cond || r.type === 'scale')).map((r) => cfRule({ ...r, _sid: sid })),
      setConditionalFormatRules: (rules) => { mutate('setConditionalFormatRules', () => { const out = []; for (const r of rules) for (const x of (r._rules || [r._rule()])) { const { _sid, ...rest } = x; out.push(JSON.parse(JSON.stringify(rest))); } sh().conditionalFormats = out; }); },
      getFrozenRows: () => sh().frozen.rows || 0, getFrozenColumns: () => sh().frozen.cols || 0,
      setFrozenRows: (n) => { mutate('setFrozenRows', () => { sh().frozen = { ...sh().frozen, rows: n }; }); },
      setFrozenColumns: (n) => { mutate('setFrozenColumns', () => { sh().frozen = { ...sh().frozen, cols: n }; }); },
      getColumnWidth: (c) => sh().getColWidth(c - 1), getRowHeight: (r) => sh().getRowHeight(r - 1),
      setColumnWidth: (c, w) => { mutate('setColumnWidth', () => sh().setColWidth(c - 1, w)); return self; },
      setColumnWidths: (c, n, w) => { mutate('setColumnWidths', () => { for (let i = 0; i < n; i++) sh().setColWidth(c - 1 + i, w); }); return self; },
      setRowHeight: (r, h) => { mutate('setRowHeight', () => sh().setRowHeight(r - 1, h)); return self; },
      setRowHeights: (r, n, h) => { mutate('setRowHeights', () => { for (let i = 0; i < n; i++) sh().setRowHeight(r - 1 + i, h); }); return self; },
      setRowHeightsForced: (r, n, h) => self.setRowHeights(r, n, h),
      autoResizeColumn: (c) => self.autoResizeColumns(c, 1),
      autoResizeColumns: (c, n) => { flush(); mutate('autoResizeColumns', () => { const s = sh(); for (let i = 0; i < n; i++) { let w = 0; for (let r = 0; r < Math.min(s.rows, lastRow(sid)); r++) w = Math.max(w, String(eng().getDisplay(sid, r, c - 1 + i)).length); s.setColWidth(c - 1 + i, Math.max(40, Math.min(600, w * 7 + 16))); } }); return self; },
      autoResizeRows: (r, n) => { mutate('autoResizeRows', () => { for (let i = 0; i < n; i++) sh().setRowHeight(r - 1 + i, 21); }); return self; },
      hideRow: (range) => { const b = range._bounds(); mutate('hideRow', () => sh().hideRows(seq(b.r1, b.r2))); },
      hideColumn: (range) => { const b = range._bounds(); mutate('hideColumn', () => sh().hideCols(seq(b.c1, b.c2))); },
      hideRows: (r, n = 1) => { mutate('hideRows', () => sh().hideRows(seq(r - 1, r - 2 + n))); },
      hideColumns: (c, n = 1) => { mutate('hideColumns', () => sh().hideCols(seq(c - 1, c - 2 + n))); },
      showRows: (r, n = 1) => { mutate('showRows', () => sh().showRows(seq(r - 1, r - 2 + n))); },
      showColumns: (c, n = 1) => { mutate('showColumns', () => sh().showCols(seq(c - 1, c - 2 + n))); },
      unhideRow: (range) => { const b = range._bounds(); mutate('unhideRow', () => sh().showRows(seq(b.r1, b.r2))); },
      unhideColumn: (range) => { const b = range._bounds(); mutate('unhideColumn', () => sh().showCols(seq(b.c1, b.c2))); },
      isRowHiddenByUser: (r) => sh().isRowHidden(r - 1), isColumnHiddenByUser: (c) => sh().isColHidden(c - 1),
      isRowHiddenByFilter: (r) => {
        sh().growFilter(); const f = sh().filter; if (!f || !f.cols) return false; const row = r - 1;
        if (row <= f.range.r1 || row > f.range.r2) return false;
        // The same predicate the grid hides rows with, so a script and the
        // screen never disagree. (This used to know value lists only: a row
        // hidden by whenNumberGreaterThan() read as visible.)
        for (const [c, spec] of Object.entries(f.cols)) { if (spec && !filterPasses(spec, eng().getValue(sid, row, +c), eng().getDisplay(sid, row, +c), null, null)) return true; }
        return false;
      },
      hideSheet: () => { mutate('hideSheet', () => { if (WB().sheets.filter((s) => !s.hidden).length <= 1) throw new Error('You can\'t hide all the sheets in a document.'); sh().hidden = true; }); return self; },
      showSheet: () => { mutate('showSheet', () => { sh().hidden = false; }); return self; },
      isSheetHidden: () => !!sh().hidden,
      hasHiddenGridlines: () => sh().gridlines === false, setHiddenGridlines: (h) => { mutate('setHiddenGridlines', () => { sh().gridlines = !h; }); return self; },
      isRightToLeft: () => !!sh().rtl, setRightToLeft: (v) => { mutate('setRightToLeft', () => { sh().rtl = !!v; }); return self; },
      getTabColorObject: () => (sh().tabColor ? rgbColor(sh().tabColor) : null),
      setTabColor: (c) => { mutate('setTabColor', () => { sh().tabColor = normColor(c); }); return self; },
      setTabColorObject: (o) => self.setTabColor(o ? String(o.asHexString ? o.asHexString() : o) : null),
      insertRowBefore: (r) => { struct('insertRowBefore', () => eng().insertRows(sid, rowArg(r) - 1, 1)); return self; },
      insertRowAfter: (r) => { struct('insertRowAfter', () => eng().insertRows(sid, rowArg(r), 1)); return self; },
      insertRowsBefore: (r, n) => { struct('insertRowsBefore', () => eng().insertRows(sid, rowArg(r) - 1, n)); return self; },
      insertRowsAfter: (r, n) => { struct('insertRowsAfter', () => eng().insertRows(sid, rowArg(r), n)); return self; },
      insertRows: (r, n = 1) => { struct('insertRows', () => eng().insertRows(sid, rowArg(r) - 1, n)); return self; },
      insertColumnBefore: (c) => { struct('insertColumnBefore', () => eng().insertCols(sid, c - 1, 1)); return self; },
      insertColumnAfter: (c) => { struct('insertColumnAfter', () => eng().insertCols(sid, c, 1)); return self; },
      insertColumnsBefore: (c, n) => { struct('insertColumnsBefore', () => eng().insertCols(sid, c - 1, n)); return self; },
      insertColumnsAfter: (c, n) => { struct('insertColumnsAfter', () => eng().insertCols(sid, c, n)); return self; },
      insertColumns: (c, n = 1) => { struct('insertColumns', () => eng().insertCols(sid, c - 1, n)); return self; },
      deleteRow: (r) => { if (r > sh().rows) throw new Error('Those rows are out of bounds.'); struct('deleteRow', () => { checkProtected(sh(), r - 1, 0, r - 1, sh().cols - 1); eng().deleteRows(sid, rowArg(r) - 1, 1); }); return self; },
      deleteRows: (r, n) => { if (r + n - 1 > sh().rows) throw new Error('Those rows are out of bounds.'); if (n >= sh().rows) throw new Error('You can\'t delete all the rows on the sheet.'); struct('deleteRows', () => { checkProtected(sh(), r - 1, 0, r - 2 + n, sh().cols - 1); eng().deleteRows(sid, rowArg(r) - 1, n); }); },
      deleteColumn: (c) => { if (c > sh().cols) throw new Error('Those columns are out of bounds.'); struct('deleteColumn', () => eng().deleteCols(sid, c - 1, 1)); return self; },
      deleteColumns: (c, n) => { if (c + n - 1 > sh().cols) throw new Error('Those columns are out of bounds.'); if (n >= sh().cols) throw new Error('You can\'t delete all the columns on the sheet.'); struct('deleteColumns', () => eng().deleteCols(sid, c - 1, n)); },
      moveRows: (rows, dest) => { const b = rows._bounds(); struct('moveRows', () => moveBand(sid, 'row', b.r1, b.r2, dest - 1)); },
      moveColumns: (cols, dest) => { const b = cols._bounds(); struct('moveColumns', () => moveBand(sid, 'col', b.c1, b.c2, dest - 1)); },
      sort: (col, asc = true) => { const lr = lastRow(sid), lc = lastCol(sid); const fr = sh().frozen.rows || 0; if (lr > fr) sortRange(sid, fr, 0, lr - 1, Math.max(lc - 1, col - 1), { column: col, ascending: asc }); return self; },
      getFilter: () => (sh().filter ? Filter(sid) : null),
      createTextFinder: (text) => TextFinder(String(text), [{ sid, r1: 0, c1: 0, r2: null, c2: null }]),
      getNamedRanges: () => Object.keys(WB().namedRanges || {}).filter((k) => WB().namedRanges[k].sid === sid).map(NamedRange),
      getProtections: (type) => { const t = String(type); if (t === 'SHEET') return sh().sheetProtection ? [Protection(sid, sh().sheetProtection, 'SHEET')] : []; return (sh().protectedRanges || []).map((p) => Protection(sid, p, 'RANGE')); },
      protect: () => { let p; mutate('Sheet.protect', () => { const s = sh(); p = { r1: 0, c1: 0, r2: Math.max(s.rows, 1) * 1000, c2: Math.max(s.cols, 1) * 100, reason: '', sheet: true }; s.protectedRanges.push(p); s.sheetProtection = p; }); return Protection(sid, p, 'SHEET'); },
      copyTo: (ss) => { let out; mutate('Sheet.copyTo', () => { const s = sh(); const json = JSON.parse(JSON.stringify(s.toJSON())); delete json.id; json.name = 'Copy of ' + s.name; let n = 2; while (WB().sheets.some((x) => x.name === json.name)) json.name = 'Copy of ' + s.name + ' ' + (n++); const MonoSheetCtor = s.constructor; const copy = new MonoSheetCtor(json); WB().sheets.push(copy); out = copy.id; }); host.markStructure && host.markStructure(); return Sheet(out); },
      activate: () => { host.activateSheet && host.activateSheet(sid); return self; },
      getActiveCell: () => Spreadsheet().getActiveCell(), getActiveRange: () => Spreadsheet().getActiveRange(),
      getActiveRangeList: () => Spreadsheet().getActiveRangeList(), getCurrentCell: () => Spreadsheet().getCurrentCell(),
      getSelection: () => Spreadsheet().getSelection(),
      setActiveRange: (r) => { r.activate(); return r; }, setActiveSelection: (a) => { const r = typeof a === 'string' ? self.getRange(a) : a; r.activate(); return r; },
      setActiveRangeList: (rl) => { rl.activate(); return rl; }, setCurrentCell: (c) => { c.activateAsCurrentCell(); return c; },
      getDrawings: () => [], 
      getDataSourceTables: () => [], getDataSourceFormulas: () => [], getDataSourcePivotTables: () => [],
      getFormUrl: () => null,
    };
    function seq(a, b) { const out = []; for (let i = a; i <= b; i++) out.push(i); return out; }
    return complete(self, 'Sheet');
  }
  function moveBand(sid, axis, a, b, dest) {
    // Moves relabel the whole cell map (and every formula pointing at it)
    // without going through setRaw, so nothing would be journalled. Record
    // every cell of every sheet first: costly on a huge workbook, but a move
    // inside a script must be undoable like any other change.
    const j = R.journal && R.journal.open ? R.journal : null;
    if (j) for (const s of WB().sheets) for (const [k, cell] of s.cells) j.recordCell(s.id, k, cell);
    const e = eng();
    if (axis === 'row') e.moveRows(sid, a, b - a + 1, dest); else e.moveCols(sid, a, b - a + 1, dest);
    if (j) for (const s of WB().sheets) for (const [k] of s.cells) if (!j.tx.cells.has(s.id + '|' + k)) j.recordCell(s.id, k, null);
    R.structural = true;
  }

  /* ============================================================
     Spreadsheet
     ==========================================================*/
  function activeSid() { return host.activeSheetId(); }
  function Spreadsheet() {
    const active = () => Sheet(activeSid());
    const self = {
      toString: () => 'Spreadsheet',
      getName: () => WB().name, rename: (n) => { mutate('rename', () => { WB().name = String(n); }); },
      addDeveloperMetadata: (key, value, visibility) => { addMeta(null, { type: 'SPREADSHEET' }, key, value, visibility); return self; },
      getDeveloperMetadata: () => MetaFinder({}).withLocationType('SPREADSHEET').find(),
      createDeveloperMetadataFinder: () => MetaFinder({}),
      getBandings: () => [].concat(...WB().sheets.map((x) => bandingsIn(x.id, null))),
      insertImage: (source, column, row, ox, oy) => Sheet(activeSid()).insertImage(source, column, row, ox, oy),
      // These only make sense inside Google, or need something a script must not do; each says why.
      copy: notInMono('Spreadsheet.copy()', 'a script cannot create workbooks: use File > Make a copy'),
      getAs: notInMono('Spreadsheet.getAs()', 'Mono cannot turn a workbook into a PDF from a script: use File > Download'),
      getBlob: notInMono('Spreadsheet.getBlob()', 'Mono cannot turn a workbook into a PDF from a script: use File > Download'),
      moveChartToObjectSheet: notInMono('Spreadsheet.moveChartToObjectSheet()', 'Mono has no chart-only sheets: a chart stays on its sheet'),
      getFormUrl: () => null,                      // no Google Form is linked: Sheets answers null too
      getId: () => WB().id, getUrl: () => (host.urlFor ? host.urlFor(WB().id) : '/#/sheets/' + WB().id),
      getSheets: () => WB().sheets.map((s) => Sheet(s.id)), getNumSheets: () => WB().sheets.length,
      getSheetByName: (n) => { const s = WB().sheets.find((x) => x.name.toLowerCase() === String(n).toLowerCase()); return s ? Sheet(s.id) : null; },
      getSheetById: (id) => { const s = WB().sheets.find((x) => gridId(x.id) === id || x.id === id); return s ? Sheet(s.id) : null; },
      getActiveSheet: active,
      setActiveSheet: (sheet) => { sheet.activate(); return sheet; },
      insertSheet: (a, b, c) => {
        let name, index, opts = {};
        for (const x of [a, b, c]) { if (typeof x === 'string') name = x; else if (typeof x === 'number') index = x; else if (x && typeof x === 'object') opts = x; }
        if (name && WB().sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) throw new Error('A sheet with the name "' + name + '" already exists. Please enter another name.');
        let sidOut;
        mutate('insertSheet', () => {
          const s = WB().addSheet(name);
          if (opts.template) { const src = sheetOf(opts.template._sid()); const json = JSON.parse(JSON.stringify(src.toJSON())); delete json.cells; s.frozen = json.frozen; s.colWidths = json.colWidths || {}; }
          if (index != null) { WB().sheets = WB().sheets.filter((x) => x !== s); WB().sheets.splice(Math.max(0, Math.min(index, WB().sheets.length)), 0, s); }
          sidOut = s.id;
        });
        host.markStructure && host.markStructure();
        host.activateSheet && host.activateSheet(sidOut);
        return Sheet(sidOut);
      },
      deleteSheet: (sheet) => { const id = sheet._sid(); if (WB().sheets.length <= 1) throw new Error('You can\'t remove all the sheets in a document.'); mutate('deleteSheet', () => { const i = WB().sheets.findIndex((s) => s.id === id); const tx = R.journal && R.journal.tx; if (tx && R.journal.recordRemovedSheet) R.journal.recordRemovedSheet(i, sheetOf(id).toJSON()); WB().removeSheet(id); }); host.markStructure && host.markStructure(); },
      deleteActiveSheet: () => { const s = active(); self.deleteSheet(s); return Sheet(activeSid()); },
      duplicateActiveSheet: () => { const c = active().copyTo(self); c.activate(); return c; },
      renameActiveSheet: (n) => { active().setName(n); },
      moveActiveSheet: (pos) => { mutate('moveActiveSheet', () => { const id = activeSid(); const s = sheetOf(id); WB().sheets = WB().sheets.filter((x) => x.id !== id); WB().sheets.splice(Math.max(0, Math.min(pos - 1, WB().sheets.length)), 0, s); }); host.markStructure && host.markStructure(); },
      getRange: (a1t) => { const p = parseA1(a1t); const s = p.sheet ? self.getSheetByName(p.sheet) : active(); if (!s) throw new Error('Range not found'); return s.getRange(p.sheet ? String(a1t).slice(String(a1t).lastIndexOf('!') + 1) : a1t); },
      getRangeList: (list) => RangeList(list.map((x) => self.getRange(x))),
      getRangeByName: (n) => { const s = WB().getNamedRange(n); return s ? Range(s.sid, s.r1, s.c1, s.r2, s.c2) : null; },
      getNamedRanges: () => Object.keys(WB().namedRanges || {}).map(NamedRange),
      setNamedRange: (n, range) => { if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(String(n))) throw new Error('Invalid named range name: ' + n); const b = range._bounds(); mutate('setNamedRange', () => WB().addNamedRange(n, { sid: b.sid, r1: b.r1, c1: b.c1, r2: b.r2, c2: b.c2 })); host.markStructure && host.markStructure(); },
      removeNamedRange: (n) => { mutate('removeNamedRange', () => WB().removeNamedRange(n)); host.markStructure && host.markStructure(); },
      getProtections: (type) => [].concat(...WB().sheets.map((s) => Sheet(s.id).getProtections(type))),
      getActiveCell: () => { const a = host.activeRange(); return Range(a.sid, a.cr ?? a.r1, a.cc ?? a.c1, a.cr ?? a.r1, a.cc ?? a.c1); },
      getCurrentCell: () => self.getActiveCell(),
      getActiveRange: () => { const a = host.activeRange(); return Range(a.sid, a.r1, a.c1, a.r2, a.c2); },
      getActiveRangeList: () => RangeList([self.getActiveRange()]),
      getSelection: () => complete({ getActiveRange: self.getActiveRange, getActiveRangeList: self.getActiveRangeList, getActiveSheet: active, getCurrentCell: self.getCurrentCell, getNextDataRange: (d) => self.getActiveRange().getNextDataCell(d) }, 'Selection'),
      setActiveRange: (r) => { r.activate(); return r; }, setActiveRangeList: (rl) => { rl.activate(); return rl; },
      setActiveSelection: (a) => { const r = typeof a === 'string' ? self.getRange(a) : a; r.activate(); return r; },
      setCurrentCell: (c) => { c.activateAsCurrentCell(); return c; },
      show: (ui) => { R.ui.showModalDialog(ui, ui && ui.getTitle ? ui.getTitle() : ''); },
      toast: (msg, title, timeout) => { host.ui && host.ui.toast && host.ui.toast(String(msg ?? ''), title == null ? '' : String(title), timeout == null ? 5 : timeout); },
      getSpreadsheetTimeZone: () => WB().timeZone || tz(),
      setSpreadsheetTimeZone: (z) => { if (!isValidTimeZone(z)) throw new Error('Invalid argument: timeZone'); mutate('setSpreadsheetTimeZone', () => { WB().timeZone = String(z); }); },
      getSpreadsheetLocale: () => WB().locale || 'en_US', setSpreadsheetLocale: (l) => { mutate('setSpreadsheetLocale', () => { WB().locale = String(l); }); },
      getRecalculationInterval: () => SS_ENUMS.RecalculationInterval[WB().recalcInterval || 'ON_CHANGE'], setRecalculationInterval: (v) => { WB().recalcInterval = String(v); return self; },
      isIterativeCalculationEnabled: () => !!WB().iterative, setIterativeCalculationEnabled: (v) => { WB().iterative = !!v; return self; },
      getMaxIterativeCalculationCycles: () => WB().iterCycles || 50, setMaxIterativeCalculationCycles: (n) => { WB().iterCycles = n; return self; },
      getIterativeCalculationConvergenceThreshold: () => WB().iterThreshold ?? 0.05, setIterativeCalculationConvergenceThreshold: (n) => { WB().iterThreshold = n; return self; },
      addMenu: (name, items) => { R.menus.push({ name: String(name), items: (items || []).map((it) => (it == null ? 'sep' : { label: String(it.name), fn: String(it.functionName) })) }); },
      updateMenu: (name, items) => { R.menus = R.menus.filter((m) => m.name !== name); self.addMenu(name, items); },
      removeMenu: (name) => { const i = R.menus.findIndex((m) => m.name === name); if (i >= 0) R.menus.splice(i, 1); },
      getEditors: () => (host.collaborators ? host.collaborators('edit') : []).map(user), getViewers: () => (host.collaborators ? host.collaborators('view') : []).map(user),
      getOwner: () => user(host.owner ? host.owner() : ''),
      addEditor: (u) => { share(u, 'editor'); return self; }, addEditors: (us) => { for (const u of us) share(u, 'editor'); return self; },
      addViewer: (u) => { share(u, 'viewer'); return self; }, addViewers: (us) => { for (const u of us) share(u, 'viewer'); return self; },
      removeEditor: (u) => { share(u, null); return self; }, removeViewer: (u) => { share(u, null); return self; },
      getDataSources: () => [], getDataSourceSheets: () => [], getDataSourceRefreshSchedules: () => [], getImages: () => [].concat(...WB().sheets.map((x) => Sheet(x.id).getImages())),
      getSpreadsheetTheme: () => spreadsheetTheme(themeOf(WB())),
      getPredefinedSpreadsheetThemes: () => [spreadsheetTheme(STANDARD_THEME)],
      setSpreadsheetTheme: (theme) => { const t = theme && theme._data ? theme._data() : null; if (!t) throw new Error('Invalid argument: theme'); mutate('setSpreadsheetTheme', () => { WB().theme = JSON.parse(JSON.stringify(t)); }); return spreadsheetTheme(themeOf(WB())); },
      resetSpreadsheetTheme: () => { mutate('resetSpreadsheetTheme', () => { WB().theme = null; }); return spreadsheetTheme(themeOf(WB())); },
    };
    // Spreadsheet-level shortcuts act on the active sheet, as in Apps Script.
    for (const name of ['appendRow', 'autoResizeColumn', 'deleteColumn', 'deleteColumns', 'deleteRow', 'deleteRows', 'getColumnWidth', 'getDataRange', 'getFrozenColumns', 'getFrozenRows', 'getLastColumn', 'getLastRow', 'getRowHeight', 'getSheetId', 'getSheetName', 'getSheetValues', 'hideColumn', 'hideRow', 'insertColumnAfter', 'insertColumnBefore', 'insertColumnsAfter', 'insertColumnsBefore', 'insertRowAfter', 'insertRowBefore', 'insertRowsAfter', 'insertRowsBefore', 'isColumnHiddenByUser', 'isRowHiddenByFilter', 'isRowHiddenByUser', 'setColumnWidth', 'setFrozenColumns', 'setFrozenRows', 'setRowHeight', 'sort', 'unhideColumn', 'unhideRow', 'createTextFinder']) {
      self[name] = (...a) => { const s = active(); const out = s[name](...a); return out === s ? self : out; };
    }
    return complete(self, 'Spreadsheet');
  }
  // Mono accounts are usernames; a User object or an address is accepted.
  function share(u, role) {
    if (R.readOnly) throw new Error('You do not have permission to call ' + (role ? 'addEditor' : 'removeEditor') + ' (custom functions can only read the spreadsheet)');
    if (!host.share) throw new Error('Sharing needs the Mono server.');
    const name = String(u && u.getEmail ? u.getEmail() : u || '').trim();
    if (!name) throw new Error('Invalid argument: user');
    host.share(name, role);
  }
  function user(email) { return complete({ getEmail: () => String(email || ''), getUserLoginId: () => String(email || ''), toString: () => String(email || '') }, 'User', 'base'); }

  /* ============================================================
     SpreadsheetApp
     ==========================================================*/
  const services = buildServices(host, R, rt, { complete, Range, Sheet, Spreadsheet });
  if (!R.ui) R.ui = services.Ui;
  const SpreadsheetApp = {
    getActiveSpreadsheet: () => Spreadsheet(), getActive: () => Spreadsheet(),
    getActiveSheet: () => Spreadsheet().getActiveSheet(),
    getActiveRange: () => Spreadsheet().getActiveRange(), getActiveRangeList: () => Spreadsheet().getActiveRangeList(),
    getCurrentCell: () => Spreadsheet().getCurrentCell(), getSelection: () => Spreadsheet().getSelection(),
    setActiveSheet: (s) => s.activate(), setActiveRange: (r) => r.activate(), setActiveRangeList: (rl) => rl.activate(), setCurrentCell: (c) => c.activateAsCurrentCell(),
    setActiveSpreadsheet: (ss) => { if (ss.getId() !== WB().id) throw new Error('Only the current spreadsheet can be made active.'); },
    create: notInMono('SpreadsheetApp.create()', 'a script cannot create workbooks: use New workbook, or SpreadsheetApp.getActive().insertSheet()'),
    openById: (id) => { if (id === WB().id) return Spreadsheet(); if (host.openWorkbook) return host.openWorkbook(id, buildApi); throw new Error('Unexpected error while getting the method or property openById on object SpreadsheetApp: only the current workbook is available to this script.'); },
    openByUrl: (url) => { const m = /([A-Za-z0-9_-]{4,})\/?$/.exec(String(url)); return SpreadsheetApp.openById(m ? m[1] : String(url)); },
    open: (file) => SpreadsheetApp.openById(file && file.getId ? file.getId() : file),
    flush: () => { flush(); },
    // A run on the Mono server (a trigger with nobody watching) has no screen, as in Apps Script.
    getUi: () => { if (host.noUi) throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); return R.ui; },
    newColor: colorBuilder, newCellImage: () => cellImageBuilder(), newDataValidation: () => validationBuilder(), newConditionalFormatRule: () => cfBuilder(null),
    newFilterCriteria: () => filterCriteriaBuilder(), newRichTextValue: () => richTextBuilder(), newTextStyle: () => textStyleBuilder(),
    ...SS_ENUMS,
  };
  complete(SpreadsheetApp, 'SpreadsheetApp');

  return { SpreadsheetApp, ...services.globals };
}

