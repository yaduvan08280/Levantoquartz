// ============================================================
//  Mono Scripts — HtmlService templates (scriptlets)
//  ------------------------------------------------------------
//    <? code ?>     standard scriptlet: runs, prints nothing
//    <?= expr ?>    printing scriptlet: output is escaped for where it lands
//    <?!= expr ?>   force-printing scriptlet: output inserted as-is
//
//  Compiled the way Apps Script documents (guides/html/templates,
//  "Walk through evaluated code"): an `output` object where
//  `output._ = x` appends raw and `output._$ = x` appends escaped, one line
//  of generated code per template line so errors keep their line numbers.
//  getCode() returns that code.
// ============================================================

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Escape a printed value for the context it lands in. */
export function escapeFor(ctx, v) {
  if (ctx === 'script') {
    if (v == null) return 'null';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    // JSON keeps it a valid JS literal; </ is broken up so it can't end the tag.
    return JSON.stringify(v).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  }
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ESC[c]);
}

export function compileTemplate(src) {
  const s = String(src);
  const lines = ['var output = __mono_tpl.init();'];
  const withComments = [];
  let i = 0; let cur = '';
  const pushText = (t) => {
    if (!t) return;
    // one generated statement per source line keeps line numbers aligned
    const parts = t.split('\n');
    parts.forEach((p, k) => {
      const txt = k < parts.length - 1 ? p + '\n' : p;
      if (txt) cur += 'output._ = ' + JSON.stringify(txt) + ';';
      if (k < parts.length - 1) { lines.push(cur); cur = ''; }
    });
  };
  while (i < s.length) {
    const open = s.indexOf('<?', i);
    if (open < 0) { pushText(s.slice(i)); break; }
    pushText(s.slice(i, open));
    const close = s.indexOf('?>', open + 2);
    if (close < 0) throw new SyntaxError('Unterminated scriptlet (missing ?>)');
    let body = s.slice(open + 2, close);
    let kind = 'code';
    if (body.startsWith('!=')) { kind = 'raw'; body = body.slice(2); } else if (body.startsWith('=')) { kind = 'print'; body = body.slice(1); }
    const bodyLines = body.split('\n');
    if (kind === 'code') { bodyLines.forEach((b, k) => { cur += b; if (k < bodyLines.length - 1) { lines.push(cur); cur = ''; } }); }
    else {
      // only the FIRST statement prints, as documented
      const first = firstStatement(body);
      const rest = body.slice(first.length);
      const stmt = (kind === 'print' ? 'output._$ = (' : 'output._ = (') + first.trim() + ');' + rest.replace(/\n/g, ' ');
      cur += stmt;
      for (let k = 1; k < bodyLines.length; k++) { lines.push(cur); cur = ''; }
    }
    withComments.push({ src: s.slice(open, close + 2) });
    i = close + 2;
  }
  lines.push(cur);
  lines.push('return output.$out;');
  const code = lines.join('\n');
  const codeWithComments = code.split('\n').map((l, k) => l + '  // ' + (s.split('\n')[k - 1] ?? '')).join('\n');
  return { code, codeWithComments };
}

function firstStatement(body) {
  let depth = 0, q = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ';' && depth === 0) return body.slice(0, i);
  }
  return body;
}

/** The `output` object templates write into; tracks whether it is inside <script>. */
export function templateOutput() {
  let html = '';
  const ctx = () => { const lo = html.toLowerCase(); const o = lo.lastIndexOf('<script'); const c = lo.lastIndexOf('</script'); return o > c ? 'script' : 'html'; };
  return {
    set _(v) { html += v == null ? '' : String(v); },
    set _$(v) { html += escapeFor(ctx(), v); },
    append(v) { html += v == null ? '' : String(v); return this; },
    appendUntrusted(v) { html += escapeFor(ctx(), v); return this; },
    get $out() { return html; },
  };
}
