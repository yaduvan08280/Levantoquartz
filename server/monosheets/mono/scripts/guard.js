// ============================================================
//  Mono Scripts — time limits that actually stop a script
//  ------------------------------------------------------------
//  JavaScript on the page's main thread cannot be interrupted from outside:
//  a `while (true) {}` in a custom function used to freeze the workbook on
//  every open, because custom functions run inside the recalculation that
//  opening triggers. (Measured: a 3-second custom function held opening for
//  exactly 3,000 ms.)
//
//  So the deadline is checked from INSIDE the user's code. Before compiling,
//  the source is rewritten at the token level - not parsed - so every loop
//  and every function body calls the checker:
//
//    while (c)            ->  while (__mono_t() && (c))
//    do { } while (c)     ->  (same rewrite on the trailing while)
//    for (a; b; c)        ->  for (a; __mono_t() && (b); c)      (empty b -> __mono_t())
//    for (x of it)        ->  for (x of __mono_it(it))           (an infinite generator ticks)
//    function f() { ... } ->  function f() {__mono_t(); ... }   (also methods, getters, arrows)
//
//  A loop can't spin and a recursion can't grind without passing a check.
//  for-in is left alone: it walks a finite key list.
//
//  Line numbers are preserved (nothing inserts a newline), so an error's
//  line points at the user's own source.
//
//  `import` is rejected outright. It is syntax, not a name, so it can't be
//  shadowed like `fetch` - and `import('data:...')` would load code outside
//  every guard. Apps Script has no modules either.
// ============================================================

export class ScriptTimeout extends Error {
  constructor(limitMs) {
    super('Exceeded maximum execution time (' + fmtLimit(limitMs) + ')');
    this.name = 'ScriptTimeout';
    this.timedOut = true;
  }
}
function fmtLimit(ms) { return ms >= 60000 && ms % 60000 === 0 ? (ms / 60000) + ' min' : (ms / 1000) + ' s'; }

const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
const isIdStart = (ch) => /[A-Za-z_$\u00C0-\uFFFF]/.test(ch);
const isIdPart = (ch) => /[A-Za-z0-9_$\u00C0-\uFFFF]/.test(ch);

/** Tokenize just enough to tell code from strings, comments, regexes and
 *  templates. Returns tokens { t: 'id'|'num'|'str'|'tpl'|'re'|'p', v, s, e }. */
export function tokenize(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  const prevSig = () => out.length ? out[out.length - 1] : null;
  const regexAllowed = () => {
    const p = prevSig();
    if (!p) return true;
    if (p.t === 'num' || p.t === 'str' || p.t === 'tpl' || p.t === 're') return false;
    if (p.t === 'id') return KEYWORDS_BEFORE_REGEX.has(p.v);
    // `i++ / 2`: after ++ or -- a slash can only divide. (Punctuation is one
    // character a token, so ++ is two adjacent '+'.) Without this, valid code
    // was refused as an "Unterminated regular expression".
    if ((p.v === '+' || p.v === '-') && out.length > 1) { const q = out[out.length - 2]; if (q.t === 'p' && q.v === p.v && q.e === p.s) return false; }
    return !(p.v === ')' || p.v === ']' || p.v === '}');
  };
  // Skip a template literal starting at the backtick at `j`; returns index after the closing backtick.
  const skipTemplate = (j) => {
    j++;
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '`') return j + 1;
      if (ch === '$' && src[j + 1] === '{') { j = skipBraced(j + 2); continue; }
      j++;
    }
    throw new SyntaxError('Unterminated template literal');
  };
  // Skip code inside ${ ... } up to and including the matching '}'.
  const skipBraced = (j) => {
    let depth = 1;
    while (j < n) {
      const ch = src[j];
      if (ch === '"' || ch === "'") { j = skipString(j); continue; }
      if (ch === '`') { j = skipTemplate(j); continue; }
      if (ch === '/' && src[j + 1] === '/') { while (j < n && src[j] !== '\n') j++; continue; }
      if (ch === '/' && src[j + 1] === '*') { const k = src.indexOf('*/', j + 2); j = k < 0 ? n : k + 2; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) return j + 1; }
      j++;
    }
    throw new SyntaxError('Unterminated template expression');
  };
  const skipString = (j) => {
    const q = src[j]; j++;
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === q) return j + 1;
      if (ch === '\n') throw new SyntaxError('Unterminated string');
      j++;
    }
    throw new SyntaxError('Unterminated string');
  };
  const skipRegex = (j) => {
    j++; let cls = false;
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') { j += 2; continue; }
      if (ch === '\n') throw new SyntaxError('Unterminated regular expression');
      if (cls) { if (ch === ']') cls = false; }
      else if (ch === '[') cls = true;
      else if (ch === '/') { j++; while (j < n && isIdPart(src[j])) j++; return j; }
      j++;
    }
    throw new SyntaxError('Unterminated regular expression');
  };
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff') { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (ch === '/' && src[i + 1] === '*') { const k = src.indexOf('*/', i + 2); if (k < 0) throw new SyntaxError('Unterminated comment'); i = k + 2; continue; }
    const s = i;
    if (ch === '"' || ch === "'") { i = skipString(i); out.push({ t: 'str', v: src.slice(s, i), s, e: i }); continue; }
    if (ch === '`') { i = skipTemplate(i); out.push({ t: 'tpl', v: src.slice(s, i), s, e: i }); continue; }
    if (ch === '/' && regexAllowed()) { i = skipRegex(i); out.push({ t: 're', v: src.slice(s, i), s, e: i }); continue; }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      i++; while (i < n && /[0-9A-Za-z_.]/.test(src[i])) { if ((src[i] === 'e' || src[i] === 'E') && (src[i + 1] === '+' || src[i + 1] === '-')) i++; i++; }
      out.push({ t: 'num', v: src.slice(s, i), s, e: i }); continue;
    }
    if (isIdStart(ch) || ch === '\\' || ch === '#') {
      i++; while (i < n && (isIdPart(src[i]) || src[i] === '\\')) i++;
      out.push({ t: 'id', v: src.slice(s, i), s, e: i }); continue;
    }
    // punctuation: the multi-char ones that matter here are => ?. ... and the rest are single
    if (src.startsWith('=>', i)) { i += 2; out.push({ t: 'p', v: '=>', s, e: i }); continue; }
    if (src.startsWith('...', i)) { i += 3; out.push({ t: 'p', v: '...', s, e: i }); continue; }
    if (src.startsWith('?.', i) && !/[0-9]/.test(src[i + 2] || '')) { i += 2; out.push({ t: 'p', v: '?.', s, e: i }); continue; }
    i++; out.push({ t: 'p', v: ch, s, e: i });
  }
  return out;
}

/** Rewrite `src` so loops and function bodies check the deadline.
 *  Throws SyntaxError for unbalanced brackets or `import`/`export`. */
export function instrument(src) {
  const tk = tokenize(src);
  // match brackets
  const match = new Array(tk.length).fill(-1);
  const stack = [];
  const open = { '(': ')', '[': ']', '{': '}' };
  for (let k = 0; k < tk.length; k++) {
    const t = tk[k];
    if (t.t === 'id' && (t.v === 'import' || t.v === 'export')) {
      const prev = tk[k - 1], next = tk[k + 1];
      const isKey = next && next.t === 'p' && next.v === ':';      // { import: 1 }
      if (!isKey && !(prev && prev.t === 'p' && (prev.v === '.' || prev.v === '?.'))) {
        const line = src.slice(0, t.s).split('\n').length;
        const e = new SyntaxError('"' + t.v + '" is not supported in Mono Scripts (line ' + line + '). Put shared code in another script file instead: all files share one scope.');
        e.lineNumber = line; throw e;
      }
    }
    if (t.t !== 'p') continue;
    if (open[t.v]) stack.push(k);
    else if (t.v === ')' || t.v === ']' || t.v === '}') {
      const o = stack.pop();
      if (o === undefined || open[tk[o].v] !== t.v) {
        const line = src.slice(0, t.s).split('\n').length;
        const e = new SyntaxError('Unexpected "' + t.v + '" (line ' + line + ')'); e.lineNumber = line; throw e;
      }
      match[o] = k; match[k] = o;
    }
  }
  if (stack.length) {
    const t = tk[stack[stack.length - 1]];
    const line = src.slice(0, t.s).split('\n').length;
    const e = new SyntaxError('Unclosed "' + t.v + '" (line ' + line + ')'); e.lineNumber = line; throw e;
  }

  const ins = []; // { at, text, order }
  const add = (at, text, order = 0) => ins.push({ at, text, order });
  for (let k = 0; k < tk.length; k++) {
    const t = tk[k];
    const prev = tk[k - 1];
    const isMember = prev && prev.t === 'p' && (prev.v === '.' || prev.v === '?.');
    if (t.t === 'id' && t.v === 'while' && !isMember) {
      const p = tk[k + 1];
      if (!p || p.v !== '(' || match[k + 1] < 0) continue;
      // `{ while() { } }` and `get while() { }` are a METHOD named while, which
      // is legal. A loop can have neither empty brackets nor one of these
      // words in front of it, so those cases are left exactly as written.
      const close = match[k + 1], after = tk[close + 1];
      const named = prev && ((prev.t === 'p' && (prev.v === ',' || prev.v === '*')) || (prev.t === 'id' && (prev.v === 'get' || prev.v === 'set' || prev.v === 'static' || prev.v === 'async')));
      if (after && after.v === '{' && (close === k + 2 || named)) continue;
      add(p.e, '__mono_t()&&(', 1); add(tk[close].s, ')', 0);
    } else if (t.t === 'id' && t.v === 'for' && !isMember) {
      let p = k + 1;
      if (tk[p] && tk[p].t === 'id' && tk[p].v === 'await') p++;
      if (!tk[p] || tk[p].v !== '(' || match[p] < 0) continue;
      const close = match[p];
      // top-level semicolons and of/in inside the header
      const semis = []; let ofAt = -1;
      for (let q = p + 1; q < close; q++) {
        const u = tk[q];
        if (u.t === 'p' && (u.v === '(' || u.v === '[' || u.v === '{')) { q = match[q]; continue; }
        if (u.t === 'p' && u.v === ';') semis.push(q);
        if (u.t === 'id' && u.v === 'of' && ofAt < 0 && semis.length === 0) ofAt = q;
      }
      if (semis.length === 2) {
        const a = semis[0], b = semis[1];
        if (b === a + 1) add(tk[a].e, '__mono_t()', 0);
        else { add(tk[a].e, '__mono_t()&&(', 1); add(tk[b].s, ')', 0); }
      } else if (ofAt > 0) {
        add(tk[ofAt].e, ' __mono_it(', 1); add(tk[close].s, ')', 0);
      }
    } else if (t.t === 'p' && t.v === '{') {
      if (!prev) continue;
      let body = false;
      if (prev.t === 'p' && prev.v === '=>') body = true;
      else if (prev.t === 'p' && prev.v === ')' && match[k - 1] >= 0) {
        const o = match[k - 1];
        const before = tk[o - 1];
        if (!before) body = false;
        else if (before.t === 'id') body = !CONTROL.has(before.v);
        else if (before.t === 'p' && (before.v === ']' || before.v === '*')) body = true;    // [computed]() {}  *gen() {}
        else body = false;
      }
      if (body) add(t.e, '__mono_t();', 0);
    }
  }
  if (!ins.length) return src;
  ins.sort((x, y) => (y.at - x.at) || (y.order - x.order));
  let out = src;
  for (const x of ins) out = out.slice(0, x.at) + x.text + out.slice(x.at);
  return out;
}

/** A deadline the instrumented code calls into. Checking the clock costs
 *  ~30 ns; doing it once every 256 ticks keeps tight loops tight. */
export function makeClock() {
  const clock = {
    deadline: Infinity, limitMs: 0, ticks: 0,
    arm(ms) { this.limitMs = ms; this.deadline = ms === Infinity ? Infinity : Date.now() + ms; this.ticks = 0; },
    disarm() { this.deadline = Infinity; },
  };
  clock.tick = () => {
    if ((++clock.ticks & 255) === 0 && Date.now() >= clock.deadline) throw new ScriptTimeout(clock.limitMs);
    return true;
  };
  clock.iter = function* (it) {
    for (const v of it) { if ((++clock.ticks & 255) === 0 && Date.now() >= clock.deadline) throw new ScriptTimeout(clock.limitMs); yield v; }
  };
  return clock;
}
