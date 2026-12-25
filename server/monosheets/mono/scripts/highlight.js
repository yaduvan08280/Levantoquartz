// ============================================================
//  Mono Scripts — syntax colouring for the editor
//  ------------------------------------------------------------
//  Must never throw: it runs on every keystroke over half-typed code, so
//  an unterminated string or comment just colours to the end.
// ============================================================
const KW = new Set('break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new of return super switch this throw try typeof var void while with yield async await static get set null undefined true false'.split(' '));
const API = /^(SpreadsheetApp|Logger|console|Utilities|PropertiesService|CacheService|LockService|ScriptApp|HtmlService|Session|UrlFetchApp|ContentService|Browser|MimeType)$/;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function highlight(src) {
  const s = String(src); let out = ''; let i = 0;
  const span = (cls, t) => { out += '<span class="' + cls + '">' + esc(t) + '</span>'; };
  while (i < s.length) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '/') { let j = s.indexOf('\n', i); if (j < 0) j = s.length; span('c', s.slice(i, j)); i = j; continue; }
    if (ch === '/' && s[i + 1] === '*') { let j = s.indexOf('*/', i + 2); j = j < 0 ? s.length : j + 2; span('c', s.slice(i, j)); i = j; continue; }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1; while (j < s.length && s[j] !== ch && !(ch !== '`' && s[j] === '\n')) { if (s[j] === '\\') j++; j++; }
      j = Math.min(s.length, j + 1); span('s', s.slice(i, j)); i = j; continue;
    }
    if (/[0-9]/.test(ch)) { let j = i + 1; while (j < s.length && /[0-9a-fA-FxXeE._]/.test(s[j])) j++; span('n', s.slice(i, j)); i = j; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1; while (j < s.length && /[\w$]/.test(s[j])) j++;
      const w = s.slice(i, j);
      if (KW.has(w)) span('k', w); else if (API.test(w)) span('a', w); else if (s[j] === '(') span('f', w); else out += esc(w);
      i = j; continue;
    }
    out += esc(ch); i++;
  }
  return out;
}
