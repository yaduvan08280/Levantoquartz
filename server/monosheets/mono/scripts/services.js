// ============================================================
//  Mono Scripts — the services around the spreadsheet
//  ------------------------------------------------------------
//  Ui, Logger, console, Utilities, Session, PropertiesService,
//  CacheService, LockService, ScriptApp (+ triggers), HtmlService,
//  ContentService, UrlFetchApp, Browser, MimeType, and named stand-ins for
//  Google-only services (GmailApp, DriveApp, ...) that explain themselves
//  instead of being undefined.
//
//  Shapes and limits follow Google's reference and quota pages: property
//  values 9 KB, a property store 500 KB, cache values 100 KB and 6 hours.
// ============================================================
import { API_INDEX } from './apiIndex.generated.js';
import { ENUMS } from './enums.generated.js';
import { formatDate, parseDate, defaultTimeZone, isValidTimeZone } from './values.js';
import { digest, hmac, signed, unsigned, utf8 } from './hash.js';
import { compileTemplate, escapeFor } from './htmlTemplate.js';
import { callerLine } from './runtime-lines.js';
import { makeZip, readZip } from './projectTools.js';
import { gzip, gunzip } from './inflate.js';
import { rsaSign } from './rsa.js';
import { buildJdbc } from './jdbc.js';
import { buildGoogle } from './google.js';
import { buildCharts } from './chartsService.js';
import { buildXmlService } from './xml.js';

/* ---------- enums ---------- */
export function makeEnum(name, values) {
  const out = {};
  values.forEach((v, i) => {
    out[v] = Object.freeze({ name: () => v, ordinal: () => i, toString: () => v, toJSON: () => v, [Symbol.toPrimitive]: () => v });
  });
  return Object.freeze(out);
}
export function notInMono(label, why) {
  const f = function () { throw new Error(label + ' is not available in Mono yet (' + why + ').'); };
  f.notInMono = true;
  return f;
}
const EXT_TYPES = { txt: 'text/plain', csv: 'text/csv', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'application/javascript', json: 'application/json', xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', webp: 'image/webp', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
const PHASE = { P2: 'not built yet', P3: 'not built yet', P4: 'not built yet', no: 'not planned' };
function fill(obj, cls, svc) {
  const idx = API_INDEX[cls + '@' + svc]; if (!idx) return obj;
  for (const n of Object.keys(idx)) if (typeof obj[n] !== 'function') obj[n] = notInMono(cls + '.' + n + '()', PHASE[idx[n]] || 'not available yet');
  return obj;
}
const E = (svc, cls) => makeEnum(cls, (ENUMS[svc] && ENUMS[svc][cls]) || []);

const BASE = { Button: E('base', 'Button'), ButtonSet: E('base', 'ButtonSet'), MimeType: E('base', 'MimeType'), Month: E('base', 'Month'), Weekday: E('base', 'Weekday'), ColorType: E('base', 'ColorType') };
const SCRIPT_ENUMS = { AuthMode: E('script', 'AuthMode'), AuthorizationStatus: E('script', 'AuthorizationStatus'), EventType: E('script', 'EventType'), InstallationSource: E('script', 'InstallationSource'), TriggerSource: E('script', 'TriggerSource'), WeekDay: BASE.Weekday };
const UTIL_ENUMS = { Charset: E('utilities', 'Charset'), DigestAlgorithm: E('utilities', 'DigestAlgorithm'), MacAlgorithm: E('utilities', 'MacAlgorithm'), RsaAlgorithm: E('utilities', 'RsaAlgorithm') };
const HTML_ENUMS = { SandboxMode: E('html', 'SandboxMode'), XFrameOptionsMode: E('html', 'XFrameOptionsMode') };
const CONTENT_MIME = E('content', 'MimeType');

/* ---------- Java-style String.format for Utilities.formatString / Logger.log ---------- */
export function formatString(template, ...args) {
  let i = 0;
  return String(template).replace(/%(-)?(0)?(\d+)?(?:\.(\d+))?([sdfioxXeE%])/g, (m, left, zero, width, prec, conv) => {
    if (conv === '%') return '%';
    const a = args[i++];
    let s;
    switch (conv) {
      case 's': s = a === undefined ? 'undefined' : a === null ? 'null' : typeof a === 'object' && !(a instanceof Date) ? JSON.stringify(a) : String(a); if (prec != null) s = s.slice(0, +prec); break;
      case 'd': case 'i': s = String(Math.trunc(Number(a))); break;
      case 'f': s = Number(a).toFixed(prec == null ? 6 : +prec); break;
      case 'e': case 'E': s = Number(a).toExponential(prec == null ? 6 : +prec); if (conv === 'E') s = s.toUpperCase(); break;
      case 'o': s = Math.trunc(Number(a)).toString(8); break;
      case 'x': s = Math.trunc(Number(a)).toString(16); break;
      case 'X': s = Math.trunc(Number(a)).toString(16).toUpperCase(); break;
      default: s = String(a);
    }
    if (width && s.length < +width) s = left ? s.padEnd(+width) : zero && /[dfioxXeE]/.test(conv) ? (s[0] === '-' ? '-' + s.slice(1).padStart(+width - 1, '0') : s.padStart(+width, '0')) : s.padStart(+width);
    return s;
  });
}
const show = (x) => (x === undefined ? 'undefined' : x === null ? 'null' : typeof x === 'string' ? x : x instanceof Date ? x.toString() : typeof x === 'object' ? safeJson(x) : String(x));
function safeJson(x) { try { return JSON.stringify(x); } catch { return String(x); } }

/* ---------- Blob ---------- */
export function makeBlob(data, contentType, name) {
  let bytes = data == null ? new Uint8Array(0) : typeof data === 'string' ? utf8(data) : data instanceof Uint8Array ? data : unsigned(data);
  let type = contentType == null ? null : String(contentType), nm = name == null ? null : String(name);
  const b = fill({
    getBytes: () => signed(bytes), setBytes: (x) => { bytes = unsigned(x); return b; },
    getDataAsString: (charset) => new TextDecoder(charset ? String(charset).toLowerCase().replace('_', '-') : 'utf-8').decode(bytes),
    setDataFromString: (s) => { bytes = utf8(s); return b; },
    getContentType: () => type, setContentType: (t) => { type = t == null ? null : String(t); return b; },
    // From the file name's extension, as Apps Script does; unknown extensions clear the type.
    setContentTypeFromExtension: () => { const ext = /\.([A-Za-z0-9]+)$/.exec(nm || ''); type = (ext && EXT_TYPES[ext[1].toLowerCase()]) || null; return b; },
    getName: () => nm, setName: (n) => { nm = n == null ? null : String(n); return b; },
    copyBlob: () => makeBlob(bytes.slice(), type, nm), getAs: (t) => { if (String(t) !== type) throw new Error('Converting from ' + type + ' to ' + t + ' is not supported.'); return b.copyBlob(); },
    getBlob: () => b, isGoogleType: () => false, getAllBlobs: () => [b],
    _bytes: () => bytes,
  }, 'Blob', 'base');
  return b;
}

/* ---------- base64 ---------- */
function b64encode(bytes, webSafe) {
  let bin = ''; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  let s = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64');
  if (webSafe) s = s.replace(/\+/g, '-').replace(/\//g, '_');
  return s;
}
function b64decode(str, webSafe) {
  let s = String(str).replace(/\s+/g, '');
  if (webSafe) s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = typeof atob === 'function' ? atob(s) : Buffer.from(s, 'base64').toString('binary');
  const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const bytesOf = (data, charset) => (typeof data === 'string' ? utf8(data) : Array.isArray(data) ? unsigned(data) : data && data._bytes ? data._bytes() : utf8(String(data)));
void escapeFor;

/* ---------- CSV ---------- */
export function parseCsv(csv, delimiter = ',') {
  const d = String(delimiter); const s = String(csv); const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') { q = true; continue; }
    if (ch === d) { row.push(cell); cell = ''; continue; }
    if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/* ---------- caches live for the page session (shared cross-user cache: Phase 4) ---------- */
const CACHES = new Map();
function cacheStore(key) { let m = CACHES.get(key); if (!m) { m = new Map(); CACHES.set(key, m); } return m; }

/* ============================================================
   buildServices
   ==========================================================*/
export function buildServices(host, R, rt, { complete }) {
  const tz = () => (rt ? rt.timeZone() : defaultTimeZone());
  const logs = R.logs || (R.logs = []);
  // the reader's own clock: the run header above the log shows local time too
  const stamp = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(11, 23); };
  const log = (level, text) => { if (logs.length < 10000) logs.push({ t: stamp(), level, text, line: callerLine() }); };

  /* ---------- Logger / console ---------- */
  const Logger = fill({
    log: (fmt, ...a) => { log('info', a.length && typeof fmt === 'string' && /%[sdfioxXeE]/.test(fmt) ? formatString(fmt, ...a) : [fmt, ...a].map(show).join(' ')); return Logger; },
    clear: () => { logs.length = 0; }, getLog: () => logs.map((x) => x.text).join('\n'),
  }, 'Logger', 'base');
  const timers = new Map();
  const consoleObj = fill({
    log: (...a) => log('info', a.map(show).join(' ')), info: (...a) => log('info', a.map(show).join(' ')),
    warn: (...a) => log('warn', a.map(show).join(' ')), error: (...a) => log('error', a.map((x) => (x instanceof Error ? x.message : show(x))).join(' ')),
    time: (label = 'default') => { timers.set(label, Date.now()); }, timeEnd: (label = 'default') => { const t = timers.get(label); if (t != null) { log('info', label + ': ' + (Date.now() - t) + 'ms'); timers.delete(label); } },
  }, 'console', 'base');

  /* ---------- Ui ---------- */
  const menuBuilder = (caption, sub = false) => {
    const items = [];
    const m = fill({
      addItem: (label, fn) => { items.push({ label: String(label), fn: String(fn) }); return m; },
      addSeparator: () => { items.push('sep'); return m; },
      addSubMenu: (menu) => { items.push({ label: menu._caption, submenu: menu._items }); return m; },
      addToUi: () => { const i = R.menus.findIndex((x) => x.name === caption); const entry = { name: caption, items }; if (i >= 0) R.menus[i] = entry; else R.menus.push(entry); },
      _caption: String(caption), _items: items,
    }, 'Menu', 'base');
    void sub;
    return m;
  };
  const ask = (kind, a, b, c) => {
    // alert(prompt) / alert(prompt, buttons) / alert(title, prompt, buttons)
    let title = '', text = '', buttons = BASE.ButtonSet.OK;
    if (c !== undefined) { title = String(a); text = String(b); buttons = c; }
    else if (b !== undefined && typeof b === 'object') { text = String(a); buttons = b; }
    else if (b !== undefined) { title = String(a); text = String(b); }
    else text = String(a ?? '');
    if (kind === 'prompt' && c === undefined && (b === undefined || typeof b === 'object')) buttons = b === undefined ? BASE.ButtonSet.OK : b;
    if (R.readOnly) throw new Error('Cannot call SpreadsheetApp.getUi() from this context.');
    const res = host.ui && host.ui.ask ? host.ui.ask({ kind, title, text, buttons: String(buttons) }) : { button: 'OK', text: '' };
    const btn = BASE.Button[res.button] || BASE.Button.CLOSE;
    return kind === 'alert' ? btn : fill({ getResponseText: () => String(res.text ?? ''), getSelectedButton: () => btn }, 'PromptResponse', 'base');
  };
  const showHtml = (mode, output, title) => {
    if (R.readOnly) throw new Error('Cannot call SpreadsheetApp.getUi() from this context.');
    if (!output || !output.getContent) throw new Error('The parameters don\'t match the method signature for Ui.' + mode + '.');
    const spec = { mode, html: output.getContent(), title: title != null ? String(title) : output.getTitle(), width: output.getWidth(), height: output.getHeight() };
    if (host.ui && host.ui.showHtml) host.ui.showHtml(spec);
    (R.dialogs || (R.dialogs = [])).push(spec);
  };
  const Ui = fill({
    alert: (a, b, c) => ask('alert', a, b, c), prompt: (a, b, c) => ask('prompt', a, b, c),
    createMenu: (caption) => menuBuilder(caption), createAddonMenu: () => menuBuilder('Add-ons'),
    showModalDialog: (o, t) => showHtml('modal', o, t), showModelessDialog: (o, t) => showHtml('modeless', o, t),
    showSidebar: (o) => showHtml('sidebar', o), showDialog: (o) => showHtml('modal', o),
    Button: BASE.Button, ButtonSet: BASE.ButtonSet,
  }, 'Ui', 'base');

  const Browser = fill({
    msgBox: (a, b, c) => String(ask('alert', a, b, c)).toLowerCase(),
    inputBox: (a, b, c) => { const r = ask('prompt', a, b, c); return r.getSelectedButton() === BASE.Button.CANCEL || r.getSelectedButton() === BASE.Button.CLOSE ? 'cancel' : r.getResponseText(); },
    Buttons: BASE.ButtonSet,
  }, 'Browser', 'base');

  /* ---------- Utilities ---------- */
  const Utilities = fill({
    formatDate: (date, timeZone, format) => formatDate(date, String(timeZone), String(format)),
    parseDate: (date, timeZone, format) => parseDate(date, String(timeZone), String(format)),
    formatString: (t, ...a) => formatString(t, ...a),
    getUuid: () => (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => { const r = (Math.random() * 16) | 0; return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16); })),
    sleep: (ms) => {
      const n = Number(ms); if (!(n >= 0) || n > 300000) throw new Error('Invalid argument: milliseconds');
      // Synchronous like Apps Script, so it holds the tab: keep sleeps short.
      // The run's clock still applies, so a sleep can't outlast the time limit.
      const end = Date.now() + n; while (Date.now() < end) { if (R.clock) R.clock.tick(); }
    },
    base64Encode: (data, charset) => b64encode(bytesOf(data, charset), false),
    base64EncodeWebSafe: (data, charset) => b64encode(bytesOf(data, charset), true),
    base64Decode: (s) => signed(b64decode(s, false)), base64DecodeWebSafe: (s) => signed(b64decode(s, true)),
    computeDigest: (algorithm, value, charset) => signed(digest(algorithm, bytesOf(value, charset))),
    computeHmacSignature: (algorithm, value, key, charset) => signed(hmac(String(algorithm).replace(/^HMAC_/, '').replace('SHA_1', 'SHA_1'), bytesOf(value, charset), bytesOf(key, charset))),
    computeHmacSha256Signature: (value, key, charset) => signed(hmac('SHA_256', bytesOf(value, charset), bytesOf(key, charset))),
    computeHmacSha1Signature: (value, key, charset) => signed(hmac('SHA_1', bytesOf(value, charset), bytesOf(key, charset))),
    computeHmacSha384Signature: (value, key, charset) => signed(hmac('SHA_384', bytesOf(value, charset), bytesOf(key, charset))),
    computeHmacSha512Signature: (value, key, charset) => signed(hmac('SHA_512', bytesOf(value, charset), bytesOf(key, charset))),
    computeHmacMd5Signature: (value, key, charset) => signed(hmac('MD5', bytesOf(value, charset), bytesOf(key, charset))),
    jsonParse: (s) => JSON.parse(s), jsonStringify: (o) => JSON.stringify(o),
    newBlob: (data, contentType, name) => makeBlob(data, contentType, name),
    zip: (blobs, name) => {
      const entries = {}; let i = 0;
      for (const bl of blobs) { const n = bl.getName() || ('file' + (++i)); entries[n] = bl._bytes ? bl._bytes() : unsigned(bl.getBytes()); }
      return makeBlob(makeZip(entries, { deflate: true }), 'application/zip', name == null ? 'archive.zip' : String(name));
    },
    unzip: (blob) => {
      let files; try { files = readZip(blob._bytes ? blob._bytes() : unsigned(blob.getBytes())); } catch (e) { throw new Error('Could not decompress zip: ' + e.message); }
      return files.filter((f) => !f.name.endsWith('/')).map((f) => makeBlob(f.data, null, f.name));
    },
    gzip: (blob, name) => { const nm = name != null ? String(name) : (blob.getName() ? blob.getName() + '.gz' : 'archive.gz'); return makeBlob(gzip(blob._bytes ? blob._bytes() : unsigned(blob.getBytes())), 'application/x-gzip', nm); },
    ungzip: (blob) => { const { data, name } = gunzip(blob._bytes ? blob._bytes() : unsigned(blob.getBytes())); const fallback = blob.getName() ? blob.getName().replace(/\.gz$/i, '') : null; return makeBlob(data, null, name || fallback); },
    computeRsaSignature: (algorithm, value, key, charset) => signed(rsaSign(String(algorithm) === 'RSA_SHA_1' ? 'SHA_1' : 'SHA_256', bytesOf(value, charset), key)),
    computeRsaSha256Signature: (value, key, charset) => signed(rsaSign('SHA_256', bytesOf(value, charset), key)),
    computeRsaSha1Signature: (value, key, charset) => signed(rsaSign('SHA_1', bytesOf(value, charset), key)),
    parseCsv: (csv, delimiter) => parseCsv(csv, delimiter == null ? ',' : String(delimiter)),
    ...UTIL_ENUMS,
  }, 'Utilities', 'utilities');

  /* ---------- Session ---------- */
  const email = () => (host.userEmail ? host.userEmail() : '');
  const user = (e) => fill({ getEmail: () => String(e || ''), getUserLoginId: () => String(e || ''), toString: () => String(e || '') }, 'User', 'base');
  const Session = fill({
    getActiveUser: () => user(R.readOnly ? '' : email()), getEffectiveUser: () => user(R.runAs || email()),
    getScriptTimeZone: () => tz(), getTimeZone: () => tz(),
    getActiveUserLocale: () => (typeof navigator !== 'undefined' && navigator.language ? navigator.language.replace('-', '_') : 'en'),
    getTemporaryActiveUserKey: () => { const s = String(email()) + '|' + (host.wb ? host.wb.id : ''); let h = 0; for (const ch of s) h = (h * 33 + ch.charCodeAt(0)) | 0; return 'k' + Math.abs(h).toString(36); },
  }, 'Session', 'base');

  /* ---------- Properties ---------- */
  const store = (kind) => {
    const P = host.props || (host.props = {});
    const o = () => {
      if (kind === 'user') { const all = P.user || (P.user = {}); const k = email() || '_'; return all[k] || (all[k] = {}); }
      return P[kind] || (P[kind] = {});
    };
    const size = (obj) => { let n = 0; for (const [k, v] of Object.entries(obj)) n += k.length + String(v).length; return n; };
    const save = () => { host.saveProps ? host.saveProps() : host.save && host.save(); };
    const put = (obj, k, v) => {
      const val = String(v);
      if (utf8(val).length > 9 * 1024) throw new Error('Argument too large: value');
      const next = { ...obj, [String(k)]: val };
      if (size(next) > 500 * 1024) throw new Error('You have exceeded the property storage quota. Please remove some properties and try again.');
      obj[String(k)] = val;
    };
    const api = fill({
      getProperty: (k) => { const x = o(); return Object.prototype.hasOwnProperty.call(x, k) ? x[k] : null; },
      setProperty: (k, v) => { put(o(), k, v); save(); return api; },
      deleteProperty: (k) => { delete o()[k]; save(); return api; },
      getProperties: () => ({ ...o() }), getKeys: () => Object.keys(o()),
      setProperties: (props, deleteAllOthers) => { const x = o(); if (deleteAllOthers) for (const k of Object.keys(x)) delete x[k]; for (const [k, v] of Object.entries(props || {})) put(x, k, v); save(); return api; },
      deleteAllProperties: () => { const x = o(); for (const k of Object.keys(x)) delete x[k]; save(); return api; },
    }, 'Properties', 'properties');
    return api;
  };
  const PropertiesService = fill({ getScriptProperties: () => store('script'), getDocumentProperties: () => store('document'), getUserProperties: () => store('user') }, 'PropertiesService', 'properties');

  /* ---------- Cache ---------- */
  const cache = (scope) => {
    const id = (host.wb ? host.wb.id : '') + '|' + scope + (scope === 'user' ? '|' + email() : '');
    const m = cacheStore(id);
    const live = (k) => { const e = m.get(String(k)); if (!e) return null; if (e.exp < Date.now()) { m.delete(String(k)); return null; } return e.v; };
    const put = (k, v, secs) => {
      const key = String(k); if (key.length > 250) throw new Error('Argument too large: key');
      const val = String(v); if (utf8(val).length > 100 * 1024) throw new Error('Argument too large: value');
      const s = secs == null ? 600 : Math.max(1, Math.min(21600, Number(secs)));
      m.set(key, { v: val, exp: Date.now() + s * 1000 });
    };
    // On a Mono server the cache is shared by every user and run of the
    // workbook, like Google's; the local one is the offline fallback.
    if (host.cacheOp) {
      const op = (name, ...a) => host.cacheOp(name, scope, a);
      return fill({
        get: (k) => op('get', String(k)), getAll: (keys) => op('getAll', keys.map(String)),
        put: (k, v, s) => { op('put', String(k), String(v), s); }, putAll: (vals, s) => { op('putAll', Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, String(v)])), s); },
        remove: (k) => { op('remove', String(k)); }, removeAll: (keys) => { op('removeAll', keys.map(String)); },
      }, 'Cache', 'cache');
    }
    return fill({
      get: (k) => live(k), getAll: (keys) => { const o = {}; for (const k of keys) { const v = live(k); if (v != null) o[k] = v; } return o; },
      put: (k, v, s) => { put(k, v, s); }, putAll: (vals, s) => { for (const [k, v] of Object.entries(vals)) put(k, v, s); },
      remove: (k) => { m.delete(String(k)); }, removeAll: (keys) => { for (const k of keys) m.delete(String(k)); },
    }, 'Cache', 'cache');
  };
  const CacheService = fill({ getScriptCache: () => cache('script'), getDocumentCache: () => cache('document'), getUserCache: () => cache('user') }, 'CacheService', 'cache');

  /* ---------- Lock: shared by every user and run of the workbook on a Mono server ---------- */
  const lock = (scope) => () => {
    let held = false;
    const ms = (t) => { const n = Number(t); if (!(n >= 0)) throw new Error('Invalid argument: timeoutInMillis'); return Math.min(300000, n); };
    if (host.lockOp) {
      const self = fill({
        tryLock: (t) => { held = !!host.lockOp(t == null ? 'try' : 'wait', scope, t == null ? 0 : ms(t)); return held; },
        waitLock: (t) => { held = !!host.lockOp('wait', scope, ms(t)); if (!held) throw new Error('Lock timeout: another process was holding the lock for too long.'); },
        releaseLock: () => { if (held) host.lockOp('release', scope, 0); held = false; },
        hasLock: () => held && !!host.lockOp('has', scope, 0),
      }, 'Lock', 'lock');
      return self;
    }
    return fill({ tryLock: () => { held = true; return true; }, waitLock: () => { held = true; }, releaseLock: () => { held = false; }, hasLock: () => held }, 'Lock', 'lock');
  };
  const LockService = fill({ getScriptLock: lock('script'), getDocumentLock: lock('document'), getUserLock: lock('user') }, 'LockService', 'lock');

  /* ---------- MailApp: sent by the Mono server (SMTP), with Apps Script's daily quota ---------- */
  const mailAddr = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const mailAttachments = (list) => (list || []).map((b) => { const bl = b && b.getBlob ? b.getBlob() : b; const bytes = bl && bl._bytes ? bl._bytes() : unsigned(bl.getBytes()); return { name: bl.getName() || 'attachment', type: bl.getContentType() || 'application/octet-stream', base64: b64encode(bytes, false) }; });
  const sendEmail = (a, b, c, d) => {
    if (R.readOnly) throw new Error('You do not have permission to call MailApp.sendEmail from a custom function.');
    if (R.simple) throw new Error('You do not have permission to call MailApp.sendEmail from the simple trigger ' + R.fn + '(). Use an installable trigger instead (Triggers > Add trigger).');
    if (!host.mail) throw new Error('MailApp needs the Mono server.');
    let m;
    if (a && typeof a === 'object' && !Array.isArray(a)) m = { to: mailAddr(a.to), cc: mailAddr(a.cc), bcc: mailAddr(a.bcc), subject: a.subject, body: a.body ?? '', htmlBody: a.htmlBody, name: a.name, replyTo: a.replyTo, noReply: a.noReply, attachments: mailAttachments(a.attachments) };
    else if (d !== undefined && typeof d === 'string' && typeof c === 'string') m = { to: mailAddr(a), replyTo: b, subject: c, body: d };
    else { const o = d || {}; m = { to: mailAddr(a), subject: b, body: c ?? '', cc: mailAddr(o.cc), bcc: mailAddr(o.bcc), htmlBody: o.htmlBody, name: o.name, replyTo: o.replyTo, noReply: o.noReply, attachments: mailAttachments(o.attachments) }; }
    if (!m.to.length && !m.cc.length && !(m.bcc || []).length) throw new Error('Invalid argument: recipient');
    if (m.subject == null) throw new Error('Invalid argument: subject');
    host.mail(m);
  };
  const MailApp = fill({ sendEmail, getRemainingDailyQuota: () => (host.mailQuota ? host.mailQuota() : 100) }, 'MailApp', 'mail');

  /* ---------- Secrets (Mono): values set in Script Studio, readable only in server runs ---------- */
  const Secrets = {
    get: (name) => {
      if (R.readOnly) throw new Error('Secrets.get cannot be used from a custom function.');
      if (!host.secret) throw new Error('Secrets are only available when the script runs on the Mono server (a server trigger, a web app, or Run on server).');
      return host.secret(String(name));
    },
    toString: () => 'Secrets',
  };

  /* ---------- ScriptApp and triggers ---------- */
  const triggers = () => { const s = host.wb && (host.wb.scripts || (host.wb.scripts = {})); return s ? (s.triggers || (s.triggers = [])) : []; };
  const triggerObj = (t) => fill({
    getUniqueId: () => t.id, getHandlerFunction: () => t.fn,
    getEventType: () => SCRIPT_ENUMS.EventType[t.event] || null, getTriggerSource: () => SCRIPT_ENUMS.TriggerSource[t.source] || null,
    getTriggerSourceId: () => (t.source === 'SPREADSHEETS' ? (host.wb ? host.wb.id : null) : null),
    _rec: t,
  }, 'Trigger', 'script');
  const limitTriggers = () => { const max = (rt && rt.limits && rt.limits().triggers) || 50; if (triggers().filter((t) => (t.owner || '') === email()).length >= max) throw new Error('This script has too many triggers. Triggers must be deleted from the script before more can be added.'); };
  const create = (rec) => {
    if (R.readOnly) throw new Error('You do not have permission to call ScriptApp.newTrigger');
    limitTriggers();
    const t = { id: String(Date.now()) + String(Math.floor(Math.random() * 1e6)).padStart(6, '0'), owner: email(), created: Date.now(), runsOn: rec.event === 'CLOCK' && (host.server || host.serverRunner) ? 'server' : 'browser',   // time-driven triggers run on the Mono server when there is one, like Apps Script
      enabled: true, ...rec };
    triggers().push(t);
    host.saveProps ? host.saveProps() : host.save && host.save();
    if (host.onTriggersChanged) host.onTriggersChanged();
    return triggerObj(t);
  };
  const newTrigger = (fn) => {
    const name = String(fn);
    const tb = {
      timeBased: () => {
        const spec = { kind: null };
        const cb = fill({
          after: (ms) => { spec.kind = 'after'; spec.at = Date.now() + Number(ms); return cb; },
          at: (d) => { spec.kind = 'at'; spec.at = new Date(d).getTime(); return cb; },
          atDate: (y, m, d) => { spec.kind = 'atDate'; spec.date = [y, m, d]; return cb; },
          atHour: (h) => { if (h < 0 || h > 23) throw new Error('Invalid argument: hour'); spec.hour = h; return cb; },
          nearMinute: (m) => { spec.minute = m; return cb; },
          everyMinutes: (n) => { if (![1, 5, 10, 15, 30].includes(n)) throw new Error('The value you passed to everyMinutes (' + n + ') was invalid. Accepted values are 1, 5, 10, 15 and 30.'); spec.kind = 'minutes'; spec.every = n; return cb; },
          everyHours: (n) => { if (![1, 2, 4, 6, 8, 12].includes(n)) throw new Error('The value you passed to everyHours (' + n + ') was invalid. Accepted values are 1, 2, 4, 6, 8 and 12.'); spec.kind = 'hours'; spec.every = n; return cb; },
          everyDays: (n) => { spec.kind = 'days'; spec.every = n; return cb; },
          everyWeeks: (n) => { spec.kind = 'weeks'; spec.every = n; return cb; },
          onWeekDay: (d) => { spec.kind = spec.kind || 'weeks'; spec.weekday = String(d); return cb; },
          onMonthDay: (d) => { spec.kind = 'month'; spec.monthday = d; return cb; },
          inTimezone: (z) => { if (!isValidTimeZone(z)) throw new Error('Invalid argument: timezone'); spec.tz = String(z); return cb; },
          create: () => { if (!spec.kind) throw new Error('A time-based trigger needs a schedule (for example everyHours(1)).'); return create({ fn: name, event: 'CLOCK', source: 'CLOCK', clock: { ...spec, tz: spec.tz || tz() } }); },
        }, 'ClockTriggerBuilder', 'script');
        return cb;
      },
      forSpreadsheet: (ss) => {
        const id = typeof ss === 'string' ? ss : ss && ss.getId ? ss.getId() : null;
        if (host.wb && id !== host.wb.id) throw new Error('Triggers can only be created for the current spreadsheet.');
        const sb = fill({
          // Google's own message when create() is called before an event is chosen.
          create: () => { throw new Error('Trigger definitions must include an event: call onOpen(), onEdit(), onChange() or onFormSubmit() first.'); },
          onOpen: () => ({ create: () => create({ fn: name, event: 'ON_OPEN', source: 'SPREADSHEETS' }) }),
          onEdit: () => ({ create: () => create({ fn: name, event: 'ON_EDIT', source: 'SPREADSHEETS' }) }),
          onChange: () => ({ create: () => create({ fn: name, event: 'ON_CHANGE', source: 'SPREADSHEETS' }) }),
          onFormSubmit: () => ({ create: () => create({ fn: name, event: 'ON_FORM_SUBMIT', source: 'SPREADSHEETS' }) }),
        }, 'SpreadsheetTriggerBuilder', 'script');
        return sb;
      },
      forForm: notInMono('TriggerBuilder.forForm()', 'a Mono form lives in its workbook: use forSpreadsheet(ss).onFormSubmit()'),
      forDocument: notInMono('TriggerBuilder.forDocument()', 'Google Docs triggers run only inside Google'),
      forUserCalendar: notInMono('TriggerBuilder.forUserCalendar()', 'Google Calendar triggers run only inside Google'),
    };
    return fill(tb, 'TriggerBuilder', 'script');
  };
  const ScriptApp = fill({
    newTrigger,
    getProjectTriggers: () => triggers().filter((t) => (t.owner || '') === email()).map(triggerObj),
    getUserTriggers: () => triggers().filter((t) => (t.owner || '') === email()).map(triggerObj),
    getScriptTriggers: () => triggers().map(triggerObj),
    deleteTrigger: (t) => {
      if (R.readOnly) throw new Error('You do not have permission to call ScriptApp.deleteTrigger');
      const id = t && t.getUniqueId ? t.getUniqueId() : t; const list = triggers();
      const i = list.findIndex((x) => x.id === id); if (i >= 0) list.splice(i, 1);
      host.saveProps ? host.saveProps() : host.save && host.save();
      if (host.onTriggersChanged) host.onTriggersChanged();
    },
    getScriptId: () => (host.wb ? host.wb.id : ''),
    // The project's web app: its latest deployment's /exec address, as in Apps Script.
    getService: () => {
      const deps = (host.wb && host.wb.scripts && host.wb.scripts.deployments) || [];
      const d = deps[deps.length - 1] || null;
      const origin = host.origin ? host.origin() : (typeof location !== 'undefined' && location.origin) || '';
      return fill({ isEnabled: () => !!d, getUrl: () => (d ? origin + '/macros/s/' + d.id + '/exec' : null) }, 'Service', 'script');
    },
    newStateToken: notInMono('ScriptApp.newStateToken()', 'it makes callback addresses on script.google.com, for OAuth flows that end at Google'),
    getOAuthToken: notInMono('ScriptApp.getOAuthToken()', 'there is no Google token to hand out: Google services are reached through each person\'s own sign-in'),
    getIdentityToken: notInMono('ScriptApp.getIdentityToken()', 'Mono does not issue Google identity tokens'),
    getAuthorizationInfo: () => fill({ getAuthorizationStatus: () => SCRIPT_ENUMS.AuthorizationStatus.NOT_REQUIRED, getAuthorizationUrl: () => null, getAuthorizedScopes: () => [] }, 'AuthorizationInfo', 'script'),
    requireScopes: () => {}, requireAllScopes: () => {}, invalidateAuth: () => {},
    getInstallationSource: () => SCRIPT_ENUMS.InstallationSource.NONE,
    ...SCRIPT_ENUMS,
  }, 'ScriptApp', 'script');

  /* ---------- HtmlService ---------- */
  const htmlFile = (name) => {
    const files = (host.wb && host.wb.scripts && host.wb.scripts.files) || [];
    const n = String(name);
    const f = files.find((x) => x.name === n || x.name === n + '.html' || x.name.replace(/\.html$/i, '') === n);
    if (!f) throw new Error('No HTML file named ' + n + ' was found.');
    return String(f.source || '');
  };
  const htmlOutput = (content = '') => {
    let html = String(content), title = 'Mono Scripts', w = 600, h = 425, favicon = null; const metas = [];
    const o = fill({
      append: (s) => { html += String(s); return o; }, appendUntrusted: (s) => { html += escapeFor('html', s); return o; },
      clear: () => { html = ''; return o; }, getContent: () => html, setContent: (s) => { html = String(s); return o; },
      getTitle: () => title, setTitle: (t) => { title = String(t); return o; },
      getWidth: () => w, setWidth: (x) => { w = Number(x); return o; }, getHeight: () => h, setHeight: (x) => { h = Number(x); return o; },
      getFaviconUrl: () => favicon, setFaviconUrl: (u) => { favicon = u; return o; },
      addMetaTag: (name, content2) => { metas.push({ name, content: content2 }); return o; }, getMetaTags: () => metas.map((m) => fill({ getName: () => m.name, getContent: () => m.content }, 'HtmlOutputMetaTag', 'html')),
      setSandboxMode: () => o, setXFrameOptionsMode: () => o,
      asTemplate: () => htmlTemplate(html), getBlob: () => makeBlob(html, 'text/html', title), getAs: (t) => makeBlob(html, String(t), title),
    }, 'HtmlOutput', 'html');
    return o;
  };
  const htmlTemplate = (src) => {
    const t = {
      getRawContent: () => String(src),
      getCode: () => compileTemplate(String(src)).code,
      getCodeWithComments: () => compileTemplate(String(src)).codeWithComments,
      evaluate: () => {
        if (!rt || !rt.evalTemplate) throw new Error('Templates need a running script.');
        const vars = {}; for (const k of Object.keys(t)) if (typeof t[k] !== 'function') vars[k] = t[k];
        return htmlOutput(rt.evalTemplate(compileTemplate(String(src)), vars, R));
      },
    };
    return fill(t, 'HtmlTemplate', 'html');
  };
  const HtmlService = fill({
    createHtmlOutput: (x) => htmlOutput(x == null ? '' : x && x.getDataAsString ? x.getDataAsString() : x),
    createHtmlOutputFromFile: (name) => htmlOutput(htmlFile(name)),
    createTemplate: (x) => htmlTemplate(x && x.getDataAsString ? x.getDataAsString() : x),
    createTemplateFromFile: (name) => htmlTemplate(htmlFile(name)),
    getUserAgent: () => (typeof navigator !== 'undefined' ? navigator.userAgent : 'Mono'),
    ...HTML_ENUMS,
  }, 'HtmlService', 'html');

  /* ---------- ContentService (served by web apps on the Mono server, Phase 4) ---------- */
  const textOutput = (content = '') => {
    let text = String(content), mime = CONTENT_MIME.TEXT, file = null;
    const o = fill({
      append: (s) => { text += String(s); return o; }, clear: () => { text = ''; return o; }, getContent: () => text, setContent: (s) => { text = String(s); return o; },
      getMimeType: () => mime, setMimeType: (m) => { mime = m; return o; }, getFileName: () => file, downloadAsFile: (f) => { file = String(f); return o; },
    }, 'TextOutput', 'content');
    return o;
  };
  const ContentService = fill({ createTextOutput: (c) => textOutput(c), MimeType: CONTENT_MIME }, 'ContentService', 'content');

  /* ---------- UrlFetchApp (through the Mono server, which enforces the allowlist) ---------- */
  const response = (r, url) => {
    const bytes = r.bodyBase64 != null ? b64decode(r.bodyBase64) : utf8(r.body || '');
    const headers = r.headers || {};
    return fill({
      getResponseCode: () => r.status, getHeaders: () => ({ ...headers }), getAllHeaders: () => ({ ...headers }),
      getContent: () => signed(bytes), getContentText: (charset) => new TextDecoder(charset ? String(charset).toLowerCase().replace('_', '-') : 'utf-8').decode(bytes),
      getBlob: () => makeBlob(bytes, headers['content-type'] || headers['Content-Type'] || null, String(url).split('/').pop() || null),
      getAs: (t) => makeBlob(bytes, String(t), null),
    }, 'HTTPResponse', 'url-fetch');
  };
  const request = (url, params = {}) => {
    const p = params || {};
    let body = p.payload;
    let contentType = p.contentType;
    if (body && typeof body === 'object' && !(body._bytes) && !Array.isArray(body)) { body = Object.entries(body).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&'); contentType = contentType || 'application/x-www-form-urlencoded'; }
    const req = { url: String(url), method: String(p.method || (body != null ? 'post' : 'get')).toUpperCase(), headers: { ...(p.headers || {}) }, followRedirects: p.followRedirects !== false, validateHttpsCertificates: p.validateHttpsCertificates !== false };
    if (contentType) req.headers['Content-Type'] = contentType;
    if (body != null) { if (body._bytes) req.bodyBase64 = b64encode(body._bytes()); else if (Array.isArray(body)) req.bodyBase64 = b64encode(unsigned(body)); else req.body = String(body); }
    return { req, mute: !!p.muteHttpExceptions };
  };
  const doFetch = ({ req, mute }) => {
    if (!/^https?:\/\//i.test(req.url)) throw new Error('Invalid argument: ' + req.url);
    if (!host.fetchSync) throw new Error('UrlFetchApp is not available here: web requests go through the Mono server.');
    const r = host.fetchSync(req);
    if (r.error) throw new Error(r.error);
    if (!mute && r.status >= 400) { const text = r.body != null ? r.body : ''; throw new Error('Request failed for ' + req.url + ' returned code ' + r.status + '. Truncated server response: ' + String(text).slice(0, 200) + ' (use muteHttpExceptions option to examine full response)'); }
    return response(r, req.url);
  };
  const UrlFetchApp = fill({
    fetch: (url, params) => doFetch(request(url, params)),
    fetchAll: (reqs) => reqs.map((x) => (typeof x === 'string' ? doFetch(request(x, {})) : doFetch(request(x.url, x)))),
    getRequest: (url, params) => { const { req } = request(url, params); return { url: req.url, method: req.method.toLowerCase(), headers: req.headers, payload: req.body, contentType: req.headers['Content-Type'], followRedirects: req.followRedirects, validateHttpsCertificates: req.validateHttpsCertificates, muteHttpExceptions: !!(params && params.muteHttpExceptions) }; },
  }, 'UrlFetchApp', 'url-fetch');

  /* ---------- Google-only services: named, so the error says what and why ---------- */
  const google = (name, why) => new Proxy({}, { get: (_t, prop) => { if (prop === Symbol.toPrimitive || prop === 'toString') return () => name; if (prop === 'then') return undefined; return notInMono(name + '.' + String(prop) + '()', why); } });
  const paidKey = 'it needs a paid Google Cloud API key on the Mono server';
  const globals = {
    Logger, console: consoleObj, Utilities, Session, PropertiesService, CacheService, LockService, ScriptApp,
    HtmlService, ContentService, UrlFetchApp, Browser, MimeType: BASE.MimeType,
    MailApp, Secrets,
    XmlService: buildXmlService(fill, makeEnum),
    // Charts: the enums, and standalone charts (newLineChart()... getAs('image/png')).
    Charts: (() => { const en = Object.fromEntries(Object.keys(ENUMS.charts || {}).filter((k) => k !== 'Charts').map((k) => [k, E('charts', k)])); return Object.assign(en, buildCharts(host, fill, makeBlob, en)); })(),
    // Gmail, Calendar, Drive, Docs, Slides and Forms through each user's own Google sign-in (Phase 7).
    ...buildGoogle(host, fill, R, makeBlob),
    Maps: google('Maps', paidKey), LanguageApp: google('LanguageApp', paidKey), ContactsApp: google('ContactsApp', 'Google retired the Contacts service in Apps Script'),
    GroupsApp: google('GroupsApp', 'Google Workspace directory access is not planned'), CardService: google('CardService', 'not planned: Workspace add-on cards'),
    Jdbc: buildJdbc(host, fill, R), DataStudioApp: google('DataStudioApp', 'not planned'),
    ConferenceDataService: google('ConferenceDataService', 'not planned'), AddOnsResponseService: google('AddOnsResponseService', 'not planned'),
    LinearOptimizationService: google('LinearOptimizationService', 'not built yet'),
  };
  void complete;
  return { Ui, globals };
}
