/**
 * Telegram reports: what is switched on, who gets it, and when it goes.
 *
 *   polishing, pending, costing   every morning at 08:30, for the production /
 *                                 Q.C. day that ended at 08:00 (yesterday)
 *   production                    once per production day, as soon as 90% of
 *                                 its slabs have Q.C. (checked every 10 minutes,
 *                                 only for days whose night shift has ended)
 *
 * Settings and what has been sent live in the kv store (scope "reports"), so
 * they travel with a full backup. A send that reaches nobody (Telegram or the
 * internet down) is tried again, up to three times 15 minutes apart; once it
 * reaches anyone it is recorded as sent and never repeated.
 *
 * The production report looks back at most PROD_LOOKBACK_DAYS from the day it
 * was switched on, so switching it on does not send a report for every day in
 * the plant's history at once.
 */
import { rt, wb, commit } from '../app.js';
import { buildReport, qcProgress, type Built, type ReportKind } from './build.js';
import { reportsToken, explainTelegram, TELEGRAM_API } from './bot.js';
import { isPausedToken } from './pause.js';

const PAUSED = 'not sent: Telegram notifications are paused (admin panel, Telegram & Reports)';
import { readSlabs, currentShiftDay, addDays, isoDay } from './data.js';

export const KINDS: ReportKind[] = ['polishing', 'production', 'pending', 'costing'];
const DAILY: ReportKind[] = ['polishing', 'pending', 'costing'];
const SCOPE = 'reports';
export const SEND_AT = { h: 8, m: 30 };
export const PROD_THRESHOLD = 0.9;
const PROD_LOOKBACK_DAYS = 7;
const PROD_EVERY_MS = 10 * 60 * 1000;
const LOG_KEEP = 60;

export interface ReportConfig { on: boolean; to: string[] }
export type Config = Record<ReportKind, ReportConfig>;
export interface LogEntry { at: string; kind: ReportKind; day: string; to: string[]; ok: boolean; note: string; by?: string }
/* tries: "kind|day" -> attempts so far and when the last one was. */
interface State { daily: Partial<Record<ReportKind, string>>; prodSince: string; prodSent: Record<string, string>; log: LogEntry[];
  tries: Record<string, { n: number; at: number }> }
export const MAX_TRIES = 3;
/* Overridable for tests only. */
const RETRY_MS = Number(process.env.REPORTS_RETRY_MS) || 15 * 60 * 1000;

function readJson<T>(key: string, dflt: T): T {
  try { const v = wb.kvGet(SCOPE, key); return v ? { ...dflt, ...JSON.parse(v) } : dflt; } catch { return dflt; }
}
export function getConfig(): Config {
  const c = readJson<any>('config', {});
  const out = {} as Config;
  for (const k of KINDS) out[k] = { on: !!(c[k] && c[k].on), to: Array.isArray(c[k] && c[k].to) ? c[k].to.map(String) : [] };
  return out;
}
export function getState(): State {
  return readJson<State>('state', { daily: {}, prodSince: '', prodSent: {}, log: [], tries: {} });
}
function putState(s: State): void { wb.kvSet(SCOPE, 'state', JSON.stringify(s)); }

/** Save settings. Switching the production report on starts its look-back from today. */
export async function setConfig(next: Config): Promise<Config> {
  const was = getConfig();
  await commit(() => {
    wb.kvSet(SCOPE, 'config', JSON.stringify(next));
    if (next.production.on && !was.production.on) {
      const s = getState();
      s.prodSince = addDays(currentShiftDay(), -PROD_LOOKBACK_DAYS);
      putState(s);
    }
  });
  return getConfig();
}

/* ------------------------------------------------------------ people -- */
export interface Person { username: string; display: string; chatId: string; active: boolean }
export function people(): Person[] {
  const name = String((rt.global('FORMS_CFG') || {}).USERS_TAB || 'App Users');
  const t = wb.tab(name);
  if (!t) return [];
  const head = (t.rows[0] || []).map((h) => String(h == null ? '' : h).trim());
  const chatCol = head.indexOf('Telegram Chat ID') + 1;
  const out: Person[] = [];
  for (let r = 2; r <= t.lastRow(); r++) {
    const username = String(t.get(r, 1) || '').trim();
    if (!username) continue;
    out.push({ username, display: String(t.get(r, 2) || username).trim(),
      chatId: chatCol ? String(t.get(r, chatCol) || '').trim() : '',
      active: String(t.get(r, 6) || '').trim().toUpperCase() !== 'NO' });
  }
  return out;
}

/* ---------------------------------------------------------- telegram -- */
/** Ready to send: the reports bot, or the grade bot while no reports bot is set. */
export function botReady(): boolean { return !!reportsToken(); }
async function sendPdf(chatId: string, b: Built): Promise<string> {
  const token = reportsToken();
  if (!token) return 'no Telegram bot is set up (admin panel: Telegram reports, Reports bot)';
  const fd = new FormData();
  fd.append('chat_id', chatId);
  fd.append('caption', b.caption.slice(0, 1000));
  fd.append('document', new Blob([new Uint8Array(b.pdf)], { type: 'application/pdf' }), b.filename);
  try {
    const res = await fetch(TELEGRAM_API + '/bot' + token + '/sendDocument', { method: 'POST', body: fd, signal: AbortSignal.timeout(30000) });
    const j: any = await res.json().catch(() => null);
    return j && j.ok ? '' : explainTelegram((j && j.description) || 'HTTP ' + res.status);
  } catch (e: any) { return 'Telegram could not be reached: ' + String(e && e.message || e); }
}

/** Build one report and send it to everyone set up for it. */
export async function deliver(kind: ReportKind, day: string, by?: string): Promise<LogEntry> {
  const cfg = getConfig()[kind];
  const all = people();
  const entry: LogEntry = { at: new Date().toISOString(), kind, day, to: [], ok: false, note: '', ...(by ? { by } : {}) };
  const problems: string[] = [];
  try {
    if (!cfg.to.length) throw new Error('nobody is chosen to receive it');
    if (isPausedToken(reportsToken())) throw new Error(PAUSED);
    const built = buildReport(kind, day);
    for (const u of cfg.to) {
      const p = all.find((x) => x.username.toLowerCase() === u.toLowerCase());
      if (!p || !p.active) { problems.push(u + ': no such active user'); continue; }
      if (!p.chatId) { problems.push(p.display + ': has not connected Telegram'); continue; }
      const err = await sendPdf(p.chatId, built);
      if (err) problems.push(p.display + ': ' + err); else entry.to.push(p.display);
    }
    entry.ok = entry.to.length > 0;
  } catch (e: any) {
    problems.push(String(e && e.message || e));
  }
  entry.note = problems.join('; ');
  await commit(() => { const s = getState(); s.log = [entry, ...s.log].slice(0, LOG_KEEP); putState(s); });
  return entry;
}

/* ---------------------------------------------------------- schedule -- */
let busy = false, lastProdCheck = 0;

/**
 * One scheduled send, retried when it reached nobody: Telegram down, or the
 * internet out at 08:30, must not cost the day's report. Up to MAX_TRIES,
 * RETRY_MS apart; then it is given up and the failure stays in the log. As
 * soon as anyone has it, `done` marks it sent, so nobody gets it twice. The
 * attempt is counted before it is made, so a restart mid-send cannot loop.
 * Returns null when it is not yet time for the next try.
 */
async function attempt(kind: ReportKind, day: string, done: () => void): Promise<LogEntry | null> {
  const key = kind + '|' + day;
  const t = getState().tries[key];
  if (t && (t.n >= MAX_TRIES || Date.now() - t.at < RETRY_MS)) return null;
  const n = (t ? t.n : 0) + 1;
  await commit(() => {
    const s = getState();
    /* Keep only recent counters: a key per report per day otherwise piles up. */
    const cut = addDays(isoDay(new Date()), -14);
    for (const k of Object.keys(s.tries)) if (k.split('|')[1] < cut) delete s.tries[k];
    s.tries[key] = { n, at: Date.now() };
    putState(s);
  });
  const e = await deliver(kind, day);
  /* Paused: this one is lost, as the resume message tells everyone. Not retried. */
  if (e.note === PAUSED) { await commit(() => { done(); }); return e; }
  if (e.ok || n >= MAX_TRIES) {
    await commit(() => { done(); });
    if (!e.ok) e.note = (e.note ? e.note + '; ' : '') + 'gave up after ' + MAX_TRIES + ' tries';
  } else e.note = (e.note ? e.note + '; ' : '') + 'will try again in 15 minutes (' + n + ' of ' + MAX_TRIES + ')';
  /* deliver() logged it before the note was known: put the note on that line. */
  await commit(() => { const s = getState(); const l = s.log.find((x) => x.at === e.at && x.kind === e.kind); if (l) { l.note = e.note; putState(s); } });
  return e;
}

/** Called by the scheduler every few seconds; does something only when due. */
export async function reportsTick(log: { warn: (o: any, m: string) => void }): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const cfg = getConfig();
    const now = new Date();
    if (now.getHours() * 60 + now.getMinutes() >= SEND_AT.h * 60 + SEND_AT.m) {
      const day = addDays(isoDay(now), -1);
      for (const kind of DAILY) {
        if (!cfg[kind].on || getState().daily[kind] === day) continue;
        const e = await attempt(kind, day, () => { const s = getState(); s.daily[kind] = day; putState(s); });
        if (e && (!e.ok || e.note)) log.warn({ report: kind, day, note: e.note }, 'telegram report');
      }
    }
    if (cfg.production.on && Date.now() - lastProdCheck >= PROD_EVERY_MS) {
      lastProdCheck = Date.now();
      const s = getState();
      const since = s.prodSince || addDays(currentShiftDay(), -PROD_LOOKBACK_DAYS);
      const today = currentShiftDay();
      const slabs = readSlabs();
      const days = [...new Set(slabs.map((x) => x.day))].filter((d) => d >= since && d < today && !s.prodSent[d]).sort();
      for (const d of days) {
        const p = qcProgress(d, slabs);
        if (!p.total || p.done / p.total < PROD_THRESHOLD) continue;
        const e = await attempt('production', d, () => { const st = getState(); st.prodSent[d] = new Date().toISOString(); putState(st); });
        if (e && (!e.ok || e.note)) log.warn({ report: 'production', day: d, note: e.note }, 'telegram report');
      }
    }
  } catch (e: any) {
    log.warn({ err: String(e && e.message || e) }, 'telegram reports');
  } finally { busy = false; }
}

/** For the admin page: production days and how far their Q.C. has got. */
export function productionDays(limit = 14): { day: string; total: number; done: number; sent: string }[] {
  const slabs = readSlabs(), s = getState(), today = currentShiftDay();
  const days = [...new Set(slabs.map((x) => x.day))].filter((d) => d < today).sort().reverse().slice(0, limit);
  return days.map((d) => ({ day: d, ...qcProgress(d, slabs), sent: s.prodSent[d] || '' }));
}
