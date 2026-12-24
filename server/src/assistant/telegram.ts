/**
 * The server's own Telegram bots, listened to continuously (long polling):
 *
 *   help chatbot bot   connecting, and the chatbot's answers
 *   reports bot        connecting only (the report PDFs are sent from it)
 *
 * The grade reporting bot is not read here: the forms logic polls it itself,
 * once a minute, with its own linking.
 *
 * Connecting is the same everywhere: /start with the code (the forms app's
 * Connect button opens the bot with it), /link CODE, or the six-character code
 * from Menu > Notifications sent on its own. It is saved as the person's
 * Telegram chat id, which is the same for every bot, so connecting through any
 * one of the three bots connects them for all.
 *
 *   private chat, connected person -> chatbot: the answer; reports bot: "you are connected"
 *   private chat, anyone else      -> connecting
 *   group (chatbot only), bot mentioned or replied to, connected person -> the answer
 *   group, anything else           -> ignored
 *
 * Each bot keeps its own update offset.
 */
import { rt, wb, run, commit } from '../app.js';
import { TELEGRAM_API, ownReportsToken } from '../reports/bot.js';
import { isSuper } from '../super.js';
import { isPausedToken, CHAT_PAUSED_TEXT } from '../reports/pause.js';
import { ask, aiReady, aiSettings, forget, readPicture } from './index.js';
import { addPicture, PIC_MAX_BYTES } from './customreports.js';

type Kind = 'chat' | 'reports';
interface Loop { running: boolean; token: string; me: { id: number; username: string } | null }
const loops: Record<Kind, Loop> = { chat: { running: false, token: '', me: null }, reports: { running: false, token: '', me: null } };
let stopAsked = false;

const wantedToken = (k: Kind): string => k === 'chat' ? (aiReady(aiSettings()) ? aiSettings().botToken : '') : ownReportsToken();

async function tg(token: string, method: string, body: object, timeoutMs = 15000): Promise<any> {
  const res = await fetch(TELEGRAM_API + '/bot' + token + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
  });
  return res.json().catch(() => null);
}
const offsetScope = (k: Kind) => (k === 'chat' ? 'assistant' : 'reports');
const getOffset = (k: Kind) => parseInt(wb.kvGet(offsetScope(k), 'botOffset') || '0', 10) || 0;
const putOffset = (k: Kind, n: number) => commit(() => wb.kvSet(offsetScope(k), 'botOffset', String(n)));

/** Telegram takes 4096 characters a message: a longer answer goes as several, split between lines. */
async function reply(token: string, chatId: number, text: string, replyTo?: number): Promise<void> {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 4000) {
    let cut = rest.lastIndexOf('\n', 4000);
    if (cut < 2000) cut = rest.lastIndexOf(', ', 4000) + 1;          // one huge line: break after a comma
    if (cut < 1) cut = 4000;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) parts.push(rest);
  for (let i = 0; i < parts.length; i++) {
    await tg(token, 'sendMessage', { chat_id: chatId, text: parts[i], disable_web_page_preview: true,
      ...(replyTo && i === 0 ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) });
  }
}

/**
 * A picture someone sent to the chatbot (a photo, or a JPEG/PNG sent as a
 * file), kept for that conversation so a report can carry it as a logo or an
 * illustration. Returns what to tell them when it cannot be used.
 */
async function takePicture(token: string, msg: any, chatKey: string): Promise<{ ok: boolean; count: number; why?: string; data?: Buffer } | null> {
  const doc = msg.document && /^image\/(jpeg|png)$/i.test(String(msg.document.mime_type || '')) ? msg.document : null;
  if (msg.document && !doc && !msg.photo) return /^image\//i.test(String(msg.document.mime_type || '')) ? { ok: false, count: 0, why: 'I can use JPEG and PNG pictures only.' } : null;
  /* A photo comes in several sizes: the largest that is still a sensible size for a page. */
  const photo = Array.isArray(msg.photo) && msg.photo.length
    ? [...msg.photo].sort((a: any, b: any) => (b.width || 0) - (a.width || 0)).find((p: any) => (p.width || 0) <= 1600) || msg.photo[msg.photo.length - 1] : null;
  const f = doc || photo;
  if (!f) return null;
  if ((f.file_size || 0) > PIC_MAX_BYTES) return { ok: false, count: 0, why: 'That picture is too large; send one under 4 MB.' };
  try {
    const info = await tg(token, 'getFile', { file_id: f.file_id });
    if (!info || !info.ok || !info.result.file_path) return { ok: false, count: 0, why: 'Telegram did not hand over that picture. Please send it again.' };
    const res = await fetch(TELEGRAM_API + '/file/bot' + token + '/' + info.result.file_path, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) return { ok: false, count: 0, why: 'That picture could not be downloaded. Please send it again.' };
    const data = Buffer.from(await res.arrayBuffer());
    return { ...addPicture(chatKey, data), data };
  } catch { return { ok: false, count: 0, why: 'That picture could not be downloaded. Please send it again.' }; }
}
const GOT_PICTURE = 'Got the picture. Tell me what you want with it: a question about what it shows, or a report to put it in (as the logo at the top, or inside).';
/* A picture sent with no words belongs to whatever is said next, for a few minutes. */
const loose = new Map<string, { at: number; data: Buffer }>();
const LOOSE_MS = 10 * 60 * 1000;
type Seen = { text?: string; problem?: string; before?: boolean } | undefined;
/** The picture that goes with a question: the one that came with it, or one sent alone just before. Read, when a model that can look is set. */
async function pictureFor(chatKey: string, withIt?: Buffer): Promise<Seen> {
  const before = !withIt ? loose.get(chatKey) : undefined;
  loose.delete(chatKey);
  const data = withIt || (before && Date.now() - before.at < LOOSE_MS ? before.data : undefined);
  if (!data) return undefined;
  const mime = data[0] === 0x89 ? 'image/png' : 'image/jpeg';
  return { ...((await readPicture(data, mime)) || {}), before: !withIt };
}

/** A file (PDF or Excel) into a chat, from this bot. '' when it went, otherwise Telegram's reason. */
function fileSender(token: string, chatId: number, replyTo?: number) {
  return async (pdf: Buffer, filename: string, caption: string): Promise<string> => {
    const fd = new FormData();
    fd.append('chat_id', String(chatId));
    fd.append('caption', caption.slice(0, 1000));
    if (replyTo) fd.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
    fd.append('document', new Blob([new Uint8Array(pdf)], { type: /\.xlsx$/i.test(filename) ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf' }), filename);
    try {
      void tg(token, 'sendChatAction', { chat_id: chatId, action: 'upload_document' }).catch(() => undefined);
      const res = await fetch(TELEGRAM_API + '/bot' + token + '/sendDocument', { method: 'POST', body: fd, signal: AbortSignal.timeout(60000) });
      const j: any = await res.json().catch(() => null);
      return j && j.ok ? '' : String((j && j.description) || 'HTTP ' + res.status);
    } catch (e: any) { return String(e && e.message || e); }
  };
}

/**
 * Telegram's "typing…" lasts five seconds. A question that takes a minute must
 * not look like silence, so it is renewed until the answer is ready.
 */
async function whileTyping<T>(token: string, chatId: number, work: () => Promise<T>): Promise<T> {
  const tick = () => { void tg(token, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => undefined); };
  tick();
  const timer = setInterval(tick, 4500);
  try { return await work(); } finally { clearInterval(timer); }
}

/* One question at a time per chat, in the order asked. */
const lanes = new Map<number, Promise<void>>();
function inLane(chatId: number, job: () => Promise<void>): void {
  const next = (lanes.get(chatId) || Promise.resolve()).then(job, job).catch(() => undefined);
  lanes.set(chatId, next);
}

const LINKING = /^\/(?:start|link)(?:@\w+)?(?:\s+\S+)?$|^[A-Za-z0-9]{6}$/i;
const told = new Map<number, number>();         // person -> last "connect first" time
const HELLO: Record<Kind, string> = {
  chat: 'Ask me about production, slabs, Q.C. or how to fill a form, or ask for a report made your way: tables, charts, your own headers and colours. Send /new to start a fresh conversation.',
  reports: 'The reports you are set up for will arrive here.'
};

/** Connecting: the six-character code from Menu > Notifications, saved as this chat id. */
async function linkHere(k: Kind, token: string, chatId: number, text: string): Promise<void> {
  const already: any = rt.call('fUserByChatId_', [chatId]);
  const m = text.match(/^\/(?:start|link)(?:@\w+)?(?:\s+(\S+))?$/i);
  const code = m ? String(m[1] || '').trim() : /^[A-Za-z0-9]{6}$/.test(text) ? text : '';
  if (already && already.active) { await reply(token, chatId, 'You are connected, ' + (already.display || already.username) + '. ' + HELLO[k]); return; }
  if (!code) {
    await reply(token, chatId, 'To connect, open Slabworks (the forms app), go to Menu > Notifications and tap Connect to Telegram. ' +
      'Or copy the six-character code shown there and send it to me here as a message.');
    return;
  }
  const u: any = rt.call('fUserByTelegramCode_', [code]);
  if (!u) { await reply(token, chatId, 'That code is not recognised, or it has already been used. Open Slabworks > Menu > Notifications for a fresh one.'); return; }
  await run('fSetChatId_', [u.row, chatId]);
  try { await run('fSetTelegramCode_', [u.row, '']); } catch { /* the code is spent either way */ }
  await reply(token, chatId, 'Connected. You are ' + (u.display || u.username) + '. ' + HELLO[k]);
}

async function handle(k: Kind, token: string, u: any): Promise<void> {
  const msg = u && u.message;
  if (!msg || !msg.chat) return;
  const text = String(msg.text || msg.caption || '').trim();
  const group = msg.chat.type === 'group' || msg.chat.type === 'supergroup';
  const hasPicture = !!(msg.photo || msg.document);

  if (!group) {
    const linked: any = (text || hasPicture) && !LINKING.test(text) ? rt.call('fUserByChatId_', [msg.chat.id]) : null;
    if (!linked || !linked.active) { await linkHere(k, token, msg.chat.id, text); return; }
    if (k === 'reports') { await reply(token, msg.chat.id, 'You are connected, ' + (linked.display || linked.username) + '. ' + HELLO.reports); return; }
    if (isPausedToken(token)) { await reply(token, msg.chat.id, CHAT_PAUSED_TEXT); return; }
    if (/^\/(new|reset)\b/i.test(text)) { forget('tg:' + msg.chat.id); await reply(token, msg.chat.id, 'Starting fresh. ' + HELLO.chat); return; }
    let withIt: Buffer | undefined;
    if (hasPicture) {
      const got = await takePicture(token, msg, 'tg:' + msg.chat.id);
      if (got && !got.ok) { await reply(token, msg.chat.id, got.why || 'That picture cannot be used.'); return; }
      if (got && got.data && !text) { loose.set('tg:' + msg.chat.id, { at: Date.now(), data: got.data }); await reply(token, msg.chat.id, GOT_PICTURE); return; }
      if (got && got.data) withIt = got.data;
    }
    if (!text) return;
    inLane(msg.chat.id, async () => {
      const a = await whileTyping(token, msg.chat.id, async () => ask({ username: linked.username, display: linked.display || linked.username, role: linked.role, group: false, super: isSuper(linked.username),
        picture: await pictureFor('tg:' + msg.chat.id, withIt),
        sendFile: fileSender(token, msg.chat.id), sendText: (t) => reply(token, msg.chat.id, t) }, 'tg:' + msg.chat.id, 'Telegram', text));
      if (a) await reply(token, msg.chat.id, a);
    });
    return;
  }

  /* A group: the chatbot only, and only when it is addressed. */
  const me = loops[k].me;
  if (k !== 'chat' || (!text && !hasPicture) || !me) return;
  const mention = '@' + me.username.toLowerCase();
  const toBot = text.toLowerCase().includes(mention) || (msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.id === me.id);
  if (!toBot) return;
  const q = text.replace(new RegExp('@' + me.username, 'ig'), '').trim();
  const from: any = msg.from ? rt.call('fUserByChatId_', [msg.from.id]) : null;
  if (!from || !from.active) {
    const at = told.get(msg.from && msg.from.id) || 0;
    if (Date.now() - at > 6 * 3600_000) {
      told.set(msg.from && msg.from.id, Date.now());
      await reply(token, msg.chat.id, 'I only answer people connected to Slabworks: open the forms app, Menu > Notifications, and tap Connect to Telegram.', msg.message_id);
    }
    return;
  }
  if (!q && !hasPicture) return;
  if (isPausedToken(token)) { await reply(token, msg.chat.id, CHAT_PAUSED_TEXT, msg.message_id); return; }
  const groupKey = 'tg:' + msg.chat.id + ':' + msg.from.id;
  let groupPic: Buffer | undefined;
  if (hasPicture) {
    const got = await takePicture(token, msg, groupKey);
    if (got && !got.ok) { await reply(token, msg.chat.id, got.why || 'That picture cannot be used.', msg.message_id); return; }
    if (got && got.data && !q) { loose.set(groupKey, { at: Date.now(), data: got.data }); await reply(token, msg.chat.id, GOT_PICTURE, msg.message_id); return; }
    if (got && got.data) groupPic = got.data;
  }
  if (!q) return;
  inLane(msg.chat.id, async () => {
    /* One conversation per person per group, so two people's threads don't mix. */
    const a = await whileTyping(token, msg.chat.id, async () => ask({ username: from.username, display: from.display || from.username, role: from.role, group: true, super: isSuper(from.username),
      picture: await pictureFor(groupKey, groupPic),
      sendFile: fileSender(token, msg.chat.id, msg.message_id), sendText: (t) => reply(token, msg.chat.id, t, msg.message_id) },
      'tg:' + msg.chat.id + ':' + msg.from.id, 'Telegram', q));
    if (a) await reply(token, msg.chat.id, a, msg.message_id);
  });
}

/** One bot's listening loop. Ends by itself when the bot is switched off or changed. */
async function loop(k: Kind, log: { warn: (o: any, m: string) => void }): Promise<void> {
  const L = loops[k];
  L.running = true;
  L.token = wantedToken(k);
  L.me = null;
  let fails = 0;
  try {
    while (!stopAsked && L.token && wantedToken(k) === L.token) {
      if (!L.me) {
        const r = await tg(L.token, 'getMe', {}).catch(() => null);
        if (r && r.ok) L.me = { id: r.result.id, username: r.result.username };
      }
      let offset = getOffset(k);
      let r: any = null;
      try { r = await tg(L.token, 'getUpdates', { offset, timeout: 25, limit: 50, allowed_updates: ['message'] }, 40000); }
      catch { r = null; }
      if (!r || !r.ok) {
        /* 409 Conflict: another server reads this same bot (the same token used
           twice). Each takes the other's messages, so it is worth saying. */
        if (++fails % 10 === 1) log.warn({ bot: k, err: r && r.description }, 'telegram listening');
        await new Promise((res) => setTimeout(res, Math.min(30000, 2000 * fails)));
        continue;
      }
      fails = 0;
      for (const u of r.result || []) {
        if (u && u.update_id >= offset) offset = u.update_id + 1;
        try { await handle(k, L.token, u); } catch (e: any) { log.warn({ bot: k, err: String(e && e.message || e) }, 'telegram message'); }
      }
      if ((r.result || []).length) await putOffset(k, offset);
    }
  } finally { L.running = false; }
}

/** Called by the scheduler every few seconds: keeps each bot's loop running when it should be. */
export function tgEnsure(log: { warn: (o: any, m: string) => void }): void {
  stopAsked = false;
  for (const k of ['chat', 'reports'] as Kind[]) if (!loops[k].running && wantedToken(k)) void loop(k, log);
}
export function tgStop(): void { stopAsked = true; }
