// ============================================================
//  Mono Scripts — moving projects in and out
//  ------------------------------------------------------------
//  importProject: .gs/.js/.html files, appsscript.json, or a .zip of a
//  clasp folder. exportProjectZip: the same layout back out (store-only
//  zip, readable by every unzip tool and by clasp).
//  compatibilityReport: every Apps Script call in the code, checked
//  against the 6,720-method reference index - supported now, planned
//  (with the phase), needs a Google connection, or not planned.
//  parseJsDoc: /** ... */ blocks for custom-function help in cells.
// ============================================================
import { API_INDEX } from './apiIndex.generated.js';
import { isScriptFile } from './runtime.js';
import { crc32 } from './crc32.js';
import { deflateRaw, inflateRaw } from './inflate.js';

/* ---------- zip (store + inflate via DecompressionStream) ---------- */
export { crc32 };

/** A store-only zip of { name: string|Uint8Array }. */
export function makeZip(entries, { deflate = false } = {}) {
  const enc = new TextEncoder(); const parts = []; const central = []; let offset = 0;
  for (const [name, data] of Object.entries(entries)) {
    const nameB = enc.encode(name); const plain = typeof data === 'string' ? enc.encode(data) : data; const crc = crc32(plain);
    const packed = deflate ? deflateRaw(plain) : null; const useDeflate = !!(packed && packed.length < plain.length);
    const body = useDeflate ? packed : plain;
    const local = new Uint8Array(30 + nameB.length); const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0x0800, true); dv.setUint16(8, useDeflate ? 8 : 0, true);
    dv.setUint32(14, crc, true); dv.setUint32(18, body.length, true); dv.setUint32(22, plain.length, true); dv.setUint16(26, nameB.length, true);
    local.set(nameB, 30); parts.push(local, body);
    const cen = new Uint8Array(46 + nameB.length); const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, useDeflate ? 8 : 0, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, body.length, true); cv.setUint32(24, plain.length, true); cv.setUint16(28, nameB.length, true); cv.setUint32(42, offset, true);
    cen.set(nameB, 46); central.push(cen);
    offset += local.length + body.length;
  }
  const cenSize = central.reduce((a, b) => a + b.length, 0);
  const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true); ev.setUint32(12, cenSize, true); ev.setUint32(16, offset, true);
  const all = new Uint8Array(offset + cenSize + 22); let p = 0;
  for (const b of [...parts, ...central, end]) { all.set(b, p); p += b.length; }
  return all;
}
/** Entries of a zip: [{ name, data: Uint8Array }]. Handles stored and deflated entries. */
export function readZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1; for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip file');
  const count = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true); const out = [];
  for (let k = 0; k < count; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip file');
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), loc = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    const lnlen = dv.getUint16(loc + 26, true), lxlen = dv.getUint16(loc + 28, true);
    const raw = bytes.subarray(loc + 30 + lnlen + lxlen, loc + 30 + lnlen + lxlen + csize);
    let data;
    if (method === 0) data = raw.slice();
    else if (method === 8) data = inflateRaw(raw);
    else throw new Error('Unsupported zip compression in ' + name);
    out.push({ name, data });
  }
  return out;
}

/* ---------- import / export ---------- */
/** files: [{ name, data: Uint8Array|string }] -> { files: [{name, source}], manifest, warnings } */
export async function importProject(files) {
  const flat = [];
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) { for (const e of readZip(f.data)) flat.push(e); }
    else flat.push(f);
  }
  const dec = new TextDecoder(); const out = []; let manifest = null; const warnings = [];
  for (const f of flat) {
    const base = f.name.split('/').pop();
    if (!base || base.startsWith('.')) continue;
    const text = typeof f.data === 'string' ? f.data : dec.decode(f.data);
    if (/^appsscript\.json$/i.test(base)) { try { manifest = JSON.parse(text); } catch { warnings.push('appsscript.json is not valid JSON'); } continue; }
    if (/^mono\.json$/i.test(base)) continue;
    if (/\.(gs|js)$/i.test(base)) out.push({ name: base.replace(/\.js$/i, '.gs'), source: text });
    else if (/\.ts$/i.test(base)) out.push({ name: base, source: text });          // TypeScript: compiled on save
    else if (/\.html?$/i.test(base)) out.push({ name: base.replace(/\.htm$/i, '.html'), source: text });
    else warnings.push(base + ' was skipped (not a script, page or manifest).');
  }
  return { files: out, manifest, warnings };
}
export function manifestFor(wb) {
  const s = wb.scripts || {};
  const m = { timeZone: s.timeZone || 'Etc/UTC', dependencies: {}, exceptionLogging: 'STACKDRIVER', runtimeVersion: 'V8' };
  if (s.macros && s.macros.length) m.sheets = { macros: s.macros.map((x) => ({ menuName: x.name, functionName: x.fn, ...(x.shortcut ? { defaultShortcut: x.shortcut } : {}) })) };
  if (s.urlAllowlist && s.urlAllowlist.length) m.urlFetchWhitelist = s.urlAllowlist.slice();
  return m;
}
export function exportProjectZip(wb) {
  const entries = {};
  for (const f of (wb.scripts && wb.scripts.files) || []) entries[f.name] = f.source || '';
  entries['appsscript.json'] = JSON.stringify(manifestFor(wb), null, 2) + '\n';
  return makeZip(entries);
}

/* ---------- compatibility report ---------- */
const JS_BUILTINS = (() => {
  const s = new Set();
  for (const o of [Array.prototype, String.prototype, Number.prototype, Date.prototype, Object.prototype, Map.prototype, Set.prototype, Promise.prototype, RegExp.prototype, Function.prototype, Math, JSON, Object, Array, Number, String, Date, Promise]) for (const k of Object.getOwnPropertyNames(o)) s.add(k);
  return s;
})();
const GOOGLE_ONLY = new Set(['GmailApp', 'DriveApp', 'CalendarApp', 'DocumentApp', 'SlidesApp', 'FormApp', 'Maps', 'LanguageApp', 'ContactsApp', 'GroupsApp', 'CardService', 'DataStudioApp', 'ConferenceDataService', 'AddOnsResponseService', 'MailApp', 'Jdbc', 'Charts', 'XmlService', 'LinearOptimizationService', 'BigQuery', 'Drive', 'Sheets', 'Calendar', 'Gmail', 'People', 'AdminDirectory', 'YouTube', 'Tasks', 'Analytics']);
const PHASE_LABEL = { P2: 'Planned · Phase 2', P3: 'Planned · Phase 3', P4: 'Planned · Phase 4', no: 'Not planned' };
const methodPhase = (() => {
  const m = new Map();
  for (const methods of Object.values(API_INDEX)) for (const [name, ph] of Object.entries(methods)) { const cur = m.get(name); if (!cur || cur === 'no' || (cur === 'P3' && ph === 'P2')) m.set(name, ph); }
  return m;
})();
/** Every Apps Script call in the project's script files, with its status in Mono today. */
export function compatibilityReport(files, implemented) {
  const items = []; const own = new Set();
  for (const f of files) if (isScriptFile(f)) for (const m of String(f.source || '').matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) own.add(m[1]);
  for (const f of files) {
    if (!isScriptFile(f)) continue;
    const src = stripStringsAndComments(String(f.source || ''));
    const lines = src.split('\n');
    lines.forEach((ln, i) => {
      for (const m of ln.matchAll(/(?:\b([A-Z][A-Za-z]*)|\))?\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
        const owner = m[1], name = m[2];
        let status = null;
        if (owner && GOOGLE_ONLY.has(owner)) status = owner === 'MailApp' || owner === 'Jdbc' ? 'Planned · Phase 4' : owner === 'Charts' ? 'Planned · Phase 3' : owner === 'XmlService' ? 'Planned · Phase 2' : 'Needs a Google connection (Phase 7)';
        else if (own.has(name) || !methodPhase.has(name) || (JS_BUILTINS.has(name) && !implemented.has(name))) continue;
        else status = implemented.has(name) ? 'Supported' : (PHASE_LABEL[methodPhase.get(name)] || 'Planned');
        items.push({ call: (owner ? owner + '.' : '.') + name + '()', file: f.name, line: i + 1, status });
      }
    });
  }
  const supported = items.filter((x) => x.status === 'Supported').length;
  return { items, supported, total: items.length };
}
function stripStringsAndComments(s) {
  // keep line structure; blank out the contents of strings and comments
  return s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length))
    .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, (m) => m[0] + ' '.repeat(Math.max(0, m.length - 2)) + m[m.length - 1]);
}

/* ---------- JSDoc for custom functions ---------- */
/** [{ name, description, params: [{name, type, description, optional, def}], returns, customfunction }] */
export function parseJsDoc(src) {
  const out = [];
  const re = /\/\*\*([\s\S]*?)\*\/\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(String(src)))) {
    const body = m[1].split('\n').map((l) => l.replace(/^\s*\*\s?/, '')).join('\n').trim();
    const doc = { name: m[2], description: '', params: [], returns: null, customfunction: false };
    const desc = [];
    for (const raw of body.split(/\n(?=\s*@)/)) {
      const line = raw.trim();
      let t;
      if (line.startsWith('@customfunction')) doc.customfunction = true;
      else if ((t = /^@param\s+(?:\{([^}]*)\}\s*)?(\[[^\]]+\]|\S+)\s*(?:-\s*)?([\s\S]*)$/.exec(line))) {
        let name = t[2], optional = false, def;
        if (name.startsWith('[')) { optional = true; name = name.slice(1, -1); const eq = name.indexOf('='); if (eq >= 0) { def = name.slice(eq + 1); name = name.slice(0, eq); } }
        if (t[1] && t[1].endsWith('=')) optional = true;
        doc.params.push({ name, type: t[1] ? t[1].replace(/=$/, '') : null, description: t[3].replace(/\s+/g, ' ').trim(), optional, def });
      } else if ((t = /^@returns?\s+(?:\{([^}]*)\}\s*)?([\s\S]*)$/.exec(line))) doc.returns = { type: t[1] || null, description: t[2].replace(/\s+/g, ' ').trim() };
      else if (!line.startsWith('@')) desc.push(line);
    }
    doc.description = desc.join(' ').replace(/\s+/g, ' ').trim();
    out.push(doc);
  }
  return out;
}
