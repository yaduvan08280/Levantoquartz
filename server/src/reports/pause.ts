/**
 * Pausing a bot's notifications, for maintenance.
 *
 * Pausing first sends everyone the bot normally writes to a last message
 * ("notifications are paused: the app is in maintenance"), then holds
 * everything the bot would send: grade alerts, reports, Marketing's and the
 * Tracker's alerts. Held means dropped, not queued: resuming sends "live
 * again, some notifications were missed, please check the app" and carries on
 * from there. The help chatbot, paused, answers that it is in maintenance.
 *
 * Every app sends through UrlFetchApp (gate in gas/services.ts) or through
 * the server's own senders, which ask isPaused() first.
 */
import { rt, wb, commit, apps } from '../app.js';
import { setTelegramGate } from '../gas/services.js';
import { TELEGRAM_API, tokenOf, BOT_IDS, type BotId } from './bot.js';
import { getConfig, people } from './index.js';

const SCOPE = 'telegram', KEY = 'pause';
interface Paused { at: string; by: string }
type State = Partial<Record<BotId, Paused>>;

export const BOT_LABEL: Record<BotId, string> = {
  grade: 'Slabworks grade alerts', reports: 'Slabworks reports', chat: 'Slabworks help chatbot',
  marketing: 'Domestic Marketing', tracker: 'Container Tracker', store: 'Store and purchase', quote: 'Store quotations'
};
const PAUSE_TEXT = (id: BotId) => '⏸ <b>' + BOT_LABEL[id] + '</b>: notifications are paused, as the app is in maintenance. ' +
  'You will get a message here as soon as they are back.';
const RESUME_TEXT = (id: BotId) => '✅ <b>' + BOT_LABEL[id] + '</b>: notifications are now live. ' +
  'Some notifications were lost while they were paused, so please check the app once.';
export const CHAT_PAUSED_TEXT = 'I am paused while the app is in maintenance. Please ask again once it is back.';

function state(): State { try { return JSON.parse(wb.kvGet(SCOPE, KEY) || '{}'); } catch { return {}; } }
async function put(s: State): Promise<void> { await commit(() => wb.kvSet(SCOPE, KEY, JSON.stringify(s))); }

/* The paused bots' tokens, kept current by refresh(): the gate runs inside the
   apps' own calls and must not read the apps from there. */
let pausedTokens = new Map<string, BotId>();
const dropped: Partial<Record<BotId, number>> = {};
export function refreshPaused(): void {
  const s = state(), m = new Map<string, BotId>();
  for (const id of BOT_IDS) if (s[id]) { const t = tokenOf(id); if (t) m.set(t, id); }
  pausedTokens = m;
}
/** Is this token's bot paused? Also counts what was dropped, for the resume note. */
export function isPausedToken(token: string, count = false): boolean {
  const id = pausedTokens.get(token);
  if (id && count) dropped[id] = (dropped[id] || 0) + 1;
  return !!id;
}
export function installPauseGate(): void {
  refreshPaused();
  setTelegramGate((token, method) => /^(send(?!ChatAction)|edit|forward|copy)/.test(method) && isPausedToken(token, true));
}

/** Who a bot writes to: chat ids, once each. */
function audience(id: BotId): string[] {
  const out = new Set<string>();
  try {
    if (id === 'grade') for (const p of rt.call('fAlertAudience_', []) as any[]) { if (p.chatId) out.add(String(p.chatId)); }
    if (id === 'reports') {
      const cfg = getConfig(), want = new Set<string>();
      for (const k of Object.keys(cfg) as (keyof typeof cfg)[]) if (cfg[k].on) for (const u of cfg[k].to) want.add(u.toLowerCase());
      for (const p of people()) if (p.active && p.chatId && want.has(p.username.toLowerCase())) out.add(p.chatId);
    }
    const app = (n: string) => apps.find((a) => a.id === n && a.installed && wb.tabsOf(a.id).length > 0);
    if (id === 'marketing' && app('marketing')) for (const c of app('marketing')!.evalIn("load_('users').filter(function (u) { return u.active && u.tgChat; }).map(function (u) { return String(u.tgChat); })") as string[]) out.add(c);
    if (id === 'tracker' && app('tracker')) for (const c of app('tracker')!.evalIn('(_users = null, loadUsers_()).filter(function (u) { return u.active && u.telegramChatId; }).map(function (u) { return String(u.telegramChatId); })') as string[]) out.add(c);
  } catch { /* that app is not readable right now */ }
  return [...out];
}
async function broadcast(id: BotId, text: string): Promise<{ sent: number; failed: number }> {
  const token = tokenOf(id), r = { sent: 0, failed: 0 };
  if (!token || id === 'chat') return r;
  for (const chat of audience(id)) {
    try {
      const res = await fetch(TELEGRAM_API + '/bot' + token + '/sendMessage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true })
      });
      const j: any = await res.json().catch(() => null);
      if (j && j.ok) r.sent++; else r.failed++;
    } catch { r.failed++; }
  }
  return r;
}

export function pauseStatus(): Record<BotId, { set: boolean; paused: Paused | null; reach: number }> {
  const s = state();
  return Object.fromEntries(BOT_IDS.map((id) => [id, { set: !!tokenOf(id), paused: s[id] || null, reach: id === 'chat' ? 0 : audience(id).length }])) as any;
}

export interface PauseResult { bot: BotId; label: string; sent: number; failed: number; lost?: number }
/** Pause or resume one bot, or 'all' that are set. Only bots that change are messaged. */
export async function setPaused(which: BotId | 'all', paused: boolean, by: string): Promise<PauseResult[]> {
  const ids = (which === 'all' ? BOT_IDS : [which]).filter((id) => tokenOf(id));
  if (!ids.length) throw new Error(which === 'all' ? 'No bot is set up.' : 'That bot is not set up.');
  const out: PauseResult[] = [];
  for (const id of ids) {
    const s = state();
    if (!!s[id] === paused) continue;
    if (paused) {
      const r = await broadcast(id, PAUSE_TEXT(id));      // the last message, while it can still go out
      s[id] = { at: new Date().toISOString(), by };
      await put(s); refreshPaused(); dropped[id] = 0;
      out.push({ bot: id, label: BOT_LABEL[id], ...r });
    } else {
      delete s[id];
      await put(s); refreshPaused();
      const r = await broadcast(id, RESUME_TEXT(id));
      out.push({ bot: id, label: BOT_LABEL[id], ...r, lost: dropped[id] || 0 });
      dropped[id] = 0;
    }
  }
  return out;
}
/** A bot that was removed is no longer paused. */
export async function forgetPause(id: BotId): Promise<void> {
  const s = state();
  if (s[id]) { delete s[id]; await put(s); }
  refreshPaused();
}
