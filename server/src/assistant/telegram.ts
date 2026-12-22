/**
 * The assistant on Telegram.
 *
 * While the assistant is on, the server listens to the bot continuously (long
 * polling) instead of the forms logic's once-a-minute poll, so answers come in
 * seconds. Every message still goes through the logic's own handling first
 * when it is about linking (a /start, /link or a six-character code), so
 * connecting Telegram works exactly as before.
 *
 *   private chat, linked person    -> the assistant answers
 *   private chat, anything else    -> the forms logic (link codes, nudges)
 *   group, bot mentioned or replied to, linked person -> the assistant answers
 *   group, anything else           -> ignored
 *
 * The update offset is the same script property the forms logic uses, so
 * switching the assistant off hands back to the minute poll without losing or
 * repeating a message.
 */
import { rt, run, commit } from '../app.js';
import { ask, aiReady, aiSettings, forget } from './index.js';

const API = (process.env.TELEGRAM_API || 'https://api.telegram.org').replace(/\/+$/, '');
const OFFSET_PROP = 'SLABWORKS_TG_OFFSET';
let running = false, stopAsked = false;
let me: { id: number; username: string } | null = null;

const token = () => { try { return String(rt.call('fTelegramToken_', []) || ''); } catch { return ''; } };
async function tg(method: string, body: object, timeoutMs = 15000): Promise<any> {
  const res = await fetch(API + '/bot' + token() + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
  });
  return res.json().catch(() => null);
}
const props = () => rt.global('PropertiesService').getScriptProperties();

/** True while the server, not the forms logic, is reading the bot's messages. */
export function tgListening(): boolean { return running; }
export function tgWanted(): boolean { const s = aiSettings(); return aiReady(s) && s.telegram && !!token(); }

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

async function handle(u: any): Promise<void> {
  const msg = u && u.message;
  if (!msg || !msg.chat) return;
  const text = String(msg.text || '').trim();
  const group = msg.chat.type === 'group' || msg.chat.type === 'supergroup';

  if (!group) {
    const linked: any = text && !LINKING.test(text) ? rt.call('fUserByChatId_', [msg.chat.id]) : null;
    if (!linked || !linked.active) { await run('fTgHandleUpdate_', [u]); return; }       // link codes, nudges
    if (/^\/(new|reset)\b/i.test(text)) { forget('tg:' + msg.chat.id); await reply(msg.chat.id, 'Starting fresh. Ask me anything about production, slabs or the forms.'); return; }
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
      await reply(msg.chat.id, 'I only answer people who have connected Telegram in Slabworks: open the forms app, Menu > Notifications > Connect to Telegram.', msg.message_id);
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

/** The listening loop. Starts when wanted, stops by itself when not. */
async function loop(log: { warn: (o: any, m: string) => void }): Promise<void> {
  running = true;
  let fails = 0;
  try {
    while (!stopAsked && tgWanted()) {
      if (!me) {
        const r = await tg('getMe', {}).catch(() => null);
        if (r && r.ok) me = { id: r.result.id, username: r.result.username };
      }
      let offset = parseInt(props().getProperty(OFFSET_PROP) || '0', 10) || 0;
      let r: any = null;
      try { r = await tg('getUpdates', { offset, timeout: 25, limit: 50, allowed_updates: ['message'] }, 40000); }
      catch { r = null; }
      if (!r || !r.ok) {
        /* 409: something else read the queue at the same time (the minute poll,
           or a second server). Back off and try again. */
        if (++fails % 10 === 1) log.warn({ err: r && r.description }, 'telegram listening');
        await new Promise((res) => setTimeout(res, Math.min(30000, 2000 * fails)));
        continue;
      }
      fails = 0;
      for (const u of r.result || []) {
        if (u && u.update_id >= offset) offset = u.update_id + 1;
        try { await handle(u); } catch (e: any) { log.warn({ err: String(e && e.message || e) }, 'telegram message'); }
      }
      if ((r.result || []).length) await commit(() => props().setProperty(OFFSET_PROP, String(offset)));
    }
  } finally { running = false; }
}

/** Called by the scheduler every few seconds: keeps the loop running when it should be. */
export function tgEnsure(log: { warn: (o: any, m: string) => void }): void {
  stopAsked = false;
  if (!running && tgWanted()) void loop(log);
}
export function tgStop(): void { stopAsked = true; }
