// ============================================================
//  Mono Scripts — one value model
//  ------------------------------------------------------------
//  Every way a script reads a cell goes through toScriptValue(), and every
//  write through fromScriptValue(), so a cell reads the same whether the
//  script was started from the editor, a menu, a trigger or a formula.
//  (Before, the main thread returned `true` and the worker "TRUE".)
//
//  The rules are Apps Script's (guides/sheets/functions, "Data types"):
//    dates and times     -> Date objects, in the script's time zone
//    percentages         -> decimals (10% -> 0.1) - the engine already does this
//    booleans            -> booleans
//    errors              -> their text, e.g. "#DIV/0!"
//    empty cells         -> ""
//
//  Time zone: Sheets stores a date as a day count (serial) in the
//  spreadsheet's zone. A serial is converted with the PROJECT time zone
//  (Project settings), which defaults to the browser's.
// ============================================================
import { isDatePattern, resolveSpec } from '../engine/numberFormat.js';
import { isError } from '../engine/errors.js';

const EPOCH = Date.UTC(1899, 11, 30);
const DAY = 86400000;

// Asking Intl for the zone costs ~40 us; a script writing 10,000 cells asked
// 10,000 times (measured: 401 ms of a 770 ms run). It is read once.
let _tz = null;
export function defaultTimeZone() {
  if (_tz) return _tz;
  try { _tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { _tz = 'UTC'; }
  return _tz;
}
/** Java's TimeZone accepts fixed offsets written "GMT+5:30", "GMT-08:00" or
 *  "UTC+2", and Apps Script scripts use them all the time
 *  (Utilities.formatDate(d, 'GMT+5:30', ...)). Intl spells the same zone
 *  "+05:30"; older engines only know whole hours, as "Etc/GMT-5" (whose sign
 *  is inverted). Anything else is passed through untouched. */
const _zoneIds = new Map();
export function intlZone(tz) {
  const key = String(tz);
  if (_zoneIds.has(key)) return _zoneIds.get(key);
  let id = key;
  const m = /^(?:GMT|UTC|UT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(key.trim());
  if (m && +m[2] <= 23 && +(m[3] || 0) <= 59) {
    const hh = String(+m[2]).padStart(2, '0'), mm = m[3] || '00';
    id = m[1] + hh + ':' + mm;
    try { new Intl.DateTimeFormat('en-US', { timeZone: id }); }
    catch { id = mm === '00' ? (+m[2] === 0 ? 'UTC' : 'Etc/GMT' + (m[1] === '+' ? '-' : '+') + (+m[2])) : key; }
  } else if (/^(GMT|UTC|UT|Z)$/i.test(key.trim())) id = 'UTC';
  _zoneIds.set(key, id);
  return id;
}
export function isValidTimeZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: intlZone(tz) }); return true; } catch { return false; }
}

const _fmtCache = new Map();
function partsFmt(tz) {
  let f = _fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: intlZone(tz), hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short', era: 'short' });
    _fmtCache.set(tz, f);
  }
  return f;
}
/** Wall-clock fields of an instant in a zone. */
export function wallParts(date, tz) {
  const o = {};
  for (const p of partsFmt(tz).formatToParts(date)) o[p.type] = p.value;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday);
  let y = +o.year; if (o.era === 'BC' || o.era === 'B') y = 1 - y;
  return { y, M: +o.month, d: +o.day, H: +o.hour % 24, m: +o.minute, s: +o.second, S: ((date.getTime() % 1000) + 1000) % 1000, wd };
}
/** Minutes to ADD to UTC to get local wall time in tz at `date`. */
export function tzOffsetMinutes(date, tz) {
  const p = wallParts(date, tz);
  const asUtc = Date.UTC(p.y, p.M - 1, p.d, p.H, p.m, p.s, p.S);
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** Sheets serial (days since 1899-12-30, wall clock in tz) -> Date. */
export function serialToDate(serial, tz) {
  const wall = EPOCH + Math.round(serial * DAY);
  // wall = utc + off(utc); solve by fixed-point (two steps cover DST edges)
  let utc = wall - tzOffsetMinutes(new Date(wall), tz) * 60000;
  utc = wall - tzOffsetMinutes(new Date(utc), tz) * 60000;
  return new Date(utc);
}
/** Date -> Sheets serial in tz. */
export function dateToSerial(date, tz) {
  const wall = date.getTime() + tzOffsetMinutes(date, tz) * 60000;
  return (wall - EPOCH) / DAY;
}

/** Engine cell -> what a script sees. */
export function toScriptValue(engine, sid, r, c, tz) {
  const v = engine.getValue(sid, r, c);
  return cellToScript(v, engine.sheetById(sid)?.getFormat(r, c), tz);
}
export function cellToScript(v, nf, tz) {
  if (v == null) return '';
  if (isError(v)) return v.type;
  if (v && v.__image) return v;                         // the API turns it into a CellImage
  if (v && v.__array) { const f = v.data?.[0]?.[0]; return cellToScript(f, nf, tz); }
  if (typeof v === 'number' && nf) {
    const spec = resolveSpec(nf);
    // 'sci' and 'plain' are presets, not patterns: isDatePattern() would see the s in "sci".
    if (spec === 'date' || spec === 'time' || spec === 'datetime' || (typeof spec === 'string' && spec !== 'sci' && spec !== 'plain' && isDatePattern(spec))) return serialToDate(v, tz);
  }
  return v;
}

/** What a script writes -> { raw, nf } for the cell. A Date becomes a serial
 *  with a date format, as Sheets does; everything else becomes the text a
 *  user would have typed. */
export function fromScriptValue(v, tz) {
  if (v == null) return { raw: '' };
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return { raw: '' };
    const s = dateToSerial(v, tz);
    const hasTime = Math.abs(s - Math.floor(s)) > 1e-9;
    return { raw: String(+s.toFixed(10)), nf: hasTime ? 'datetime' : 'date' };
  }
  if (typeof v === 'boolean') return { raw: v ? 'TRUE' : 'FALSE' };
  if (typeof v === 'number') return { raw: Number.isFinite(v) ? String(v) : '#NUM!' };
  if (typeof v === 'object') {
    if (typeof v.toString === 'function' && v.toString !== Object.prototype.toString) return { raw: String(v) };
    return { raw: JSON.stringify(v) };
  }
  return { raw: String(v) };
}

/* ---------- Utilities.formatDate: Java SimpleDateFormat patterns ---------- */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n, w) => { const s = String(Math.abs(n)); return (n < 0 ? '-' : '') + (s.length >= w ? s : '0'.repeat(w - s.length) + s); };

function dayOfYear(p) { return Math.round((Date.UTC(p.y, p.M - 1, p.d) - Date.UTC(p.y, 0, 1)) / DAY) + 1; }
function isoWeek(p) {
  const d = new Date(Date.UTC(p.y, p.M - 1, p.d));
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return { week: 1 + Math.round(((d - firstThu) / DAY - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7), year: d.getUTCFullYear() };
}
function zoneName(date, tz, long) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: intlZone(tz), timeZoneName: long ? 'long' : 'short' }).formatToParts(date).find((x) => x.type === 'timeZoneName');
    return p ? p.value : tz;
  } catch { return tz; }
}
function offsetText(min, style) {
  const sign = min < 0 ? '-' : '+'; const a = Math.abs(min); const hh = pad(Math.floor(a / 60), 2), mm = pad(a % 60, 2);
  if (style === 'X' && min === 0) return 'Z';
  if (style === 'X') return sign + hh;
  if (style === 'XX') return min === 0 ? 'Z' : sign + hh + mm;
  if (style === 'XXX') return min === 0 ? 'Z' : sign + hh + ':' + mm;
  return sign + hh + mm;                                     // Z
}

/** Format a Date like java.text.SimpleDateFormat, which is what
 *  Utilities.formatDate(date, timeZone, format) documents. */
export function formatDate(date, tz, pattern) {
  if (!(date instanceof Date) || isNaN(date.getTime())) throw new Error('Invalid argument: date');
  if (!isValidTimeZone(tz)) throw new Error('Invalid argument: timeZone');
  const p = wallParts(date, tz);
  const off = tzOffsetMinutes(date, tz);
  let out = '';
  const s = String(pattern);
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch === "'") {
      if (s[i + 1] === "'") { out += "'"; i += 2; continue; }
      // quoted literal: runs to the next lone quote; '' inside it is a quote
      let j = i + 1, lit = '';
      for (;;) {
        if (j >= s.length) throw new Error('Invalid argument: format (unterminated quote)');
        if (s[j] === "'") { if (s[j + 1] === "'") { lit += "'"; j += 2; continue; } break; }
        lit += s[j++];
      }
      out += lit; i = j + 1; continue;
    }
    if (!/[A-Za-z]/.test(ch)) { out += ch; i++; continue; }
    let j = i; while (s[j] === ch) j++;
    const n = j - i; i = j;
    switch (ch) {
      case 'G': out += p.y > 0 ? 'AD' : 'BC'; break;
      case 'y': case 'Y': { const y = ch === 'Y' ? isoWeek(p).year : p.y; out += n === 2 ? pad(((y % 100) + 100) % 100, 2) : pad(y, n); break; }
      case 'M': case 'L': out += n >= 4 ? MONTHS[p.M - 1] : n === 3 ? MONTHS[p.M - 1].slice(0, 3) : pad(p.M, n); break;
      case 'd': out += pad(p.d, n); break;
      case 'D': out += pad(dayOfYear(p), n); break;
      case 'w': out += pad(isoWeek(p).week, n); break;
      case 'E': out += n >= 4 ? DAYS[p.wd] : DAYS[p.wd].slice(0, 3); break;
      case 'u': out += pad(p.wd === 0 ? 7 : p.wd, n); break;
      case 'F': out += pad(Math.floor((p.d - 1) / 7) + 1, n); break;
      case 'a': out += p.H < 12 ? 'AM' : 'PM'; break;
      case 'H': out += pad(p.H, n); break;
      case 'k': out += pad(p.H === 0 ? 24 : p.H, n); break;
      case 'K': out += pad(p.H % 12, n); break;
      case 'h': out += pad(p.H % 12 === 0 ? 12 : p.H % 12, n); break;
      case 'm': out += pad(p.m, n); break;
      case 's': out += pad(p.s, n); break;
      case 'S': out += pad(p.S, Math.max(n, 3)).slice(0, Math.max(n, 3)); break;
      case 'z': out += zoneName(date, tz, n >= 4); break;
      case 'Z': out += offsetText(off, 'Z'); break;
      case 'X': out += offsetText(off, n === 1 ? 'X' : n === 2 ? 'XX' : 'XXX'); break;
      default: throw new Error('Invalid argument: format (illegal pattern character \'' + ch + '\')');
    }
  }
  return out;
}

/** Utilities.parseDate(date, timeZone, format): the inverse for the common letters. */
export function parseDate(text, tz, pattern) {
  const s = String(text); const pat = String(pattern);
  const f = { y: 1970, M: 1, d: 1, H: 0, m: 0, s: 0, S: 0, pm: null };
  let i = 0, k = 0;
  const num = (max) => { let j = i; while (j < s.length && j - i < max && /[0-9]/.test(s[j])) j++; if (j === i) throw new Error('Invalid argument: ' + text); const v = +s.slice(i, j); i = j; return v; };
  while (k < pat.length) {
    const ch = pat[k];
    if (ch === "'") { const j = pat.indexOf("'", k + 1); const lit = pat.slice(k + 1, j); if (!s.startsWith(lit, i)) throw new Error('Invalid argument: ' + text); i += lit.length; k = j + 1; continue; }
    if (!/[A-Za-z]/.test(ch)) { if (s[i] !== ch) throw new Error('Invalid argument: ' + text); i++; k++; continue; }
    let j = k; while (pat[j] === ch) j++; const n = j - k; k = j;
    const nextIsLetter = /[A-Za-z]/.test(pat[k] || '');
    const width = nextIsLetter ? n : 9;
    switch (ch) {
      case 'y': { const v = num(n === 2 ? 2 : Math.max(width, 4)); f.y = n === 2 ? 2000 + v : v; break; }
      case 'M': if (n >= 3) { const name = MONTHS.findIndex((x) => s.slice(i).toLowerCase().startsWith((n === 3 ? x.slice(0, 3) : x).toLowerCase())); if (name < 0) throw new Error('Invalid argument: ' + text); i += n === 3 ? 3 : MONTHS[name].length; f.M = name + 1; } else f.M = num(width); break;
      case 'd': f.d = num(width); break;
      case 'H': case 'k': f.H = num(width) % 24; break;
      case 'h': case 'K': f.H = num(width) % 12; break;
      case 'm': f.m = num(width); break;
      case 's': f.s = num(width); break;
      case 'S': f.S = num(width); break;
      case 'a': { const t = s.slice(i, i + 2).toUpperCase(); if (t !== 'AM' && t !== 'PM') throw new Error('Invalid argument: ' + text); f.pm = t === 'PM'; i += 2; break; }
      case 'E': { const name = DAYS.findIndex((x) => s.slice(i).toLowerCase().startsWith((n >= 4 ? x : x.slice(0, 3)).toLowerCase())); if (name < 0) throw new Error('Invalid argument: ' + text); i += n >= 4 ? DAYS[name].length : 3; break; }
      default: throw new Error('Invalid argument: format');
    }
  }
  if (f.pm === true && f.H < 12) f.H += 12;
  const wall = Date.UTC(f.y, f.M - 1, f.d, f.H, f.m, f.s, f.S);
  let utc = wall - tzOffsetMinutes(new Date(wall), tz) * 60000;
  utc = wall - tzOffsetMinutes(new Date(utc), tz) * 60000;
  return new Date(utc);
}
