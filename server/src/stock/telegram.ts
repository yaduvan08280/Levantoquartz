/**
 * The store's Telegram bots. There are two, both set on the admin panel:
 *
 *   store   what needs a person in the Store app (alerts), and connecting
 *           their Telegram account.
 *   quote   quotations for approval, and nothing else: each quotation as a
 *           message with its photo and an Approve button. Until this bot is
 *           set, quotations go out from the store bot.
 *
 * Both work the same way:
 *
 *   out   everything the store sends goes through a queue in the database
 *         (st_outbox) and leaves in the background, so a slow Telegram never
 *         holds up a save, and a message that failed is tried again.
 *   in    the bot listens for two things: someone connecting their account
 *         (a code from the store app), and an admin pressing a button under
 *         an order's quotations: approve one, or send the order back.
 *
 * A button press is only honoured from the Telegram account connected to an
 * administrator who receives quotations, and the decision goes through the
 * same code as in the app (purchase.ts decideOrder), so the two cannot
 * disagree and an order cannot be decided twice.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pool } from '../db.js';
import { rt, wb, run, commit } from '../app.js';
import { TELEGRAM_API, checkDistinct } from '../reports/bot.js';
import { isPausedToken } from '../reports/pause.js';
import { tx, one, all, botToken, quoteBotToken, prodUsers, whoByUsername, may, StockError, type Who } from './core.js';
import { decideOrder } from './purchase.js';

type Log = { warn: (o: any, m: string) => void };
const SCOPE = 'store';
export type BotKind = 'store' | 'quote';
const KINDS: BotKind[] = ['store', 'quote'];
const KEY: Record<BotKind, string> = { store: 'bot', quote: 'quoteBot' };
const OFFSET: Record<BotKind, string> = { store: 'botOffset', quote: 'quoteBotOffset' };
const NAME: Record<BotKind, string> = { store: 'the store bot', quote: 'the store quotations bot' };
const tokenFor = (kind: BotKind): string => (kind === 'quote' ? quoteBotToken() : botToken());

async function tg(token: string, method: string, body: object, timeoutMs = 15000): Promise<any> {
  const res = await fetch(TELEGRAM_API + '/bot' + token + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
  });
  return res.json().catch(() => null);
}

/* ------------------------------------------------------------ the bot -- */

export function botPublic(kind: BotKind = 'store'): { set: boolean; username: string; tokenEnd: string } {
  let b: any = {};
  try { b = JSON.parse(wb.kvGet(SCOPE, KEY[kind]) || '{}'); } catch { /* unset */ }
  return { set: !!b.token, username: String(b.username || ''), tokenEnd: b.token ? String(b.token).slice(-4) : '' };
}
export async function setBot(token: string, kind: BotKind = 'store'): Promise<void> {
  const t = String(token || '').trim();
  if (!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(t)) throw new StockError(400, 'That does not look like a bot token: digits, a colon, then a long string, as @BotFather sends it.');
  try { checkDistinct(NAME[kind], t); } catch (e: any) { throw new StockError(400, String(e.message || e)); }
  let me: any = null;
  try { me = await tg(t, 'getMe', {}); } catch (e: any) { throw new StockError(400, 'Telegram could not be reached: ' + String((e && e.message) || e)); }
  if (!me || !me.ok) throw new StockError(400, 'Telegram rejected that token' + (me && me.description ? ': ' + me.description : '') + '.');
  await commit(() => { wb.kvSet(SCOPE, KEY[kind], JSON.stringify({ token: t, username: String(me.result.username || '') })); wb.kvDelete(SCOPE, OFFSET[kind]); });
  try { await tg(t, 'deleteWebhook', {}); } catch { /* polling works once Telegram answers */ }
}
export async function clearBot(kind: BotKind = 'store'): Promise<void> {
  await commit(() => { wb.kvDelete(SCOPE, KEY[kind]); wb.kvDelete(SCOPE, OFFSET[kind]); });
}

/* --------------------------------------------------------- connecting -- */

/** A one-time link that connects this person's Telegram to their account. Good for 15 minutes. */
export async function linkFor(username: string, kind: BotKind = 'store'): Promise<{ url: string; bot: string } | null> {
  const b = botPublic(kind);
  if (!b.set || !b.username) return null;
  const code = crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x');
  await commit(() => {
    const now = Date.now();
    for (const k of Object.keys(wb.kvAll(SCOPE))) {
      if (!k.startsWith('link:')) continue;
      try { if (JSON.parse(wb.kvGet(SCOPE, k) || '{}').exp < now) wb.kvDelete(SCOPE, k); } catch { wb.kvDelete(SCOPE, k); }
    }
    wb.kvSet(SCOPE, 'link:' + code, JSON.stringify({ u: username.toLowerCase(), exp: now + 15 * 60000 }));
  });
  return { url: 'https://t.me/' + b.username + '?start=' + code, bot: b.username };
}

function userOfChat(chatId: number | string) {
  return prodUsers().find((u) => u.active && u.chatId && u.chatId === String(chatId)) || null;
}

async function connect(token: string, chatId: number, code: string): Promise<void> {
  let claim: any = null;
  try { claim = JSON.parse(wb.kvGet(SCOPE, 'link:' + code) || 'null'); } catch { claim = null; }
  if (!claim || !(claim.exp > Date.now())) {
    await tg(token, 'sendMessage', { chat_id: chatId, text: 'That link has run out or was already used. Open the Store app, Menu > Telegram, and tap Connect again.' });
    return;
  }
  const u: any = rt.call('fFindUser_', [claim.u]);
  if (!u || !u.active) return;
  if (rt.has('fEnsureUserCols_')) await run('fEnsureUserCols_', []);
  const fresh: any = rt.call('fFindUser_', [claim.u]);
  await run('fSetChatId_', [fresh.row, chatId]);
  await commit(() => wb.kvDelete(SCOPE, 'link:' + code));
  await tg(token, 'sendMessage', { chat_id: chatId, text: 'Connected. You are ' + (u.display || u.username) + '. ' + (token === quoteBotToken() ? 'Quotations to approve will arrive here.' : 'What needs you in the Store app will also arrive here.') });
}

/* ---------------------------------------------------------- listening -- */

async function onButton(token: string, cq: any): Promise<void> {
  const answer = (text: string, alert = false) => tg(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: text.slice(0, 190), show_alert: alert }).catch(() => null);
  const u = cq.from ? userOfChat(cq.from.id) : null;
  const who: Who | null = u ? await whoByUsername(u.username) : null;
  /* The Telegram account must belong to an administrator who receives quotations. */
  if (!who || !may(who, 'approver')) { await answer('This account is not set up to approve.', true); return; }
  const m = /^(ap|sb):(\d+)(?::(\d+))?$/.exec(String(cq.data || ''));
  if (!m) { await answer('That button is no longer in use.'); return; }
  const orderId = Number(m[2]);
  try {
    if (m[1] === 'ap') {
      const r = await tx((c) => decideOrder(c, who, orderId, { action: 'approve', quotation_id: Number(m[3]) }));
      await answer(r.line);
    } else {
      const o = await one<any>(pool, 'SELECT code, status FROM st_orders WHERE id = $1', [orderId]);
      if (!o || o.status !== 'awaiting') { await answer(o ? o.code + ' was already decided.' : 'That order no longer exists.', true); return; }
      await pool.query(`INSERT INTO st_tg_pending(chat_id, order_id) VALUES ($1,$2) ON CONFLICT (chat_id) DO UPDATE SET order_id = EXCLUDED.order_id, at = now()`, [String(cq.from.id), orderId]);
      await answer('Type what should be revised.');
      await tg(token, 'sendMessage', { chat_id: cq.from.id, text: 'What should be revised on ' + o.code + '? Send it as a message here.', reply_markup: { force_reply: true } });
    }
  } catch (e: any) {
    await answer(e instanceof StockError ? e.message : 'That did not work. Open the Store app.', true);
    if (!(e instanceof StockError)) throw e;
  }
}

async function onMessage(token: string, msg: any): Promise<void> {
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const text = String(msg.text || '').trim();
  const start = /^\/start(?:@\w+)?\s+(\S+)$/i.exec(text);
  if (start) { await connect(token, msg.chat.id, start[1]); return; }
  const u = userOfChat(msg.chat.id);
  if (!u) { await tg(token, 'sendMessage', { chat_id: msg.chat.id, text: 'To connect, open the Store app, Menu > Telegram, and tap Connect.' }); return; }
  const pending = await one<any>(pool, `SELECT p.order_id FROM st_tg_pending p WHERE p.chat_id = $1 AND p.at > now() - interval '1 hour'`, [String(msg.chat.id)]);
  if (pending && text && !text.startsWith('/')) {
    await pool.query('DELETE FROM st_tg_pending WHERE chat_id = $1', [String(msg.chat.id)]);
    const who = await whoByUsername(u.username);
    try {
      if (!who) throw new StockError(403, 'This account is not set up to approve.');
      const r = await tx((c) => decideOrder(c, who, pending.order_id, { action: 'send_back', note: text }));
      await tg(token, 'sendMessage', { chat_id: msg.chat.id, text: r.line });
    } catch (e: any) {
      await tg(token, 'sendMessage', { chat_id: msg.chat.id, text: e instanceof StockError ? e.message : 'That did not work. Open the Store app.' });
      if (!(e instanceof StockError)) throw e;
    }
    return;
  }
  await tg(token, 'sendMessage', { chat_id: msg.chat.id, text: 'You are connected, ' + u.display + '. ' + (token === quoteBotToken() ? 'Quotations to approve arrive here.' : 'What needs you in the Store app arrives here.') });
}

const running: Record<BotKind, boolean> = { store: false, quote: false };
let stopAsked = false;
async function loop(kind: BotKind, log: Log): Promise<void> {
  running[kind] = true;
  const token = tokenFor(kind);
  let fails = 0;
  try {
    while (!stopAsked && token && tokenFor(kind) === token) {
      let offset = parseInt(wb.kvGet(SCOPE, OFFSET[kind]) || '0', 10) || 0;
      let r: any = null;
      try { r = await tg(token, 'getUpdates', { offset, timeout: 25, limit: 50, allowed_updates: ['message', 'callback_query'] }, 40000); } catch { r = null; }
      if (!r || !r.ok) {
        if (++fails % 10 === 1) log.warn({ bot: kind, err: r && r.description }, 'telegram listening');
        await new Promise((res) => setTimeout(res, Math.min(30000, 2000 * fails)));
        continue;
      }
      fails = 0;
      const updates: any[] = Array.isArray(r.result) ? r.result : [];
      for (const u of updates) {
        if (u && u.update_id >= offset) offset = u.update_id + 1;
        try { if (u.callback_query) await onButton(token, u.callback_query); else if (u.message) await onMessage(token, u.message); }
        catch (e: any) { log.warn({ bot: kind, err: String((e && e.message) || e) }, 'telegram message'); }
      }
      if (updates.length) await commit(() => wb.kvSet(SCOPE, OFFSET[kind], String(offset)));
    }
  } finally { running[kind] = false; }
}
/** Called by the scheduler: keeps each bot that is set listening. */
export function storeBotEnsure(log: Log): void {
  stopAsked = false;
  for (const kind of KINDS) if (!running[kind] && tokenFor(kind)) void loop(kind, log);
}
export function storeBotStop(): void { stopAsked = true; }
/** One update, handled as the loop would (used by tests). `kind`: the bot it arrived on. */
export async function handleUpdate(u: any, kind: BotKind = 'store'): Promise<void> {
  const token = tokenFor(kind) || botToken();
  if (u.callback_query) await onButton(token, u.callback_query); else if (u.message) await onMessage(token, u.message);
}

/* ------------------------------------------------------------- sending -- */

let sending = false;
/** Send what is waiting. Five tries each; a message Telegram refuses outright is not tried again. */
export async function flushOutbox(log?: Log): Promise<number> {
  if (sending || !(botToken() || quoteBotToken())) return 0;
  sending = true;
  let sent = 0;
  try {
    const rows = await all<any>(pool, `SELECT id, chat_id, method, payload, note, bot FROM st_outbox WHERE sent_at IS NULL AND tries < 5 ORDER BY id LIMIT 30`);
    for (const m of rows) {
      /* A quotation message leaves from the quotations' bot; if that bot has been taken away since, from the store's. */
      const token = m.bot === 'quote' ? (quoteBotToken() || botToken()) : botToken();
      if (!token || isPausedToken(token)) continue;                       // waits until its bot is set, or resumed
      let r: any = null, err = '';
      try {
        if (m.method === 'sendPhoto') {
          const f = await one<any>(pool, 'SELECT path, name, mime FROM st_files WHERE id = $1', [m.payload.file]);
          if (!f || !fs.existsSync(f.path)) { await pool.query(`UPDATE st_outbox SET tries = 5, error = 'file missing' WHERE id = $1`, [m.id]); continue; }
          const form = new FormData();
          form.set('chat_id', m.chat_id);
          if (m.payload.caption) form.set('caption', String(m.payload.caption).slice(0, 1020));
          if (m.payload.parse_mode) form.set('parse_mode', String(m.payload.parse_mode));
          if (m.payload.reply_markup) form.set('reply_markup', JSON.stringify(m.payload.reply_markup));
          form.set('photo', new Blob([fs.readFileSync(f.path)], { type: f.mime }), f.name);
          r = await (await fetch(TELEGRAM_API + '/bot' + token + '/sendPhoto', { method: 'POST', body: form, signal: AbortSignal.timeout(60000) })).json().catch(() => null);
        } else {
          r = await tg(token, m.method, { chat_id: m.chat_id, ...m.payload });
        }
      } catch (e: any) { err = String((e && e.message) || e); }
      if (r && r.ok) {
        sent++;
        await pool.query('UPDATE st_outbox SET sent_at = now(), tries = tries + 1, error = NULL WHERE id = $1', [m.id]);
        /* A quotation message is remembered, with what it said, so it can be brought up to date when its order is decided. */
        const o = /^order:(\d+):(\d+)(?::(text|photo))?$/.exec(m.note);
        if (o && r.result && r.result.message_id) {
          await pool.query('INSERT INTO st_tg_messages(order_id, person_id, chat_id, message_id, kind, bot, body) VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [Number(o[1]), Number(o[2]), m.chat_id, r.result.message_id, o[3] || 'text', m.bot, String(m.payload.text || m.payload.caption || '')]);
        }
      } else {
        const why = err || (r && r.description) || 'no answer';
        /* Refused for good (never pressed Start, blocked the bot, a message that no longer exists): do not keep trying. */
        const final = !!r && r.error_code >= 400 && r.error_code < 500 && r.error_code !== 429;
        await pool.query('UPDATE st_outbox SET tries = CASE WHEN $3 THEN 5 ELSE tries + 1 END, error = $2 WHERE id = $1', [m.id, String(why).slice(0, 300), final]);
        if (log && !final) log.warn({ err: why }, 'store telegram send');
      }
    }
  } finally { sending = false; }
  return sent;
}
