/**
 * The help chatbot's Telegram side, on its own bot (set on the admin panel's
 * Telegram page): never the grade reporting bot or the reports bot, whose
 * messages it does not read.
 *
 *   private chat, linked person    -> the chatbot answers
 *   private chat, anyone else      -> linking: the six-character code from the
 *                                     forms app (Menu > Notifications), saved as
 *                                     the same chat id the grade bot uses (a
 *                                     person's chat id is the same for every bot)
 *   group, bot mentioned or replied to, linked person -> the chatbot answers
 *   group, anything else           -> ignored
 *
 * The server listens continuously (long polling), so answers come in seconds.
 * The bot keeps its own update offset.
 */
import { rt, wb, run, commit } from '../app.js';
import { TELEGRAM_API } from '../reports/bot.js';
import { ask, aiReady, aiSettings, forget } from './index.js';

let running = false, stopAsked = false;
let me: { id: number; username: string } | null = null;
let botToken = '';                                // the bot this loop was started for

async function tg(method: string, body: object, timeoutMs = 15000): Promise<any> {
  const res = await fetch(TELEGRAM_API + '/bot' + botToken + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
  });
  return res.json().catch(() => null);
}
const getOffset = () => parseInt(wb.kvGet('assistant', 'botOffset') || '0', 10) || 0;
const putOffset = (n: number) => commit(() => wb.kvSet('assistant', 'botOffset', String(n)));

export function tgWanted(): boolean { return aiReady(aiSettings()); }

async function reply(chatId: number, text: string, replyTo?: number): Promise<void> {
  for (let i = 0; i < text.length; i += 4000) {
    await tg('sendMessage', { chat_id: chatId, text: text.slice(i, i + 4000), disable_web_page_preview: true,
      ...(replyTo && i === 0 ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) });
  }
}

/* One question at a time per chat, in the order asked. */
const lanes = new Map<number, Promise<void>>();
function inLane(chatId: number, job: () => Promise<void>): void {
  const next = (lanes.get(chatId) || Promise.resolve()).then(job, job).catch(() => undefined);
  lanes.set(chatId, next);
}

const LINKING = /^\/(?:start|link)(?:@\w+)?(?:\s+\S+)?$|^[A-Za-z0-9]{6}$/i;
const told = new Map<number, number>();         // person -> last "connect first" time
const HELLO = 'Ask me about production, slabs, Q.C. or how to fill a form. Send /new to start a fresh conversation.';

/** Linking: the same six-character code as on the grade bot, saved as the same chat id. */
async function linkHere(chatId: number, text: string): Promise<void> {
  const already: any = rt.call('fUserByChatId_', [chatId]);
  const m = text.match(/^\/(?:start|link)(?:@\w+)?(?:\s+(\S+))?$/i);
  const code = m ? String(m[1] || '').trim() : /^[A-Za-z0-9]{6}$/.test(text) ? text : '';
  if (already && already.active) { await reply(chatId, 'You are connected, ' + (already.display || already.username) + '. ' + HELLO); return; }
  if (!code) { await reply(chatId, 'Send me your six-character code to connect. It is in Slabworks under Menu > Notifications (tap Copy code).'); return; }
  const u: any = rt.call('fUserByTelegramCode_', [code]);
  if (!u) { await reply(chatId, 'That code is not recognised, or it has already been used. Open Slabworks > Menu > Notifications for a fresh one.'); return; }
  await run('fSetChatId_', [u.row, chatId]);
  try { await run('fSetTelegramCode_', [u.row, '']); } catch { /* the code is spent either way */ }
  await reply(chatId, 'Connected. You are ' + (u.display || u.username) + '. ' + HELLO);
}

async function handle(u: any): Promise<void> {
  const msg = u && u.message;
  if (!msg || !msg.chat) return;
  const text = String(msg.text || '').trim();
  const group = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!group) {
    const linked: any = text && !LINKING.test(text) ? rt.call('fUserByChatId_', [msg.chat.id]) : null;
    if (!linked || !linked.active) { await linkHere(msg.chat.id, text); return; }
    if (/^\/(new|reset)\b/i.test(text)) { forget('tg:' + msg.chat.id); await reply(msg.chat.id, 'Starting fresh. ' + HELLO); return; }
    inLane(msg.chat.id, async () => {
      void tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing' }).catch(() => undefined);
      const a = await ask({ username: linked.username, display: linked.display || linked.username, role: linked.role, group: false }, 'tg:' + msg.chat.id, 'Telegram', text);
      if (a) await reply(msg.chat.id, a);
    });
    return;
  }

  /* A group: only when the bot is addressed. */
  if (!text || !me) return;
  const mention = '@' + me.username.toLowerCase();
  const toBot = text.toLowerCase().includes(mention) || (msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.id === me.id);
  if (!toBot) return;
  const q = text.replace(new RegExp('@' + me.username, 'ig'), '').trim();
  const from: any = msg.from ? rt.call('fUserByChatId_', [msg.from.id]) : null;
  if (!from || !from.active) {
    const at = told.get(msg.from && msg.from.id) || 0;
    if (Date.now() - at > 6 * 3600_000) {
      told.set(msg.from && msg.from.id, Date.now());
      await reply(msg.chat.id, 'I only answer people connected to Slabworks: open the forms app, Menu > Notifications, copy your code and send it to me in a private chat.', msg.message_id);
    }
    return;
  }
  if (!q) return;
  inLane(msg.chat.id, async () => {
    void tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing' }).catch(() => undefined);
    /* One conversation per person per group, so two people's threads don't mix. */
    const a = await ask({ username: from.username, display: from.display || from.username, role: from.role, group: true },
      'tg:' + msg.chat.id + ':' + msg.from.id, 'Telegram', q);
    if (a) await reply(msg.chat.id, a, msg.message_id);
  });
}

/** The listening loop. Starts when wanted, stops by itself when not or when the bot changes. */
async function loop(log: { warn: (o: any, m: string) => void }): Promise<void> {
  running = true;
  botToken = aiSettings().botToken;
  me = null;
  let fails = 0;
  try {
    while (!stopAsked && tgWanted() && aiSettings().botToken === botToken) {
      if (!me) {
        const r = await tg('getMe', {}).catch(() => null);
        if (r && r.ok) me = { id: r.result.id, username: r.result.username };
      }
      let offset = getOffset();
      let r: any = null;
      try { r = await tg('getUpdates', { offset, timeout: 25, limit: 50, allowed_updates: ['message'] }, 40000); }
      catch { r = null; }
      if (!r || !r.ok) {
        if (++fails % 10 === 1) log.warn({ err: r && r.description }, 'help chatbot: telegram');
        await new Promise((res) => setTimeout(res, Math.min(30000, 2000 * fails)));
        continue;
      }
      fails = 0;
      for (const u of r.result || []) {
        if (u && u.update_id >= offset) offset = u.update_id + 1;
        try { await handle(u); } catch (e: any) { log.warn({ err: String(e && e.message || e) }, 'help chatbot: message'); }
      }
      if ((r.result || []).length) await putOffset(offset);
    }
  } finally { running = false; }
}

/** Called by the scheduler every few seconds: keeps the loop running when it should be. */
export function tgEnsure(log: { warn: (o: any, m: string) => void }): void {
  stopAsked = false;
  if (!running && tgWanted()) void loop(log);
}
export function tgStop(): void { stopAsked = true; }
