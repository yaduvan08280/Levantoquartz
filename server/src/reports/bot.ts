/**
 * Which Telegram bot the reports and the assistant use.
 *
 *   grade reporting bot   the forms app's own (Menu > Notifications): link
 *                         codes, B/C grade alerts. Its token is the forms
 *                         logic's setting and is not touched here.
 *   reports bot           a second bot, set on the admin panel's Telegram
 *                         page: the four report PDFs; it also reads connecting
 *                         codes (assistant/telegram.ts). Until one is set,
 *                         reports use the grade bot.
 *   help chatbot bot      a third, set with the chatbot (assistant/index.ts).
 *
 * A person's private chat id is their Telegram user id, the same for every
 * bot, so the chat id saved when they linked through the grade bot reaches
 * them from the reports bot too, once they have pressed Start on it (a bot
 * may not write first to someone who has never opened it).
 */
import { rt, wb, run, commit, apps } from '../app.js';
import { isPausedToken } from './pause.js';

const SCOPE = 'reports';
/* Overridable for tests only, so a test run never messages real people. */
export const TELEGRAM_API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '');

interface Bot { token: string; username: string }
function saved(): Bot {
  try { const v = wb.kvGet(SCOPE, 'bot'); return v ? { token: '', username: '', ...JSON.parse(v) } : { token: '', username: '' }; }
  catch { return { token: '', username: '' }; }
}
export function formsToken(): string {
  try { return rt.has('fTelegramToken_') ? String(rt.call('fTelegramToken_', []) || '') : ''; } catch { return ''; }
}
/** The bot reports go out from. */
export function reportsToken(): string { return saved().token || formsToken(); }
/* The help chatbot's bot, read straight from its settings (assistant/index.ts),
   so no two of the three bots can be the same one. */
function chatbotToken(): string {
  try { return String(JSON.parse(wb.kvGet('assistant', 'settings') || '{}').botToken || ''); } catch { return ''; }
}

export function reportsBotPublic() {
  const b = saved();
  return { set: !!b.token, username: b.username, tokenEnd: b.token ? b.token.slice(-4) : '' };
}

/** Check a token with Telegram, then keep it. Throws with a readable reason. */
export async function setReportsBot(token: string): Promise<void> {
  const t = token.trim();
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(t)) throw new Error('That does not look like a bot token: digits, a colon, then a long string, as @BotFather sends it.');
  checkDistinct('the reports bot', t);
  let me: any = null;
  try {
    const res = await fetch(TELEGRAM_API + '/bot' + t + '/getMe', { method: 'POST', signal: AbortSignal.timeout(15000) });
    me = await res.json().catch(() => null);
  } catch (e: any) { throw new Error('Telegram could not be reached: ' + String(e && e.message || e)); }
  if (!me || !me.ok) throw new Error('Telegram rejected that token' + (me && me.description ? ': ' + me.description : '') + '.');
  await commit(() => wb.kvSet(SCOPE, 'bot', JSON.stringify({ token: t, username: String(me.result.username || '') })));
}
export async function clearReportsBot(): Promise<void> {
  await commit(() => wb.kvDelete(SCOPE, 'bot'));
}

/** Telegram's refusal, said so an admin knows what to do about it. */
export function explainTelegram(description: string): string {
  const b = saved();
  if (/bot can't initiate|chat not found|bot was blocked/i.test(description)) {
    return b.username ? 'has not pressed Start on @' + b.username + ' yet (or blocked it)' : 'has not opened the bot yet (or blocked it)';
  }
  return 'Telegram said: ' + description;
}

/* ------------------------------------------------ grade reporting bot -- */
/*
 * The grade bot's settings were made on the forms app's Notifications page;
 * they are made here now, and that page keeps only each supervisor's own
 * Connect / Test / Disconnect. The token stays where the forms logic reads it
 * (script property FORMS_ALERT.TELEGRAM_TOKEN_PROP), so nothing else changes.
 */
const TOKEN_PROP = 'SLABWORKS_TG_TOKEN', BOT_PROP = 'SLABWORKS_TG_BOT', HOOK_PROP = 'SLABWORKS_TG_HOSTED';
const props = () => rt.global('PropertiesService').getScriptProperties();

export function gradeBotStatus() {
  const token = formsToken();
  const out = { set: !!token, username: '', tokenEnd: token ? token.slice(-4) : '', polling: false, scanning: false,
    grades: '', team: [] as { username: string; name: string; role: string; linked: boolean }[] };
  try { out.grades = (rt.global('FORMS_ALERT').GRADES || []).join(' or '); } catch { /* none */ }
  try { out.scanning = !!rt.call('fAlertScanInstalled_', []); } catch { /* not installed */ }
  try { out.polling = !!rt.call('fTgPollInstalled_', []); } catch { /* not installed */ }
  try {
    out.team = (rt.call('fAlertAudience_', []) as any[]).map((p) => ({ username: String(p.username), name: p.display || p.username, role: p.role, linked: !!p.chatId }));
  } catch { /* no users tab */ }
  if (token) out.username = String(props().getProperty(BOT_PROP) || '');
  return out;
}

export async function setGradeBot(token: string): Promise<void> {
  const t = token.trim();
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(t)) throw new Error('That does not look like a bot token: digits, a colon, then a long string, as @BotFather sends it.');
  checkDistinct('the grade reporting bot', t);
  let me: any = null;
  try {
    const res = await fetch(TELEGRAM_API + '/bot' + t + '/getMe', { method: 'POST', signal: AbortSignal.timeout(15000) });
    me = await res.json().catch(() => null);
  } catch (e: any) { throw new Error('Telegram could not be reached: ' + String(e && e.message || e)); }
  if (!me || !me.ok) throw new Error('Telegram rejected that token' + (me && me.description ? ': ' + me.description : '') + '.');
  await commit(() => {
    const p = props();
    p.setProperty(TOKEN_PROP, t);
    p.setProperty(BOT_PROP, String(me.result.username || ''));
    p.deleteProperty(HOOK_PROP);                 // the new bot gets its webhook cleared on the next poll set-up
  });
  try { await run('fTgEnsurePolling_', []); } catch { /* the minute poll is set up on its next use */ }
}

/** Take the grade reporting bot away: alerts stop, and connecting falls back to the reports bot. */
export async function clearGradeBot(): Promise<void> {
  await commit(() => {
    const p = props();
    for (const k of [TOKEN_PROP, BOT_PROP, HOOK_PROP, 'SLABWORKS_TG_OFFSET']) p.deleteProperty(k);
  });
}

/** Create the alert tabs if missing and start the five-minute watch on Q.C. Final. */
export async function startAlertChecking(): Promise<void> {
  try { await run('createAlertSheets', []); } catch { /* tabs exist */ }
  if (!rt.call('fAlertScanInstalled_', [])) await run('installAlertTrigger', []);
}

/** The fix when the grade bot goes quiet or repeats itself. */
export async function resetGradeBot(): Promise<void> {
  await run('telegramDropPending', []);
  await run('fTgEnsurePolling_', []);
}

/* ------------------------------------------------- connecting people -- */
/** The reports bot's own token, not falling back to the grade bot. */
export function ownReportsToken(): string { return saved().token; }

/*
 * Connecting (forms app, Menu > Notifications) needs a bot that reads the
 * code. The grade bot does, through the forms logic. Until it is set up, the
 * server's own bots take the code instead (assistant/telegram.ts): the reports
 * bot first, then the help chatbot's. The forms logic asks through these two
 * functions, installed at start-up.
 */
function chatbotBot(): { token: string; username: string; on: boolean } {
  try {
    const s = JSON.parse(wb.kvGet('assistant', 'settings') || '{}');
    return { token: String(s.botToken || ''), username: String(s.botUsername || ''), on: !!(s.on && s.apiKey && s.botToken) };
  } catch { return { token: '', username: '', on: false }; }
}
/** The bot to connect through when there is no grade bot: its username and token, or nothing. */
export function linkBot(): { token: string; username: string } | null {
  const r = saved();
  if (r.token && r.username) return { token: r.token, username: r.username };
  const c = chatbotBot();
  if (c.on && c.username) return { token: c.token, username: c.username };   // the chatbot listens only while on
  return null;
}
export function installLinkHooks(): void {
  const g = globalThis as any;
  g.levLinkBot_ = (): string => (linkBot() || { username: '' }).username;
  g.levLinkBotToken_ = (): string => (linkBot() || { token: '' }).token;      // for the forms logic's reach check
  /* The forms logic is synchronous: the message is sent a moment later. */
  g.levLinkSend_ = (chatId: unknown, text: unknown): boolean => {
    const b = linkBot();
    if (!b || !chatId || isPausedToken(b.token)) return false;
    void fetch(TELEGRAM_API + '/bot' + b.token + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), text: String(text || ''), disable_web_page_preview: true }), signal: AbortSignal.timeout(15000)
    }).catch(() => undefined);
    return true;
  };
}

/* ------------------------------------------- every app's bot, together -- */
/*
 * Five bots in all: the three above, and Domestic Marketing's and Container
 * Tracker's own. All five are set on the admin panel's Telegram page; no two
 * may be the same bot, because two programs reading one bot's messages take
 * each other's link codes and replies.
 *
 * Marketing and the Tracker keep their bot where their own code reads it (the
 * app's Script Properties TG_TOKEN, and the bot's name: Marketing's TG_BOT,
 * the Tracker's settings.botUsername), so they work exactly as before; only
 * where the token is typed has moved.
 */
export type AppBot = 'marketing' | 'tracker';
const APP_LABEL: Record<AppBot, string> = { marketing: 'Domestic Marketing', tracker: 'Container Tracker' };
function appOf(id: AppBot) { return apps.find((a) => a.id === id && a.installed && wb.tabsOf(a.id).length > 0) || null; }
function appEval<T = any>(id: AppBot, src: string, dflt: T): T {
  const a = appOf(id);
  if (!a) return dflt;
  try { return a.evalIn(src) as T; } catch { return dflt; }
}
function appToken(id: AppBot): string { return String(appEval(id, "PropertiesService.getScriptProperties().getProperty('TG_TOKEN') || ''", '')); }

export function appBotStatus(id: AppBot) {
  const a = appOf(id);
  if (!a) return { app: id, label: APP_LABEL[id], ready: false, set: false, username: '', tokenEnd: '' };
  const token = appToken(id);
  const username = String(id === 'marketing'
    ? appEval(id, "PropertiesService.getScriptProperties().getProperty('TG_BOT') || ''", '')
    : appEval(id, "((loadCfg_() || {}).settings || {}).botUsername || ''", ''));
  return { app: id, label: APP_LABEL[id], ready: true, set: !!token, username, tokenEnd: token ? token.slice(-4) : '' };
}

/* The Store app's bot (stock/telegram.ts), read straight from where it is kept. */
function storeToken(): string {
  try { return String(JSON.parse(wb.kvGet('store', 'bot') || '{}').token || ''); } catch { return ''; }
}
/* The bot the Store app sends quotations for approval from. */
function storeQuoteToken(): string {
  try { return String(JSON.parse(wb.kvGet('store', 'quoteBot') || '{}').token || ''); } catch { return ''; }
}
/** Every bot that is set, by what it is for. */
function allBots(): { name: string; token: string }[] {
  return [
    { name: 'the grade reporting bot', token: formsToken() },
    { name: 'the reports bot', token: saved().token },
    { name: 'the help chatbot\'s bot', token: chatbotToken() },
    { name: 'the Domestic Marketing bot', token: appToken('marketing') },
    { name: 'the Container Tracker bot', token: appToken('tracker') },
    { name: 'the store bot', token: storeToken() },
    { name: 'the store quotations bot', token: storeQuoteToken() }
  ].filter((b) => b.token);
}
/** Refuses a token that some other of the five already uses. `self` is the one being set. */
export function checkDistinct(self: string, token: string): void {
  const clash = allBots().find((b) => b.token === token && b.name !== self);
  if (clash) throw new Error('That bot is already ' + clash.name + '. Each one needs a bot of its own: create another with @BotFather (/newbot).');
}
async function getMe(token: string): Promise<string> {
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(token)) throw new Error('That does not look like a bot token: digits, a colon, then a long string, as @BotFather sends it.');
  let me: any = null;
  try { me = await (await fetch(TELEGRAM_API + '/bot' + token + '/getMe', { method: 'POST', signal: AbortSignal.timeout(15000) })).json(); }
  catch (e: any) { throw new Error('Telegram could not be reached: ' + String(e && e.message || e)); }
  if (!me || !me.ok) throw new Error('Telegram rejected that token' + (me && me.description ? ': ' + me.description : '') + '.');
  return String(me.result.username || '');
}

export async function setAppBot(id: AppBot, token: string): Promise<void> {
  const a = appOf(id);
  if (!a) throw new Error(APP_LABEL[id] + ' has no data yet. Import its workbook first.');
  const t = token.trim();
  const name = 'the ' + APP_LABEL[id] + ' bot';
  checkDistinct(name, t);
  const username = await getMe(t);
  const T = JSON.stringify(t), U = JSON.stringify(username);
  await commit(() => {
    if (id === 'marketing') {
      a.evalIn(`(function () { var P = PropertiesService.getScriptProperties(); var old = P.getProperty('TG_TOKEN');
        P.setProperty('TG_TOKEN', ${T}); P.setProperty('TG_BOT', ${U}); if (old !== ${T}) P.deleteProperty('TG_OFFSET');
        try { installNotifyTrigger_(); } catch (e) {} })()`);
    } else {
      a.evalIn(`(function () { var P = PropertiesService.getScriptProperties(); var old = P.getProperty('TG_TOKEN');
        P.setProperty('TG_TOKEN', ${T}); if (old !== ${T}) P.deleteProperty('TG_OFFSET');
        var c = (loadCfg_() || {}).settings || {}; c.botUsername = ${U}; setCfg_('settings', c); try { bumpVersion_(); } catch (e) {} })()`);
    }
  });
  /* Polling needs no webhook on the bot. */
  try { await fetch(TELEGRAM_API + '/bot' + t + '/deleteWebhook', { method: 'POST', signal: AbortSignal.timeout(15000) }); } catch { /* the app tries again */ }
}
export async function clearAppBot(id: AppBot): Promise<void> {
  const a = appOf(id);
  if (!a) return;
  await commit(() => {
    if (id === 'marketing') a.evalIn("(function () { var P = PropertiesService.getScriptProperties(); P.deleteProperty('TG_TOKEN'); P.deleteProperty('TG_BOT'); P.deleteProperty('TG_OFFSET'); })()");
    else a.evalIn("(function () { var P = PropertiesService.getScriptProperties(); P.deleteProperty('TG_TOKEN'); P.deleteProperty('TG_OFFSET'); var c = (loadCfg_() || {}).settings || {}; c.botUsername = ''; setCfg_('settings', c); try { bumpVersion_(); } catch (e) {} })()");
  });
}

/* ------------------------------------------------------- by bot id -- */
export type BotId = 'grade' | 'reports' | 'chat' | 'marketing' | 'tracker' | 'store' | 'quote';
export const BOT_IDS: BotId[] = ['grade', 'reports', 'chat', 'marketing', 'tracker', 'store', 'quote'];
/** A bot's own token, '' when it is not set (the reports bot does not fall back here). */
export function tokenOf(id: BotId): string {
  if (id === 'grade') return formsToken();
  if (id === 'reports') return saved().token;
  if (id === 'chat') return chatbotToken();
  if (id === 'store') return storeToken();
  if (id === 'quote') return storeQuoteToken();
  return appToken(id);
}
