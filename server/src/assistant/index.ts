/**
 * The plant assistant: answers staff questions on Telegram and WhatsApp with
 * Claude, looking things up through read-only tools (tools.ts).
 *
 * Settings live in the kv store (scope "assistant"), the API key with them,
 * never sent back to the browser. A conversation is remembered per chat for a
 * few hours, as plain text only (questions and answers, not tool calls), so a
 * follow-up like "and yesterday?" works without the history growing without
 * bound. Each answer is logged with its token use so the admin page can show
 * what the assistant is asked and what it costs.
 */
import Anthropic from '@anthropic-ai/sdk';
import { wb, commit } from '../app.js';
import { formatDate } from '../store/values.js';
import { toolsFor, limitsFor, type Asker } from './tools.js';

const SCOPE = 'assistant';
export const MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'] as const;
export const EFFORTS = ['low', 'medium', 'high'] as const;

export interface AssistantSettings {
  on: boolean; apiKey: string; model: string; effort: string;
  telegram: boolean; whatsapp: boolean; hourly: number;
}
const DEFAULTS: AssistantSettings = { on: false, apiKey: '', model: 'claude-opus-5-6', effort: 'medium', telegram: true, whatsapp: true, hourly: 30 };

export function aiSettings(): AssistantSettings {
  try { const v = wb.kvGet(SCOPE, 'settings'); return v ? { ...DEFAULTS, ...JSON.parse(v) } : { ...DEFAULTS }; } catch { return { ...DEFAULTS }; }
}
export function aiPublic() {
  const { apiKey, ...rest } = aiSettings();
  return { ...rest, keySet: !!apiKey, keyEnd: apiKey ? apiKey.slice(-4) : '', models: MODELS, efforts: EFFORTS };
}
export async function aiSave(next: Partial<AssistantSettings>): Promise<void> {
  const was = aiSettings();
  const s: AssistantSettings = {
    on: next.on === undefined ? was.on : !!next.on,
    apiKey: next.apiKey && String(next.apiKey).trim() ? String(next.apiKey).trim() : was.apiKey,   // empty box keeps the saved key
    model: (MODELS as readonly string[]).includes(String(next.model)) ? String(next.model) : was.model,
    effort: (EFFORTS as readonly string[]).includes(String(next.effort)) ? String(next.effort) : was.effort,
    telegram: next.telegram === undefined ? was.telegram : !!next.telegram,
    whatsapp: next.whatsapp === undefined ? was.whatsapp : !!next.whatsapp,
    hourly: Math.max(1, Math.min(500, Number(next.hourly ?? was.hourly) || DEFAULTS.hourly))
  };
  await commit(() => wb.kvSet(SCOPE, 'settings', JSON.stringify(s)));
  client = null;
}
export function aiReady(s = aiSettings()): boolean { return s.on && !!s.apiKey; }

/* --------------------------------------------------------------- log -- */
export interface AiLog { at: string; who: string; channel: string; q: string; ok: boolean; note?: string; tokens?: { in: number; out: number; cached: number } }
export function aiLog(): AiLog[] { try { return JSON.parse(wb.kvGet(SCOPE, 'log') || '[]'); } catch { return []; } }
async function logIt(e: AiLog): Promise<void> {
  await commit(() => wb.kvSet(SCOPE, 'log', JSON.stringify([e, ...aiLog()].slice(0, 80))));
}

/* ------------------------------------------------------------ prompt -- */
/* Stable, so it is cached: nothing that changes per request goes in here. */
const SYSTEM = `You are the assistant for Levanto Quartz, a quartz slab factory in Jaipur, inside the Slabworks production control app. Plant staff (operators, supervisors, admins) ask you about production, slabs, Q.C. and how to fill the app's forms, by Telegram or WhatsApp.

How the plant works:
- A slab moves through stages, each recorded on its own form: Batching (line A or B, design code, size, grit and filler bags) -> Resin -> Mixer -> Pressing -> Oven In -> Oven Out -> Trolley -> Calibration -> Q.C. Final (quality Perfect/Defect, defects, final grade) -> Dispatch.
- Shifts: Day 08:00-20:00, Night 20:00-08:00. A night belongs to the day it started: 03:00 on the 22nd is the 21st's night shift. "Production day" means the day the slab was batched.
- Q.C. Final grades: A, B, C are the main grades; A#, B#, C#, Sample and E also exist. Q.C. is the last step, so "polished" means the slab has its Q.C. Final entry. A slab with no Q.C. entry yet is "pending".
- Grade B and C slabs raise an alert: a supervisor must inspect and file a Grade Reporting form within a few hours.
- Costing compares what a slab should cost by its design's formula with what was actually used; more than 2% over is a problem.

How to answer:
- Look facts up with the tools; never guess numbers, dates or grades. If a tool finds nothing, say so plainly and suggest what to check (for example the slab number's spelling).
- Answer in the language the person writes in (English, Hindi or Hinglish), briefly: a few short lines, the key number first. This is a phone chat.
- Plain text only: no markdown, no tables, no headings, no asterisks. Use short lines and simple dashes for lists.
- You can only read; you cannot change, add or delete anything. For changes, tell them which form to fill or to ask their supervisor or admin.
- Only answer questions about the plant, its production and the app. Politely decline anything else.
- If something is not available to this person or in this chat, say so in one line, without explaining internals.`;

/* ----------------------------------------------------------- history -- */
const HISTORY_KEEP = 12;                 // messages (6 questions and answers)
const HISTORY_MS = 3 * 3600 * 1000;
const chats = new Map<string, { at: number; msgs: Anthropic.Beta.BetaMessageParam[] }>();
const asked = new Map<string, number[]>();   // username -> times of recent questions

let client: Anthropic | null = null;
function api(s: AssistantSettings): Anthropic {
  if (!client) client = new Anthropic({ apiKey: s.apiKey, maxRetries: 2, timeout: 120_000 });
  return client;
}

/**
 * One question, one answer. `chat` identifies the conversation (a Telegram
 * chat, a WhatsApp number). Never throws: a failure becomes a short apology
 * the person can read, and the detail goes in the log.
 */
export async function ask(who: Asker, chat: string, channel: string, question: string): Promise<string> {
  const s = aiSettings();
  const q = question.trim().slice(0, 2000);
  if (!q) return '';
  if (!aiReady(s)) return 'The assistant is switched off at the moment.';

  const now = Date.now();
  const times = (asked.get(who.username) || []).filter((t) => now - t < 3600_000);
  if (times.length >= s.hourly) return 'You have asked a lot this hour. Please try again a little later.';
  times.push(now); asked.set(who.username, times);

  let conv = chats.get(chat);
  if (!conv || now - conv.at > HISTORY_MS) conv = { at: now, msgs: [] };
  const header = '[' + formatDate(new Date(), 'EEE dd MMM yyyy HH:mm') + ' IST - ' + who.display + ' (' + who.role + ') - ' + channel +
    (who.group ? ' group chat' : '') + (limitsFor(who) ? ' - ' + limitsFor(who) : '') + ']';
  const messages: Anthropic.Beta.BetaMessageParam[] = [...conv.msgs, { role: 'user', content: header + '\n' + q }];

  const log: AiLog = { at: new Date().toISOString(), who: who.username, channel: channel + (who.group ? ' group' : ''), q: q.slice(0, 200), ok: false };
  const tokens = { in: 0, out: 0, cached: 0 };
  let answer = '';
  try {
    const runner = api(s).beta.messages.toolRunner({
      model: s.model,
      max_tokens: 16000,
      max_iterations: 8,
      /* No message thread: with Opus 5.6 a threaded run may skip the
         fallback models below, and one question is only a few requests. */
      thread: false,
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: s.effort as 'low' | 'medium' | 'high' },
      tools: toolsFor(who),
      messages,
      /* On a refusal the API re-runs the turn on a fallback model it picks.
         Claude Haiku 5.5 has no server-side fallback. */
      ...(s.model.startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const })
    } as any);
    let final: Anthropic.Beta.BetaMessage | null = null;
    for await (const m of runner as AsyncIterable<Anthropic.Beta.BetaMessage>) {
      final = m;
      tokens.in += m.usage.input_tokens || 0;
      tokens.out += m.usage.output_tokens || 0;
      tokens.cached += m.usage.cache_read_input_tokens || 0;
    }
    if (!final) throw new Error('no answer');
    if (final.stop_reason === 'refusal') {
      answer = 'Sorry, I can\'t help with that one.';
      log.note = 'refused';
    } else {
      answer = final.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (!answer) answer = 'Sorry, I could not put an answer together. Please ask again, a bit differently.';
      log.ok = true;
    }
  } catch (e: any) {
    if (e instanceof Anthropic.AuthenticationError) { answer = 'The assistant is not set up correctly. Please tell your admin.'; log.note = 'API key rejected'; }
    else if (e instanceof Anthropic.RateLimitError) { answer = 'The assistant is busy. Please try again in a minute.'; log.note = 'rate limited'; }
    else if (e instanceof Anthropic.APIError) { answer = 'The assistant could not answer just now. Please try again.'; log.note = 'API error ' + e.status + ': ' + String(e.message).slice(0, 160); }
    else { answer = 'The assistant could not answer just now. Please try again.'; log.note = String(e && e.message || e).slice(0, 160); }
  }
  log.tokens = tokens;
  if (log.ok) {
    conv.msgs = [...messages, { role: 'assistant' as const, content: answer }].slice(-HISTORY_KEEP);
    /* History must start with a question. */
    while (conv.msgs.length && conv.msgs[0].role !== 'user') conv.msgs.shift();
    conv.at = now;
    chats.set(chat, conv);
  }
  await logIt(log).catch(() => undefined);
  return answer;
}

/** Forget a chat's conversation (for "start over"). */
export function forget(chat: string): void { chats.delete(chat); }
