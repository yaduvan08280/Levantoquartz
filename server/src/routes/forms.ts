/**
 * The forms app: its page, and the calls the page makes.
 *
 * The page is the original one (legacy/FormsPage.html with its stylesheet and
 * script), byte for byte. It reached the server through Apps Script's
 * google.script.run bridge; a few lines put in front of it provide that same
 * object over plain HTTP, so nothing in the page had to change.
 */
import { Attempt, TOO_MANY, tooSoon } from '../throttle.js';
import { prepare, settle } from '../passwords.js';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { rt, run, wb } from '../app.js';
import { ssoSnippet, switcherSnippet } from './sso.js';
import { PHONE_CSS } from './phone.js';
import * as labels from '../dispatch/labelqueue.js';

const BRIDGE = `<script>
/* google.script.run, over HTTP. Same calling convention, same callbacks. */
(function () {
  function runner(ok, fail) {
    return new Proxy({}, {
      get: function (_t, name) {
        if (name === 'withSuccessHandler') return function (f) { return runner(f, fail); };
        if (name === 'withFailureHandler') return function (f) { return runner(ok, f); };
        if (name === 'withUserObject') return function () { return runner(ok, fail); };
        return function () {
          var args = [].slice.call(arguments);
          fetch('/api/run/' + encodeURIComponent(String(name)), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(args),
            credentials: 'same-origin'
          }).then(function (r) {
            return r.json().catch(function () { throw new Error('The server gave an unreadable answer (HTTP ' + r.status + ').'); });
          }).then(function (j) {
            if (j && j.ok) { if (ok) ok(j.result === undefined ? null : j.result); }
            else if (fail) fail(new Error((j && j.error) || 'The server could not be reached.'));
          }).catch(function (e) { if (fail) fail(e instanceof Error ? e : new Error(String(e))); });
        };
      }
    });
  }
  window.google = { script: { run: runner(null, null) } };
})();
</script>`;

function lateBundleSlabs(bundle: string): string[] {
  const t = wb.tab('Bundles');
  const want = bundle.trim().toUpperCase();
  if (!t || !want) return [];
  const head = t.rows[0] || [];
  for (let c = 4; c <= head.length; c++) {
    if (String(head[c - 1] === null || head[c - 1] === undefined ? '' : head[c - 1]).trim().toUpperCase() !== want) continue;
    const out: string[] = [];
    for (let r = 2; r <= t.lastRow(); r++) { const v = String(t.get(r, c) || '').trim(); if (v && out.indexOf(v) === -1) out.push(v); }
    return out;
  }
  return [];
}

/* Says what became of a saved Q.C. entry's barcode labels. */
const QC_LABELS = '\n<script src="/qc-labels.js"></script>';

let template: { head: string; tail: string } | null = null;

function escHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[c]);
}

function buildTemplate(): { head: string; tail: string } {
  const read = (f: string) => fs.readFileSync(path.join(config.legacyDir, f), 'utf8');
  let page = read('FormsPage.html');
  const title = String((rt.global('FORMS_CFG') || {}).APP_TITLE || 'Slabworks Production Forms');
  page = page.replace(/<\?!=\s*formsInclude\('FormsCss'\);?\s*\?>/, () => '<title>' + escHtml(title) + '</title>\n' + ssoSnippet('forms') + '\n' + read('FormsCss.html'));
  page = page.replace(/<\?!=\s*formsInclude\('FormsJs'\);?\s*\?>/, () => PHONE_CSS.forms + switcherSnippet('forms') + '\n' + BRIDGE + '\n' + read('FormsJs.html') + QC_LABELS);
  const marker = /<\?!=\s*deepLink\s*\?>/;
  const m = marker.exec(page);
  if (!m) throw new Error('FormsPage.html: deep-link marker not found');
  return { head: page.slice(0, m.index), tail: page.slice(m.index + m[0].length) };
}

/** A saved Q.C. entry puts the slab's three labels in the label printer's queue. The entry stands whatever becomes of them. */
async function queueLabels(args: unknown[], log: (e: unknown) => void): Promise<{ slab: string; printer: string; ready: number; per: number } | null> {
  try {
    const slab = String((args[2] as any)?.slab || '').replace(/\s+/g, '').toUpperCase();
    if (!slab) return null;
    /* The phone sends the same number again when it retries an entry: its labels print once. */
    await labels.add([{ id: args[3] ? 'qc:' + String(args[3]).slice(0, 80) : undefined, slab }], String((rt.call('fRequireSession_', [args[0]]) as any).username));
    const p = labels.printer();
    return { slab, printer: p.on ? 'on' : p.set ? 'off' : 'none', ready: labels.waiting().length % p.per, per: p.per };
  } catch (e) { log(e); return null; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function formsRoutes(app: FastifyInstance): Promise<void> {
  const page = async (req: any, reply: any) => {
    if (!template || process.env.NODE_ENV !== 'production') template = buildTemplate();
    const q = (req.query || {}) as Record<string, string>;
    const deep = JSON.stringify({
      form: String(q.form || ''), slab: String(q.slab || ''), alert: String(q.alert || '')
    }).replace(/</g, '\\u003c');
    reply.header('Cache-Control', 'no-cache').type('text/html; charset=utf-8');
    return template.head + deep + template.tail;
  };
  app.get('/', page);
  app.get('/forms', page);

  app.post('/api/run/:fn', { bodyLimit: config.maxBodyBytes }, async (req, reply) => {
    const fn = String((req.params as any).fn || '');
    reply.header('Cache-Control', 'no-store');
    /* Only the page's own API. Apps Script exposed every function in the
       project to the browser, the setup and password ones included. */
    if (!/^api_[A-Za-z0-9]+$/.test(fn) || !rt.has(fn)) {
      return { ok: false, error: 'Unknown call.' };
    }
    const args = Array.isArray(req.body) ? (req.body as unknown[]) : [];

    let attempt: Attempt | null = null;
    let typed: unknown;
    if (fn === 'api_login') {
      attempt = new Attempt(req.ip, args[0]);
      if (attempt.blocked) return { ok: true, result: { ok: false, error: TOO_MANY } };
      await sleep(250);                              // the pause the logic asks for on every sign-in
      typed = args[1];
      args[1] = await prepare(args[0], typed);       // see passwords.ts
    }
    /* These make the server call Telegram and wait for it; one person
       pressing the button over and over must not hold everyone else up. */
    if (/^api_telegram/.test(fn) && fn !== 'api_telegramStatus' && tooSoon(String(args[0] || req.ip), fn)) {
      return { ok: false, error: 'Give it a few seconds, then try again.' };
    }
    try {
      let result = await run(fn, args);
      /* The Trolley form reads the first sixty bundle columns. A bundle past
         them that was filled by mistake (BN61) must still be emptiable: its
         slabs are read here from its own column. */
      if (fn === 'api_bundleSlabs' && Array.isArray(result) && !result.length) result = lateBundleSlabs(String(args[1] || ''));
      if (fn === 'api_submit' && args[1] === 'qc' && result && (result as any).ok) {
        const l = await queueLabels(args, (e) => req.log.error(e, 'labels not queued'));
        if (l) result = { ...(result as any), labels: l };
      }
      if (attempt && result && (result as any).ok) { attempt.succeeded(); await settle(args[0], typed, String(args[1])); }
      return { ok: true, result: result === undefined ? null : result };
    } catch (e: any) {
      const msg = String((e && e.message) || e);
      if (!/sign in|session|assigned|not signed/i.test(msg)) req.log.warn({ fn, err: msg }, 'call failed');
      return { ok: false, error: msg };
    }
  });
}
