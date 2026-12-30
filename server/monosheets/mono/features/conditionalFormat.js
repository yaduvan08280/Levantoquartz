// ============================================================
//  Mono Sheets — conditional formatting evaluator (Phase 3, pure)
//  Rule = { range:{r1,c1,r2,c2}, cond:{op,v1,v2}, style:{bg?,fg?,bold?} }
// ============================================================
const numOf = (v) => (typeof v === 'number' ? v : Number(String(v).replace(/[,%\s₹$€£]/g, '')));
function looseEq(a, b) { if (typeof a === 'number') return a === numOf(b); return String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase(); }

/** RelativeDate names (Apps Script) -> a serial, from today in local time. */
const EPOCH = Date.UTC(1899, 11, 30);
export function relativeSerial(name, now = new Date()) {
  const today = Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - EPOCH) / 86400000);
  switch (String(name)) {
    case 'TODAY': return today; case 'TOMORROW': return today + 1; case 'YESTERDAY': return today - 1;
    case 'PAST_WEEK': return today - 7; case 'PAST_MONTH': { const d = new Date(now); d.setMonth(d.getMonth() - 1); return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - EPOCH) / 86400000); }
    case 'PAST_YEAR': { const d = new Date(now); d.setFullYear(d.getFullYear() - 1); return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - EPOCH) / 86400000); }
    default: return Number(name);
  }
}

export function ruleMatches(value, cond) {
  if (value && value.__error) return false;
  const { op } = cond; let { v1, v2 } = cond;
  if (op === 'dateBefore' || op === 'dateAfter' || op === 'dateEq') v1 = relativeSerial(v1);
  const n = numOf(value);
  switch (op) {
    case 'empty': return value == null || value === '';
    case 'notEmpty': return !(value == null || value === '');
    case 'eq': return looseEq(value, v1);
    case 'ne': return !looseEq(value, v1);
    case 'gt': return !Number.isNaN(n) && n > Number(v1);
    case 'gte': return !Number.isNaN(n) && n >= Number(v1);
    case 'lt': return !Number.isNaN(n) && n < Number(v1);
    case 'lte': return !Number.isNaN(n) && n <= Number(v1);
    case 'between': return !Number.isNaN(n) && n >= Number(v1) && n <= Number(v2);
    case 'notBetween': return !Number.isNaN(n) && (n < Number(v1) || n > Number(v2));
    case 'contains': return String(value ?? '').toLowerCase().includes(String(v1).toLowerCase());
    case 'notContains': return !String(value ?? '').toLowerCase().includes(String(v1).toLowerCase());
    case 'startsWith': return String(value ?? '').toLowerCase().startsWith(String(v1).toLowerCase());
    case 'endsWith': return String(value ?? '').toLowerCase().endsWith(String(v1).toLowerCase());
    // dates are serials; v1 is a serial or a relative date resolved by the caller
    case 'dateBefore': return typeof value === 'number' && Math.floor(value) < Number(v1);
    case 'dateAfter': return typeof value === 'number' && Math.floor(value) > Number(v1);
    case 'dateEq': return typeof value === 'number' && Math.floor(value) === Number(v1);
    default: return false;
  }
}
const inRange = (rg, r, c) => r >= rg.r1 && r <= rg.r2 && c >= rg.c1 && c <= rg.c2;

/** `evalAt(formula, r, c, rule)` evaluates a custom-formula rule (op
 *  'formula', v1 = formula written for the range's top-left cell); the grid
 *  passes an engine-backed one. Without it such rules never match. */
export function cfStyleFor(value, rules, r, c, evalAt) {
  if (!rules || !rules.length) return null;
  for (const rule of rules) {
    // A rule with no range or no condition cannot be evaluated. It is kept on
    // the sheet (so it survives a round trip) but skipped here. This used to
    // dereference rule.range blindly, and one imported rule took down the
    // ENTIRE grid render - the app came up blank.
    if (!rule || !rule.range || !rule.cond) continue;
    if (rule.type === 'scale' || rule.type === 'databar' || rule.type === 'gradient') continue;
    try {
      if (!inRange(rule.range, r, c)) continue;
      if (rule.cond.op === 'formula') {
        if (!evalAt) continue;
        const v = evalAt(rule.cond.v1, r, c, rule);
        if (v === true || (typeof v === 'number' && v !== 0) || (typeof v === 'string' && /^true$/i.test(v))) return rule.style || null;
        continue;
      }
      if (ruleMatches(value, rule.cond)) return rule.style || null;
    } catch { /* never let one bad rule stop the sheet from rendering */ }
  }
  return null;
}

/* ---------- normalising imported rules ----------
   The UI writes { range, cond, style }. Importers write the range flat and
   describe the condition in their source's own vocabulary:
     xlsx    { r1,c1,r2,c2, type:'cellIs', op:'greaterThan', formula:['5'] }
     Google  { r1,c1,r2,c2, type:'NUMBER_GREATER', values:['5'] }
   Left as-is those rules have no `.range` and no `.cond`, which is what
   crashed the grid. This maps them onto the one shape everything else
   expects, so imported conditional formatting actually WORKS rather than
   merely stopping being fatal. */
const XLSX_OPS = {
  greaterThan: 'gt', greaterThanOrEqual: 'gte',
  lessThan: 'lt', lessThanOrEqual: 'lte',
  equal: 'eq', notEqual: 'ne', between: 'between',
  containsText: 'contains', beginsWith: 'startsWith',
};
const XLSX_TYPES = {
  containsText: 'contains', beginsWith: 'startsWith',
  containsBlanks: 'empty', notContainsBlanks: 'notEmpty',
};
const SHEETS_TYPES = {
  NUMBER_GREATER: 'gt', NUMBER_GREATER_THAN_EQ: 'gte',
  NUMBER_LESS: 'lt', NUMBER_LESS_THAN_EQ: 'lte',
  NUMBER_EQ: 'eq', NUMBER_NOT_EQ: 'ne', NUMBER_BETWEEN: 'between',
  TEXT_CONTAINS: 'contains', TEXT_STARTS_WITH: 'startsWith', TEXT_EQ: 'eq',
  BLANK: 'empty', NOT_BLANK: 'notEmpty',
};

// Every op ruleMatches/cfStyleFor understands. A rule whose op is not here
// loses its condition on load, so a new op MUST be added here too
// (tests/scriptApi.test.js round-trips each one through a save).
export const VALID_OPS = new Set(['empty', 'notEmpty', 'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'notBetween', 'contains', 'notContains', 'startsWith', 'endsWith', 'dateBefore', 'dateAfter', 'dateEq', 'formula']);

export function normalizeRule(rule) {
  if (!rule || typeof rule !== 'object') return null;

  let range = rule.range;
  if (!range || range.r1 == null) {
    if (rule.r1 == null || rule.c1 == null) return null;      // cannot be placed anywhere
    range = { r1: rule.r1, c1: rule.c1, r2: rule.r2 ?? rule.r1, c2: rule.c2 ?? rule.c1 };
  }

  let cond = rule.cond && VALID_OPS.has(rule.cond.op) ? rule.cond : null;
  if (!cond) {
    const op = XLSX_OPS[rule.op] || XLSX_TYPES[rule.type] || SHEETS_TYPES[rule.type] || null;
    if (op) {
      const vals = Array.isArray(rule.values) ? rule.values
        : (Array.isArray(rule.formula) ? rule.formula : []);
      cond = { op, v1: vals[0] ?? '', v2: vals[1] ?? '' };
    }
  }

  const out = { ...rule, range };
  delete out.r1; delete out.c1; delete out.r2; delete out.c2;
  if (cond) out.cond = cond; else delete out.cond;   // unevaluatable: kept, skipped at render
  return out;
}

export function normalizeRules(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const rule of list) { const n = normalizeRule(rule); if (n) out.push(n); }
  return out;
}

/* ---------- filter criteria (Data -> Filter, and scripts' FilterCriteria) ----------
 * spec = { hidden?: string[], visible?: string[], criteria?: BooleanCriteria name,
 *          args?: any[], visibleBg?: '#rrggbb', visibleFg?: '#rrggbb' }
 * Values lists compare the displayed text, as the filter menu shows it. */
export const CRITERIA_OPS = {
  CELL_EMPTY: 'empty', CELL_NOT_EMPTY: 'notEmpty',
  NUMBER_GREATER_THAN: 'gt', NUMBER_GREATER_THAN_OR_EQUAL_TO: 'gte', NUMBER_LESS_THAN: 'lt', NUMBER_LESS_THAN_OR_EQUAL_TO: 'lte',
  NUMBER_EQUAL_TO: 'eq', NUMBER_NOT_EQUAL_TO: 'ne', NUMBER_BETWEEN: 'between', NUMBER_NOT_BETWEEN: 'notBetween',
  TEXT_CONTAINS: 'contains', TEXT_DOES_NOT_CONTAIN: 'notContains', TEXT_STARTS_WITH: 'startsWith', TEXT_ENDS_WITH: 'endsWith',
  TEXT_EQUAL_TO: 'eq', TEXT_NOT_EQUAL_TO: 'ne', DATE_BEFORE: 'dateBefore', DATE_AFTER: 'dateAfter', DATE_EQUAL_TO: 'dateEq',
  CUSTOM_FORMULA: 'formula',
};
const lc = (x) => String(x ?? '').toLowerCase();
/** A date held as text -> its day serial, so date conditions work on columns a
 *  form filled in as text. ISO (2026-12-23) or day-first d/m/y (23/12/2026,
 *  how this app's forms write dates), with any time after it ignored. */
export function textDay(s) {
  const m = /^\s*(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4}))(?!\d)/.exec(s);
  if (!m) return null;
  const y = +(m[1] || m[6]), mo = +(m[2] || m[5]), d = +(m[3] || m[4]);
  const t = Date.UTC(y, mo - 1, d), b = new Date(t);
  return b.getUTCMonth() === mo - 1 && b.getUTCDate() === d ? Math.round((t - EPOCH) / 86400000) : null;
}
export function filterPasses(spec, value, display, evalAt, style) {
  if (!spec) return true;
  if (spec.hidden && spec.hidden.length && spec.hidden.includes(display)) return false;
  if (spec.visible && spec.visible.length && !spec.visible.includes(display)) return false;
  if (spec.visibleBg && lc((style && style.bg) || '#ffffff') !== lc(spec.visibleBg)) return false;
  if (spec.visibleFg && lc((style && (style.fg || style.fc)) || '#000000') !== lc(spec.visibleFg)) return false;
  const name = spec.criteria; if (!name) return true;
  const args = spec.args || [];
  if (typeof value === 'string' && name.startsWith('DATE_')) { const d = textDay(value); if (d != null) value = d; }
  const day = (v) => (typeof v === 'number' ? Math.floor(v) : NaN);
  switch (name) {
    case 'NUMBER_EQ_ANY': return args.some((a) => numOf(value) === Number(a));
    case 'NUMBER_NOT_EQ_ANY': return !args.some((a) => numOf(value) === Number(a));
    case 'TEXT_EQ_ANY': return args.some((a) => lc(display) === lc(a));
    case 'TEXT_NOT_EQ_ANY': return !args.some((a) => lc(display) === lc(a));
    case 'DATE_EQ_ANY': return args.some((a) => day(value) === relativeSerial(a));
    case 'DATE_NOT_EQ_ANY': return !args.some((a) => day(value) === relativeSerial(a));
    case 'DATE_NOT_EQUAL_TO': return day(value) !== relativeSerial(args[0]);
    case 'CUSTOM_FORMULA': { if (!evalAt) return true; const v = evalAt(args[0]); return v === true || (typeof v === 'number' && v !== 0) || /^true$/i.test(String(v)); }
    default: {
      const op = CRITERIA_OPS[name]; if (!op) return true;     // unknown criteria never hide data
      return ruleMatches(value, { op, v1: args[0], v2: args[1] });
    }
  }
}

/* ---------- alternating colours (Format -> Alternating colors) ----------
 * banding = { range, dir?: 'col', header?, first, second, footer? }. Returns
 * the fill for (r, c) from the first banding that covers it, or null. */
export function bandFill(bandings, r, c) {
  for (const b of bandings) {
    const g = b && b.range; if (!g || r < g.r1 || r > g.r2 || c < g.c1 || c > g.c2) continue;
    const col = b.dir === 'col';
    const i = col ? c : r, lo = col ? g.c1 : g.r1, hi = col ? g.c2 : g.r2;
    if (b.header && i === lo) return b.header;
    if (b.footer && i === hi) return b.footer;
    return ((i - lo - (b.header ? 1 : 0)) % 2 === 0 ? b.first : b.second) || null;
  }
  return null;
}
