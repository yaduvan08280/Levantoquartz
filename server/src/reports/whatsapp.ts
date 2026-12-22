/**
 * WhatsApp, through Meta's WhatsApp Cloud API, next to Telegram.
 *
 * Everything the app starts on WhatsApp has to be an approved message
 * template, so the wording lives in WhatsApp Manager and only the blanks are
 * filled in here. Three templates, all category Utility:
 *
 *   daily_report    header: document · body "{{1}} for {{2}} is attached."
 *   grade_alert     body with {{1}} grade, {{2}} slab, {{3}} hours, and a
 *                   "Visit website" button whose URL ends in {{1}}:
 *                   <PUBLIC_URL>/exec?app=forms&form=gradeReport&{{1}}
 *   grade_handled   body "{{1}} (grade {{2}}) has been reported by {{3}}. ..."
 *
 * Settings (phone number ID, access token, template names) and each person's
 * WhatsApp number are kept in the kv store, scope "whatsapp", so they travel
 * with a full backup like the Telegram token does. The token is never sent
 * back to the browser.
 *
 * Grade alerts: the forms logic (FormsTelegram.gs) calls levWhatsApp_() when
 * it raises or closes an alert. That call must stay synchronous, so it only
 * queues the messages and says how many; they go out a moment later.
 */
import { wb, commit } from '../app.js';
import { randomUUID } from 'node:crypto';
import { people } from './data.js';

const SCOPE = 'whatsapp';
/* Overridable for tests only, so a test run never messages real people. */
const API = (process.env.WHATSAPP_API || 'https://graph.facebook.com').replace(/\/+$/, '');
const VERSION = process.env.WHATSAPP_GRAPH_VERSION || 'v23.0';

export interface WaSettings {
  phoneId: string; token: string; lang: string;
  tplReport: string; tplAlert: string; tplHandled: string;
  alertTo: string[];                // usernames who get grade alerts on WhatsApp
  /* Incoming messages (the assistant): Meta calls our webhook. The verify
     token is ours, typed into Meta once; the app secret proves a call came
     from Meta. */
  verifyToken: string; appSecret: string;
}
const DEFAULTS: WaSettings = { phoneId: '', token: '', lang: 'en', tplReport: 'daily_report', tplAlert: 'grade_alert', tplHandled: 'grade_handled', alertTo: [],
  verifyToken: '', appSecret: '' };

export function waSettings(): WaSettings {
  try { const v = wb.kvGet(SCOPE, 'settings'); return v ? { ...DEFAULTS, ...JSON.parse(v) } : { ...DEFAULTS }; } catch { return { ...DEFAULTS }; }
}
export function waReady(s = waSettings()): boolean { return !!(s.phoneId && s.token); }

/** For the browser: everything but the token, which only says whether it is set. */
export function waPublic() {
  const { token, appSecret, ...rest } = waSettings();
  return { ...rest, tokenSet: !!token, tokenEnd: token ? token.slice(-4) : '', secretSet: !!appSecret };
}
export async function waSave(next: Partial<WaSettings> & { token?: string }): Promise<void> {
  const was = waSettings();
  const s: WaSettings = {
    phoneId: String(next.phoneId ?? was.phoneId).replace(/\D/g, ''),
    /* An empty token box means "keep the one saved". */
    token: next.token && String(next.token).trim() ? String(next.token).trim() : was.token,
    lang: String(next.lang || was.lang).trim() || 'en',
    tplReport: String(next.tplReport || was.tplReport).trim(),
    tplAlert: String(next.tplAlert || was.tplAlert).trim(),
    tplHandled: String(next.tplHandled || was.tplHandled).trim(),
    alertTo: Array.isArray(next.alertTo) ? next.alertTo.map(String) : was.alertTo,
    /* Made once, then kept: Meta has to be given the same one. */
    verifyToken: was.verifyToken || randomUUID().replace(/-/g, ''),
    appSecret: next.appSecret && String(next.appSecret).trim() ? String(next.appSecret).trim() : was.appSecret
  };
  await commit(() => wb.kvSet(SCOPE, 'settings', JSON.stringify(s)));
}

/* ------------------------------------------------------------ numbers -- */
/** username -> number in international form, digits only (919876543210). */
export function waNumbers(): Record<string, string> {
  try { return JSON.parse(wb.kvGet(SCOPE, 'numbers') || '{}'); } catch { return {}; }
}
/** "98765 43210", "+91-98765-43210", "09876543210" -> "919876543210"; "" when it cannot be a number. */
export function normalNumber(v: unknown): string {
  let d = String(v == null ? '' : v).replace(/\D/g, '');
  if (!d) return '';
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;              // an Indian mobile without the country code
  return d.length >= 11 && d.length <= 15 ? d : '';
}
export async function waSetNumbers(map: Record<string, string>): Promise<void> {
  const out: Record<string, string> = {};
  for (const [u, n] of Object.entries(map)) { const d = normalNumber(n); if (d) out[u.toLowerCase()] = d; }
  await commit(() => wb.kvSet(SCOPE, 'numbers', JSON.stringify(out)));
}
export function numberOf(username: string): string { return waNumbers()[username.toLowerCase()] || ''; }
/** Whose number this is (a WhatsApp sender's wa_id, digits only), if anyone's. */
export function userByNumber(n: string): string {
  const d = normalNumber(n);
  for (const [u, x] of Object.entries(waNumbers())) if (x === d) return u;
  return '';
}

/* ---------------------------------------------------------------- api -- */
async function graph(path: string, body: FormData | object, s: WaSettings): Promise<any> {
  const isForm = body instanceof FormData;
  const res = await fetch(API + '/' + VERSION + '/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + s.token, ...(isForm ? {} : { 'Content-Type': 'application/json' }) },
    body: isForm ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  const j: any = await res.json().catch(() => null);
  if (!res.ok || !j || j.error) {
    const e = j && j.error;
    throw new Error(e ? (e.error_user_msg || e.message || 'error') + (e.code ? ' (code ' + e.code + ')' : '') : 'HTTP ' + res.status);
  }
  return j;
}
async function uploadPdf(pdf: Buffer, filename: string, s: WaSettings): Promise<string> {
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', 'application/pdf');
  fd.append('file', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }), filename);
  return String((await graph(s.phoneId + '/media', fd, s)).id);
}
async function sendTemplate(to: string, name: string, components: object[], s: WaSettings): Promise<void> {
  await graph(s.phoneId + '/messages', {
    messaging_product: 'whatsapp', to, type: 'template',
    template: { name, language: { code: s.lang }, components }
  }, s);
}
const text = (t: string) => ({ type: 'text', text: t.slice(0, 1000) });

/**
 * A plain message. Only allowed within 24 hours of the person's last message
 * to us, which is always the case for an answer to their question.
 */
export async function waSendText(to: string, body: string): Promise<void> {
  const s = waSettings();
  for (let i = 0; i < body.length; i += 4000)
    await graph(s.phoneId + '/messages', { messaging_product: 'whatsapp', to, type: 'text', text: { body: body.slice(i, i + 4000), preview_url: false } }, s);
}

/**
 * A report PDF to these people. The file is uploaded once and the same media
 * id goes to everyone. Returns who got it and what went wrong for whom.
 */
export async function waSendReport(usernames: string[], title: string, dayText: string, pdf: Buffer, filename: string)
  : Promise<{ to: string[]; problems: string[] }> {
  const s = waSettings(), out = { to: [] as string[], problems: [] as string[] };
  if (!usernames.length) return out;
  if (!waReady(s)) { out.problems.push('WhatsApp: not set up (admin panel, Reports, WhatsApp)'); return out; }
  const all = people();
  let media = '';
  try { media = await uploadPdf(pdf, filename, s); }
  catch (e: any) { out.problems.push('WhatsApp: the PDF could not be uploaded: ' + e.message); return out; }
  for (const u of usernames) {
    const p = all.find((x) => x.username.toLowerCase() === u.toLowerCase());
    const n = numberOf(u);
    const who = p ? p.display : u;
    if (!p || !p.active) { out.problems.push('WhatsApp ' + u + ': no such active user'); continue; }
    if (!n) { out.problems.push('WhatsApp ' + who + ': no number saved'); continue; }
    try {
      await sendTemplate(n, s.tplReport, [
        { type: 'header', parameters: [{ type: 'document', document: { id: media, filename } }] },
        { type: 'body', parameters: [text(title), text(dayText)] }
      ], s);
      out.to.push(who + ' (WhatsApp)');
    } catch (e: any) { out.problems.push('WhatsApp ' + who + ': ' + e.message); }
  }
  return out;
}

/**
 * A test, so the set-up can be proved before any report is due. It uses
 * "hello_world", the template Meta approves on every new WhatsApp account, so
 * it works before our own three templates are approved.
 */
export async function waTest(username: string): Promise<void> {
  const s = waSettings();
  if (!waReady(s)) throw new Error('enter the phone number ID and the access token, and save, first');
  const n = numberOf(username);
  if (!n) throw new Error('save a WhatsApp number for ' + username + ' first');
  await sendTemplate(n, 'hello_world', [], { ...s, lang: 'en_US' });
}

/* ------------------------------------------------------- grade alerts -- */
const queue: (() => Promise<void>)[] = [];
let draining = false;
async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try { while (queue.length) { try { await queue.shift()!(); } catch { /* logged in the job */ } } }
  finally { draining = false; }
}

/**
 * Called by the forms logic (synchronously) when it raises or closes an
 * alert. Queues the WhatsApp messages and returns a note for the alert row.
 */
function onAlert(kind: string, a: any): string {
  const s = waSettings();
  if (!waReady(s) || !s.alertTo.length) return '';
  const to = s.alertTo.map((u) => ({ u, n: numberOf(u) })).filter((x) => x.n);
  if (!to.length) return 'WhatsApp: nobody has a number';
  for (const { u, n } of to) {
    queue.push(async () => {
      try {
        if (kind === 'alert') {
          /* The button's URL is fixed in the template up to "gradeReport&";
             only what follows changes from alert to alert. */
          const link = String(a.link || '');
          const suffix = link.includes('gradeReport&') ? link.slice(link.indexOf('gradeReport&') + 'gradeReport&'.length)
            : 'slab=' + encodeURIComponent(a.slab) + '&alert=' + encodeURIComponent(a.id);
          await sendTemplate(n, s.tplAlert, [
            { type: 'body', parameters: [text(String(a.grade)), text(String(a.slab)), text(String(a.hours))] },
            { type: 'button', sub_type: 'url', index: '0', parameters: [text(suffix)] }
          ], s);
        } else {
          await sendTemplate(n, s.tplHandled, [{ type: 'body', parameters: [text(String(a.slab)), text(String(a.grade)), text(String(a.who))] }], s);
        }
      } catch (e: any) { console.warn('WhatsApp ' + kind + ' to ' + u + ' failed: ' + e.message); }
    });
  }
  setTimeout(() => { void drain(); }, 0);
  return 'WhatsApp: ' + to.length + ' queued';
}

/** Give the forms logic its hook. Called once at boot. */
export function installWhatsAppHook(): void {
  (globalThis as any).levWhatsApp_ = onAlert;
}
