/**
 * Which Telegram bot the reports and the assistant use.
 *
 *   grade reporting bot   the forms app's own (Menu > Notifications): link
 *                         codes, B/C grade alerts. Its token is the forms
 *                         logic's setting and is not touched here.
 *   reports bot           a second bot, set on the admin panel's Telegram
 *                         reports page: the four report PDFs and the
 *                         assistant. Until one is set, both use the grade bot.
 *
 * A person's private chat id is their Telegram user id, the same for every
 * bot, so the chat id saved when they linked through the grade bot reaches
 * them from the reports bot too, once they have pressed Start on it (a bot
 * may not write first to someone who has never opened it).
 */
import { rt, wb, commit } from '../app.js';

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
/** The bot reports and the assistant go out from. */
export function reportsToken(): string { return saved().token || formsToken(); }
/** True when they share the grade bot (no reports bot set). */
export function onFormsBot(): boolean { return !saved().token; }

export function reportsBotPublic() {
  const b = saved();
  return { set: !!b.token, username: b.username, tokenEnd: b.token ? b.token.slice(-4) : '' };
}

/** Check a token with Telegram, then keep it. Throws with a readable reason. */
export async function setReportsBot(token: string): Promise<void> {
  const t = token.trim();
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(t)) throw new Error('That does not look like a bot token: digits, a colon, then a long string, as @BotFather sends it.');
  if (t === formsToken()) throw new Error('That is the grade reporting bot. Create a second bot with @BotFather for the reports.');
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
