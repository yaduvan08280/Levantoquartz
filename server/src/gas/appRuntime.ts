/**
 * Runs a further Apps Script project beside the production one.
 *
 * The forms logic and the dashboard share the process's global scope
 * (runtime.ts), as they were written to. Any other project — Domestic
 * Marketing is the first — has its own names for the same things (doGet,
 * setup, login, T…), its own spreadsheet and its own settings, so it gets a
 * scope of its own: its files are compiled into one function whose local
 * variables are the project's "globals", and which is handed its own set of
 * platform objects bound to its own workbook.
 *
 * Like Apps Script, every call starts from fresh globals: the function is
 * run anew for each call.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { Workbook } from '../store/workbook.js';
import { makeSpreadsheetApp } from './spreadsheet.js';
import {
  MemoryCache, makeProperties, LockService, Utilities, UrlFetchApp, fetchAllSettled, makeScriptApp, Session, Logger,
  makeBlob, listTriggers, bytesToBuffer, needDiskSpace, type Trigger
} from './services.js';

export interface AppOptions {
  /** Short id: URL prefix, workbook id, settings namespace. */
  id: string;
  title: string;
  dir: string;
  /** Files that only made sense inside Google (none by default). */
  skip?: string[];
}

interface Instance { fns: Record<string, Function>; ev: (src: string) => any }

const SERVICE_NAMES = ['SpreadsheetApp', 'CacheService', 'PropertiesService', 'LockService', 'Utilities', 'UrlFetchApp',
  'DriveApp', 'ScriptApp', 'Session', 'Logger', 'HtmlService', 'ContentService', 'MimeType'];

export class AppRuntime {
  cache = new MemoryCache();
  private factory: Function | null = null;
  private services: any[] = [];
  private current: Instance | null = null;
  private uploads = new Map<string, { file: string; size: number; got: number; at: number }>();
  /** Chats a queued Telegram message could not reach, and how many runs in a row (see fetchAll below). */
  private unreached = new Map<string, number>();
  names: string[] = [];

  constructor(public wb: Workbook, public opts: AppOptions) {}

  get id(): string { return this.opts.id; }
  get installed(): boolean { return !!this.factory; }
  private get propScope(): string { return 'prop:' + this.opts.id; }
  get triggerScope(): string { return 'trigger:' + this.opts.id; }
  private filesDir(): string { return path.join(config.dataDir, 'media', this.opts.id); }
  publicUrl(): string { return config.publicUrl + '/' + this.opts.id; }

  triggers(): Trigger[] { return listTriggers(this.wb, this.triggerScope); }

  load(): void {
    const dir = this.opts.dir;
    if (!fs.existsSync(dir)) return;
    const skip = new Set(this.opts.skip || []);
    const files = fs.readdirSync(dir).filter((f) => /\.(js|gs)$/.test(f) && !skip.has(f)).sort();
    if (!files.length) return;
    let src = '';
    const names = new Set<string>();
    for (const f of files) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of text.matchAll(/^function\s+([A-Za-z_$][\w$]*)\s*\(/gm)) names.add(m[1]);
      src += '\n// ---- ' + f + '\n' + text + '\n';
    }
    this.names = Array.from(names);
    /* The trailing object is the only way out of the scope: every top-level
       function by name, and an eval that sees the project's variables (the
       page template's <?!= ... ?> expressions need it). */
    const tail = '\nreturn { fns: {' + this.names.map((n) => JSON.stringify(n) + ': ' + n).join(', ') +
      '}, ev: function (__src) { return eval(__src); } };';
    this.factory = new Function(...SERVICE_NAMES, src + tail + '\n//# sourceURL=legacy-' + this.opts.id + '.js');
    this.services = this.makeServices();
  }

  has(fn: string): boolean { return this.names.indexOf(fn) !== -1; }

  /** Call one of the project's functions. Synchronous; the caller commits the store. */
  call(fn: string, args: unknown[] = []): any {
    if (!this.factory) throw new Error(this.opts.title + ' is not installed.');
    const inst = this.factory(...this.services) as Instance;
    this.current = inst;
    const f = inst.fns[fn];
    if (typeof f !== 'function') throw new Error('No such function: ' + fn);
    return f.apply(null, args);
  }

  /** Evaluate an expression inside the project's scope (maintenance and tests). */
  evalIn(src: string): any {
    if (!this.factory) throw new Error(this.opts.title + ' is not installed.');
    const inst = this.factory(...this.services) as Instance;
    this.current = inst;
    return inst.ev(src);
  }

  /* ------------------------------------------------------- platform -- */

  private makeServices(): any[] {
    const self = this;
    const cache = this.cache;
    const props = makeProperties(this.wb, this.propScope);

    const output = (kind: string, content: string) => {
      const o: any = {
        _kind: kind, _content: String(content),
        getContent: () => o._content,
        setMimeType(m: string) { o._kind = m === 'JSON' ? 'json' : 'text'; return o; },
        setTitle(t: string) { o._title = t; return o; },
        addMetaTag(name: string, value: string) { (o._meta = o._meta || []).push([name, value]); return o; },
        setXFrameOptionsMode: () => o, setFaviconUrl: () => o, setSandboxMode: () => o
      };
      return o;
    };
    const readHtml = (name: string) => {
      const f = path.join(this.opts.dir, path.basename(String(name)) + '.html');
      if (!fs.existsSync(f)) throw new Error('No HTML file named ' + name);
      return fs.readFileSync(f, 'utf8');
    };
    const HtmlService = {
      XFrameOptionsMode: { ALLOWALL: 'ALLOWALL', DEFAULT: 'DEFAULT' },
      SandboxMode: { IFRAME: 'IFRAME' },
      createHtmlOutput: (html: string) => output('html', html || ''),
      createHtmlOutputFromFile: (name: string) => output('html', readHtml(name)),
      /* Apps Script templates: <?!= expr ?> prints the value as it is,
         <?= expr ?> prints it escaped. Only those two forms are used. */
      createTemplateFromFile: (name: string) => {
        const tpl: any = {
          evaluate() {
            const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
            /* Values the code put on the template (t.deep = ...) are names the page can print. */
            const keys = Object.keys(tpl).filter((k) => k !== 'evaluate' && /^[A-Za-z_$][\w$]*$/.test(k));
            const vals = keys.map((k) => tpl[k]);
            const html = readHtml(name).replace(/<\?(!?)=([\s\S]*?)\?>/g, (_m, raw: string, expr: string) => {
              const f = self.current!.ev('(function (' + keys.join(', ') + ') { return (' + expr.trim().replace(/;$/, '') + '); })');
              const v = String(f.apply(null, vals));
              return raw ? v : esc(v);
            });
            return output('html', html);
          }
        };
        return tpl;
      }
    };

    /* Files. Each gets an id and lives at /files/d/<id>/<name> — the same
       "/d/<id>" shape as a Drive link, which is how the page finds the id. */
    const fileOf = (id: string) => {
      const dir = path.join(self.filesDir(), id);
      const name = fs.existsSync(dir) ? (fs.readdirSync(dir).filter((n) => !n.startsWith('.'))[0] || '') : '';
      if (!name) throw new Error('File not found.');
      const file: any = {
        getId: () => id,
        getName: () => name,
        getUrl: () => config.publicUrl + '/files/d/' + id + '/' + encodeURIComponent(name),
        setSharing: () => file, setName: () => file, setTrashed: () => file
      };
      return file;
    };
    const newFile = (name: string, buf: Buffer, generated = false) => {
      fs.mkdirSync(self.filesDir(), { recursive: true });
      needDiskSpace(self.filesDir());
      const id = crypto.randomBytes(18).toString('base64url');
      const dir = path.join(self.filesDir(), id);
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(name || 'file').replace(/[\\/\u0000-\u001f<>:"|?*]+/g, '_').replace(/^\.+/, '_').slice(0, 140) || 'file';
      fs.writeFileSync(path.join(dir, safe), buf);
      /* Made by the app itself (a printable slip), not uploaded by a person. */
      if (generated) fs.writeFileSync(path.join(dir, '.generated'), '');
      return id;
    };
    /* An upload that was started and never finished: forget it and its part-file. */
    const sweepUploads = () => {
      const old = Date.now() - 2 * 3600 * 1000;
      for (const [id, up] of self.uploads) {
        if (up.at > old) continue;
        self.uploads.delete(id);
        try { fs.rmSync(path.dirname(up.file), { recursive: true, force: true }); } catch { /* already gone */ }
      }
    };
    const folder: any = {
      getId: () => 'uploads', getName: () => this.opts.title + ' — Uploads', getUrl: () => '',
      createFile(blob: any) {
        let name = blob.getName(), buf: Buffer = blob._buf, generated = false;
        if (blob._printAs === 'application/pdf' && /html/.test(blob.getContentType())) {
          name = name.replace(/\.pdf$/i, '') + '.html';
          buf = Buffer.concat([buf, Buffer.from('<script>addEventListener("load",function(){setTimeout(function(){print()},300)})</script>')]);
          generated = true;
        }
        return fileOf(newFile(name, buf, generated));
      },
      setSharing: () => folder
    };
    const DriveApp = {
      Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK', ANYONE: 'ANYONE', DOMAIN_WITH_LINK: 'DOMAIN_WITH_LINK', PRIVATE: 'PRIVATE' },
      Permission: { VIEW: 'VIEW', EDIT: 'EDIT' },
      getFolderById: () => folder,
      createFolder: () => folder,
      getRootFolder: () => folder,
      getFileById: (id: string) => fileOf(String(id))
    };

    /* Large files went to Drive through its resumable-upload address, a piece
       at a time. The same two requests are answered here, into the file store. */
    const fetch = (url: string, o: any = {}) => {
      const reply = (code: number, text: string, headers: Record<string, string> = {}) => ({
        getResponseCode: () => code, getContentText: () => text, getHeaders: () => headers, getAllHeaders: () => headers
      });
      if (/googleapis\.com\/upload\/drive\/v3\/files\?uploadType=resumable/.test(url)) {
        let meta: any = {};
        try { meta = JSON.parse(o.payload || '{}'); } catch { /* unnamed */ }
        sweepUploads();
        if (self.uploads.size >= 200) return reply(503, '{"error":"Too many uploads in progress. Try again in a few minutes."}');
        const size = Number((o.headers || {})['X-Upload-Content-Length']) || 0;
        if (size > 2 * 1024 * 1024 * 1024) return reply(413, '{"error":"That file is too large."}');
        const id = newFile(meta.name || 'file', Buffer.alloc(0));
        const dir = path.join(self.filesDir(), id);
        self.uploads.set(id, { file: path.join(dir, fs.readdirSync(dir)[0]), size, got: 0, at: Date.now() });
        return reply(200, '', { Location: 'local-upload://' + id });
      }
      if (url.startsWith('local-upload://')) {
        const id = url.slice('local-upload://'.length);
        const up = self.uploads.get(id);
        if (!up) return reply(404, '{}');
        const bytes: ArrayLike<number> = o.payload && typeof o.payload === 'object' && typeof o.payload.length === 'number' ? o.payload : [];
        if (up.got + bytes.length > Math.max(up.size, 1) + 1024) { self.uploads.delete(id); return reply(400, '{"error":"More data than the upload announced."}'); }
        fs.appendFileSync(up.file, bytesToBuffer(bytes));
        up.got += bytes.length;
        up.at = Date.now();
        if (up.got < up.size) return reply(308, '');
        self.uploads.delete(id);
        return reply(200, JSON.stringify({ id }));
      }
      return UrlFetchApp.fetch(url, o);
    };

    /* fetchAll is how Container Tracker sends its queued Telegram messages
       (Notify.js flushQueue_): new tasks, deadlines, approvals, reminders. It
       takes them off its queue first and sends them all at once, so a message
       that cannot reach Telegram at all (no network, no answer in time) would
       be lost. Such a message goes back on the app's queue here and is sent
       again at its next run; after three runs in a row it is given up. Both
       are said in the server's log. An answer from Telegram, even a refusal
       (the person blocked the bot), is an answer: that message is done. */
    const TG_SEND = /^https:\/\/api\.telegram\.org\/bot[^/?]+\/sendMessage\b/;
    const fetchAll = (requests: any[]) => {
      const list = (Array.isArray(requests) ? requests : []).map((r) => (typeof r === 'string' ? { url: r } : (r || {})));
      const message = (r: any): { c: string; t: string } | null => {
        if (!TG_SEND.test(String(r.url || '')) || typeof r.payload !== 'string') return null;
        try { const p = JSON.parse(r.payload); return p && p.chat_id && p.text ? { c: String(p.chat_id), t: String(p.text) } : null; } catch { return null; }
      };
      let failed = '';
      const out = fetchAllSettled(list).map((s, i) => {
        const m = message(list[i]);
        if (s.error === undefined) { if (m) self.unreached.delete(m.c); return s.response; }
        if (!m || !self.has('queueMsg_')) { failed = failed || s.error; return null; }
        const runs = (self.unreached.get(m.c) || 0) + 1;
        if (runs >= 3) {
          self.unreached.delete(m.c);
          console.warn('[' + self.opts.id + '] a Telegram message could not be sent in three runs and is given up: ' + s.error);
        } else {
          self.unreached.set(m.c, runs);
          props.setProperty('NQ_' + Date.now() + '_' + Math.floor(Math.random() * 1e6), JSON.stringify(m));
          console.warn('[' + self.opts.id + '] a Telegram message could not be sent and is kept for the next run: ' + s.error);
        }
        const text = JSON.stringify({ ok: false, description: s.error });
        return { getResponseCode: () => 599, getContentText: () => text, getHeaders: () => ({}), getAllHeaders: () => ({}) };
      });
      /* Anything else that failed is an error, as it is in Apps Script. */
      if (failed) throw new Error(failed);
      return out;
    };

    const byName: Record<string, any> = {
      SpreadsheetApp: makeSpreadsheetApp(this.wb, this.opts.id, this.opts.title),
      CacheService: { getScriptCache: () => cache, getUserCache: () => cache, getDocumentCache: () => cache },
      PropertiesService: { getScriptProperties: () => props, getUserProperties: () => props, getDocumentProperties: () => props },
      LockService,
      Utilities: Object.assign({}, Utilities, {
        newBlob(data: ArrayLike<number> | string, contentType?: string, name?: string) {
          const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : bytesToBuffer(data);
          return makeBlob(buf, contentType || 'application/octet-stream', name || 'file');
        }
      }),
      UrlFetchApp: { fetch, fetchAll },
      DriveApp,
      ScriptApp: makeScriptApp(this.wb, this.triggerScope, () => this.publicUrl()),
      Session, Logger, HtmlService,
      ContentService: { MimeType: { JSON: 'JSON', TEXT: 'TEXT' }, createTextOutput: (s: string) => output('text', s === undefined ? '' : s) },
      MimeType: { JPEG: 'image/jpeg', PNG: 'image/png', PDF: 'application/pdf', PLAIN_TEXT: 'text/plain', HTML: 'text/html' }
    };
    return SERVICE_NAMES.map((n) => byName[n]);
  }
}
