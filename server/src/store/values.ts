/**
 * Cell values and how they are parsed, displayed and stored.
 *
 * The rules here are the ones Google Sheets applied to the "New Base"
 * workbook, because every reader of this data (the forms app, history,
 * duplicate checks) was written against them:
 *
 *   - a string that looks like a number is stored as a number
 *   - "14:30" is stored as a time of day
 *   - "25/11/2026" (day first, the workbook's en_GB locale) is stored as a date
 *   - everything else stays text
 *
 * In memory a cell is a string, number, boolean or Date. '' is an empty cell.
 * A time of day is a Date on 30/12/1899, which is how Sheets hands it to code.
 */

export type Cell = string | number | boolean | Date;

export const TIME_EPOCH_YEAR = 1899;

export function isEmpty(v: unknown): boolean {
  return v === '' || v === null || v === undefined;
}

/** A time of day is a moment on 30/12/1899; any other day is a real date. */
export function isTimeOnly(d: Date): boolean {
  return d.getFullYear() === TIME_EPOCH_YEAR && d.getMonth() === 11 && d.getDate() === 30;
}

/** Text Postgres can store: no NUL, and no half of a character pair (a cut-off emoji). */
export function cleanText(s: string): string {
  if (s.indexOf('\u0000') !== -1) s = s.replace(/\u0000/g, '');
  return (s as any).isWellFormed && !(s as any).isWellFormed() ? (s as any).toWellFormed() : s;
}

export function timeOfDay(h: number, m: number, s = 0): Date {
  return new Date(TIME_EPOCH_YEAR, 11, 30, h, m, s, 0);
}

/**
 * A length of time of a day or more ("26:30", a sheet's [h]:mm) is, like a
 * time of day, a moment counted from 30/12/1899 — just past the first day.
 * Anything before 1900 that is not a plain time of day is one of these.
 */
export function isDuration(d: Date): boolean {
  return d.getFullYear() < 1900 && !isTimeOnly(d);
}
/** Whole seconds from the epoch, by the clock (no time-zone history involved). */
export function durationSeconds(d: Date): number {
  const days = Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(TIME_EPOCH_YEAR, 11, 30)) / 86400000);
  return days * 86400 + d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}
function formatDuration(d: Date, fmt: string): string {
  let t = durationSeconds(d);
  const neg = t < 0; t = Math.abs(t);
  const unit = /\[h+\]/i.test(fmt) ? 'h' : /\[m+\]/i.test(fmt) ? 'm' : 's';
  const withSec = /s/.test(fmt.replace(/\[[^\]]*\]/g, '')) || unit === 's';
  const two = (n: number) => (n < 10 ? '0' : '') + n;
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  let out: string;
  if (unit === 'h') out = h + ':' + two(m) + (withSec ? ':' + two(sec) : '');
  else if (unit === 'm') out = (h * 60 + m) + (withSec ? ':' + two(sec) : '');
  else out = String(t);
  return (neg ? '-' : '') + out;
}
const RE_ELAPSED = /\[(h+|m+|s+)\]/i;

/* ------------------------------------------------------------ storage -- */

export type StoredCell = string | number | boolean | null | { $d: number } | { $t: number };

export function encodeCell(v: Cell): StoredCell {
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return '';
    if (isTimeOnly(v)) return { $t: v.getHours() * 3600 + v.getMinutes() * 60 + v.getSeconds() };
    return { $d: v.getTime() };
  }
  if (typeof v === 'number' && !isFinite(v)) return '';
  if (typeof v === 'string') return cleanText(v);
  return v === undefined || v === null ? '' : v;
}

export function decodeCell(v: StoredCell): Cell {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if ('$d' in v) return new Date(v.$d);
    if ('$t' in v) {
      const t = v.$t;
      return timeOfDay(Math.floor(t / 3600), Math.floor((t % 3600) / 60), t % 60);
    }
    return '';
  }
  return v;
}

/* ------------------------------------------------- user-entered input -- */

const RE_NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const RE_NUM_GROUPED = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const RE_TIME = /^(\d{1,4}):(\d{2})(?::(\d{2}))?$/;
const RE_TIME_AMPM = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*([AaPp])\.?[Mm]\.?$/;
const RE_DMY2 = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2})$/;
const RE_PCT = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*%$/;
const RE_DMY = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const RE_YMD = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

export interface Parsed {
  v: Cell;
  /** number format the cell takes when the value's type implies one */
  f?: string;
}

function validDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const t = new Date(y, mo - 1, d);
  return t.getFullYear() === y && t.getMonth() === mo - 1 && t.getDate() === d;
}

/**
 * What a cell holds after `value` is written into it — the equivalent of
 * typing it into the sheet, which is how SpreadsheetApp.setValue() behaves.
 */
export function parseEntered(value: unknown): Parsed {
  if (value === null || value === undefined) return { v: '' };
  if (value instanceof Date) return { v: value };
  if (typeof value === 'number') return { v: isFinite(value) ? value : '' };
  if (typeof value === 'boolean') return { v: value };
  if (typeof value !== 'string') return { v: String(value) };
  if (value === '') return { v: '' };

  /* A leading apostrophe means "keep exactly this as text". */
  if (value.charAt(0) === "'") return { v: value.slice(1) };
  const t = value.trim();
  if (t === '') return { v: value };

  if (RE_NUM.test(t)) {
    const n = Number(t);
    if (isFinite(n)) return { v: n };
  }
  if (RE_NUM_GROUPED.test(t)) {
    const n = Number(t.replace(/,/g, ''));
    if (isFinite(n)) return { v: n };
  }
  const up = t.toUpperCase();
  if (up === 'TRUE') return { v: true };
  if (up === 'FALSE') return { v: false };

  let m = RE_TIME.exec(t);
  if (m) {
    const h = +m[1], mi = +m[2], s = m[3] ? +m[3] : 0;
    if (h < 24 && mi < 60 && s < 60) {
      return { v: timeOfDay(h, mi, s), f: m[3] ? 'HH:mm:ss' : 'HH:mm' };
    }
    /* 24 hours or more: a length of time, as a sheet reads it. */
    if (h >= 24 && mi < 60 && s < 60) return { v: timeOfDay(h, mi, s), f: '[h]:mm:ss' };
  }
  m = RE_TIME_AMPM.exec(t);
  if (m) {
    let h = +m[1];
    const mi = m[2] ? +m[2] : 0, s = m[3] ? +m[3] : 0;
    if (h >= 1 && h <= 12 && mi < 60 && s < 60) {
      h = (h % 12) + (/p/i.test(m[4]) ? 12 : 0);
      return { v: timeOfDay(h, mi, s), f: m[3] ? 'h:mm:ss a' : 'h:mm a' };
    }
  }
  m = RE_PCT.exec(t);
  if (m) {
    const n = Number(m[1]);
    if (isFinite(n)) return { v: n / 100, f: /\./.test(m[1]) ? '0.00%' : '0%' };
  }
  m = RE_DMY2.exec(t);
  if (m) {
    const d = +m[1], mo = +m[2], y = +m[3] + (+m[3] < 30 ? 2000 : 1900);
    if (validDate(y, mo, d)) return { v: new Date(y, mo - 1, d), f: 'dd/MM/yyyy' };
  }
  m = RE_DMY.exec(t);
  if (m) {
    const d = +m[1], mo = +m[2], y = +m[3];
    if (y >= 1900 && validDate(y, mo, d)) {
      if (m[4] !== undefined) {
        const h = +m[4], mi = +m[5], s = m[6] ? +m[6] : 0;
        if (h < 24 && mi < 60 && s < 60) {
          return { v: new Date(y, mo - 1, d, h, mi, s), f: 'dd/MM/yyyy HH:mm:ss' };
        }
      } else {
        return { v: new Date(y, mo - 1, d), f: 'dd/MM/yyyy' };
      }
    }
  }
  m = RE_YMD.exec(t);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (y >= 1900 && validDate(y, mo, d)) {
      if (m[4] !== undefined) {
        const h = +m[4], mi = +m[5], s = m[6] ? +m[6] : 0;
        if (h < 24 && mi < 60 && s < 60) {
          return { v: new Date(y, mo - 1, d, h, mi, s), f: 'yyyy-MM-dd HH:mm:ss' };
        }
      } else {
        return { v: new Date(y, mo - 1, d), f: 'yyyy-MM-dd' };
      }
    }
  }
  return { v: value };
}

/* ------------------------------------------------------------ display -- */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function pad(n: number, w: number): string {
  let s = String(Math.abs(n));
  while (s.length < w) s = '0' + s;
  return s;
}

/**
 * Java SimpleDateFormat subset — the pattern language of both
 * Utilities.formatDate() and the sheet's number formats as the app writes
 * them ('dd/MM/yyyy HH:mm:ss'). Quoted text ('T') is copied through.
 */
export function formatDate(d: Date, pattern: string): string {
  if (!(d instanceof Date) || isNaN(d.getTime())) return '';
  let out = '';
  let i = 0;
  const hasAmPm = /a|AM\/PM|am\/pm/.test(pattern.replace(/'[^']*'/g, ''));
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "'") {
      const end = pattern.indexOf("'", i + 1);
      if (end === -1) { out += pattern.slice(i + 1); break; }
      out += end === i + 1 ? "'" : pattern.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (pattern.startsWith('AM/PM', i) || pattern.startsWith('am/pm', i)) {
      out += d.getHours() < 12 ? 'AM' : 'PM';
      i += 5;
      continue;
    }
    if (ch === '.' && /^0+/.test(pattern.slice(i + 1)) && /s$/.test(pattern.slice(0, i))) {
      const zeros = /^0+/.exec(pattern.slice(i + 1))![0].length;
      out += '.' + pad(d.getMilliseconds(), 3).slice(0, zeros);
      i += 1 + zeros;
      continue;
    }
    if (ch === '[') {                                   // [h] and friends are handled by the caller
      const end = pattern.indexOf(']', i);
      if (end !== -1) { i = end + 1; continue; }
    }
    if (/[A-Za-z]/.test(ch)) {
      let n = 1;
      while (pattern[i + n] === ch) n++;
      i += n;
      switch (ch) {
        case 'y': out += n === 2 ? pad(d.getFullYear() % 100, 2) : pad(d.getFullYear(), Math.max(n, 4)); break;
        case 'M':
          if (n >= 4) out += MONTHS[d.getMonth()];
          else if (n === 3) out += MONTHS[d.getMonth()].slice(0, 3);
          else out += pad(d.getMonth() + 1, n);
          break;
        case 'd': out += pad(d.getDate(), n); break;
        case 'E': out += n >= 4 ? DAYS[d.getDay()] : DAYS[d.getDay()].slice(0, 3); break;
        case 'H': out += pad(d.getHours(), n); break;
        case 'h': {
          if (hasAmPm) { const h = d.getHours() % 12; out += pad(h === 0 ? 12 : h, n); }
          else out += pad(d.getHours(), n);
          break;
        }
        case 'm': out += pad(d.getMinutes(), n); break;
        case 's': out += pad(d.getSeconds(), n); break;
        case 'S': out += pad(d.getMilliseconds(), 3).slice(0, n); break;
        case 'a': out += d.getHours() < 12 ? 'AM' : 'PM'; break;
        case 'Z': {
          const off = -d.getTimezoneOffset();
          out += (off < 0 ? '-' : '+') + pad(Math.floor(Math.abs(off) / 60), 2) + pad(Math.abs(off) % 60, 2);
          break;
        }
        default: out += ch.repeat(n);
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * A spreadsheet number format as exported in an .xlsx ("dd/mm/yyyy hh:mm:ss",
 * where mm means month or minute depending on its neighbours) rewritten in
 * the unambiguous pattern language used everywhere else here.
 */
export function normaliseDateFormat(fmt: string): string {
  if (!fmt) return fmt;
  let f = fmt.replace(/\[\$-[0-9A-Fa-f]+\]/g, '').replace(/\\/g, '').replace(/;@$/, '').replace(/"([^"]*)"/g, "'$1'");
  if (/^general$/i.test(f)) return '';
  const hasAmPm = /am\/pm|a\/p/i.test(f) || /(^|[^a-z'])a($|[^a-z'])/i.test(f.replace(/'[^']*'/g, ''));
  const tokens = f.match(/'[^']*'|am\/pm|a\/p|y+|m+|d+|h+|s+|./gi) || [];
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    const lower = tk.toLowerCase();
    if (/^m+$/.test(lower)) {
      // minutes when the nearest letter token before is hours, or after is seconds
      let prev = '', next = '';
      for (let j = i - 1; j >= 0; j--) if (/^[a-z]+$/i.test(tokens[j])) { prev = tokens[j].toLowerCase(); break; }
      for (let j = i + 1; j < tokens.length; j++) if (/^[a-z]+$/i.test(tokens[j])) { next = tokens[j].toLowerCase(); break; }
      const isMinute = /^h+$/.test(prev) || /^s+$/.test(next);
      out.push(isMinute ? 'm'.repeat(tk.length) : 'M'.repeat(tk.length));
    } else if (/^h+$/.test(lower)) {
      out.push((hasAmPm ? 'h' : 'H').repeat(tk.length));
    } else if (/^d+$/.test(lower)) {
      out.push(tk.length >= 4 ? 'EEEE' : tk.length === 3 ? 'EEE' : 'd'.repeat(tk.length));
    } else if (/^y+$/.test(lower)) {
      out.push(tk.length <= 2 ? 'yy' : 'yyyy');
    } else if (/^s+$/.test(lower)) {
      out.push('s'.repeat(tk.length));
    } else if (lower === 'am/pm' || lower === 'a/p') {
      out.push('a');
    } else {
      out.push(tk);
    }
  }
  return out.join('');
}

export function isDateFormat(fmt: string | undefined): boolean {
  if (!fmt) return false;
  const bare = fmt.replace(/'[^']*'/g, '').replace(/s\.0+/g, 's');
  return /[yMdHhs]/.test(bare) && !/[0#]/.test(bare);
}

function general(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const r = Number(n.toPrecision(15));
  return String(r);
}

/** Round half away from zero at `d` decimals, the way a sheet does (1.005 -> 1.01). */
function fixed(n: number, d: number): string {
  const r = Number(Math.round(Number(n + 'e' + d)) + 'e-' + d);
  return (isFinite(r) ? r : n).toFixed(d);
}

/** Split a format section into literal text and the number pattern inside it. */
function splitSection(section: string): { before: string; pattern: string; after: string } {
  let before = '', pattern = '', after = '', seen = false, done = false;
  for (let i = 0; i < section.length; i++) {
    const ch = section[i];
    if (ch === '"' || ch === "'") {
      const end = section.indexOf(ch, i + 1);
      const lit = end === -1 ? section.slice(i + 1) : section.slice(i + 1, end);
      if (seen) { after += lit; done = true; } else before += lit;
      i = end === -1 ? section.length : end;
      continue;
    }
    if (ch === '\\') { const lit = section[++i] || ''; if (seen) { after += lit; done = true; } else before += lit; continue; }
    if (ch === '_') { i++; if (seen) { after += ' '; done = true; } else before += ' '; continue; }
    if (ch === '*') { i++; continue; }
    if (ch === '[') { const end = section.indexOf(']', i); if (end !== -1) { i = end; continue; } }
    if (!done && /[0#?,.]/.test(ch)) { pattern += ch; seen = true; continue; }
    if (seen) { after += ch; done = true; } else before += ch;
  }
  return { before, pattern, after };
}

function formatNumber(n: number, fmt: string): string {
  if (!fmt || /^general$/i.test(fmt) || fmt === '@') return general(n);
  const sections = fmt.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  let section = sections[0], signed = true;
  if (n < 0 && sections.length > 1) { section = sections[1]; signed = false; }
  else if (n === 0 && sections.length > 2) section = sections[2];
  const parts = splitSection(section);
  const { before, after } = parts;
  let pattern = parts.pattern;
  if (!/[0#?]/.test(pattern)) return pattern === '' && (before || after) && sections.length > 1 ? before + after : general(n);
  const pct = after.includes('%') || before.includes('%');
  /* Commas after the last digit place scale by a thousand each. */
  const scale = (/,+$/.exec(pattern) || [''])[0].length;
  if (scale) pattern = pattern.slice(0, -scale);
  const dot = pattern.indexOf('.');
  const intPat = dot === -1 ? pattern : pattern.slice(0, dot);
  const decPat = dot === -1 ? '' : pattern.slice(dot + 1).replace(/[^0#?]/g, '');
  const grouped = /[0#?],[0#?]/.test(intPat);
  let val = pct ? n * 100 : n;
  for (let i = 0; i < scale; i++) val /= 1000;
  let s = fixed(Math.abs(val), decPat.length);
  let [ip, dp = ''] = s.split('.');
  const minDec = (decPat.match(/0/g) || []).length;
  while (dp.length > minDec && dp.endsWith('0')) dp = dp.slice(0, -1);
  const minInt = (intPat.match(/0/g) || []).length;
  if (ip === '0' && minInt === 0) ip = '';
  while (ip.length < minInt) ip = '0' + ip;
  if (grouped) ip = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  s = dp ? ip + '.' + dp : ip;
  if (s === '') s = '0';
  const zero = !/[1-9]/.test(s);
  return (val < 0 && signed && !zero ? '-' : '') + before + s + after;
}

/** A sheet counts days from 30/12/1899; a number shown under a date format is that many days. */
function serialToDate(n: number): Date {
  const days = Math.floor(n), secs = Math.round((n - days) * 86400);
  const d = new Date(TIME_EPOCH_YEAR, 11, 30 + days);
  d.setHours(Math.floor(secs / 3600), Math.floor((secs % 3600) / 60), secs % 60, 0);
  return d;
}

/** What the sheet shows for a cell — getDisplayValues(). */
export function displayValue(v: Cell, fmt?: string): string {
  if (v === '' || v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    if (fmt && isDateFormat(fmt) && isFinite(v) && Math.abs(v) < 3000000) {
      const d = serialToDate(v);
      return RE_ELAPSED.test(fmt) ? formatDuration(d, fmt) : formatDate(d, fmt);
    }
    return formatNumber(v, fmt || '');
  }
  if (v instanceof Date) {
    if (fmt && RE_ELAPSED.test(fmt)) return formatDuration(v, fmt);
    if (isDuration(v) && !(fmt && isDateFormat(fmt))) return formatDuration(v, '[h]:mm:ss');
    if (fmt && isDateFormat(fmt)) return formatDate(v, fmt);
    if (isTimeOnly(v)) return formatDate(v, v.getSeconds() ? 'HH:mm:ss' : 'HH:mm');
    const hasTime = v.getHours() || v.getMinutes() || v.getSeconds();
    return formatDate(v, hasTime ? 'dd/MM/yyyy HH:mm:ss' : 'dd/MM/yyyy');
  }
  return String(v);
}

/** Text an editor shows for a cell, which parseEntered() reads back unchanged. */
export function editValue(v: Cell): string {
  if (v instanceof Date) {
    if (isTimeOnly(v)) return formatDate(v, 'HH:mm:ss');
    if (isDuration(v) && durationSeconds(v) > 0) return formatDuration(v, '[h]:mm:ss');
    const hasTime = v.getHours() || v.getMinutes() || v.getSeconds();
    return formatDate(v, hasTime ? 'dd/MM/yyyy HH:mm:ss' : 'dd/MM/yyyy');
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return general(v);
  return v === null || v === undefined ? '' : String(v);
}

export function colLetter(n: number): string {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colNumber(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}
