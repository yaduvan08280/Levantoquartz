/**
 * WhatsApp's webhook: where Meta delivers the messages people send to the
 * business number, for the assistant to answer.
 *
 *   GET  /webhooks/whatsapp   Meta's one-time check: echo hub.challenge when
 *                             hub.verify_token is ours (admin page shows it)
 *   POST /webhooks/whatsapp   messages; accepted only with a valid
 *                             X-Hub-Signature-256 made with the app secret
 *
 * Meta wants a 200 at once and retries otherwise, so the answer is worked out
 * after replying, and a message id seen before is ignored.
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { rt } from '../app.js';
import { waSettings, waReady, waSendText, userByNumber } from '../reports/whatsapp.js';
import { ask, aiReady, aiSettings, forget } from '../assistant/index.js';

const seen = new Map<string, number>();
const told = new Map<string, number>();
function firstTime(id: string): boolean {
  const now = Date.now();
  if (seen.size > 5000) for (const [k, t] of seen) if (now - t > 24 * 3600_000) seen.delete(k);
  if (seen.has(id)) return false;
  seen.set(id, now);
  return true;
}
/* One question at a time per person, in the order asked. */
const lanes = new Map<string, Promise<void>>();
function inLane(key: string, job: () => Promise<void>): void {
  const next = (lanes.get(key) || Promise.resolve()).then(job, job).catch(() => undefined);
  lanes.set(key, next);
}

async function answer(from: string, text: string, log: { warn: (o: any, m: string) => void }): Promise<void> {
  const s = aiSettings();
  if (!aiReady(s) || !s.whatsapp) return;
  const username = userByNumber(from);
  const u: any = username ? rt.call('fFindUser_', [username]) : null;
  if (!u || !u.active) {
    /* Someone not in Slabworks: say so once a day, then stay quiet. */
    if (Date.now() - (told.get(from) || 0) > 24 * 3600_000) {
      told.set(from, Date.now());
      await waSendText(from, 'This number is not registered in Slabworks. Ask your admin to add your WhatsApp number in the admin panel.').catch(() => undefined);
    }
    return;
  }
  if (/^\/?(new|reset)$/i.test(text.trim())) { forget('wa:' + from); await waSendText(from, 'Starting fresh. Ask me anything about production, slabs or the forms.'); return; }
  const reply = await ask({ username: u.username, display: u.display || u.username, role: u.role, group: false }, 'wa:' + from, 'WhatsApp', text);
  if (reply) await waSendText(from, reply).catch((e) => log.warn({ err: String(e && e.message || e) }, 'whatsapp reply'));
}

export async function whatsappHookRoutes(app: FastifyInstance): Promise<void> {
  /* The signature is over the exact bytes Meta sent, so this route reads the
     body as text and parses it itself. */
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = (req.query || {}) as Record<string, string>;
    const mine = waSettings().verifyToken;
    if (q['hub.mode'] === 'subscribe' && mine && q['hub.verify_token'] === mine) return reply.type('text/plain').send(String(q['hub.challenge'] || ''));
    return reply.code(403).send('Forbidden');
  });

  app.post('/webhooks/whatsapp', async (req, reply) => {
    const raw = typeof req.body === 'string' ? req.body : '';
    const s = waSettings();
    const sig = String(req.headers['x-hub-signature-256'] || '');
    const want = s.appSecret ? 'sha256=' + crypto.createHmac('sha256', s.appSecret).update(raw, 'utf8').digest('hex') : '';
    if (!want || sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) {
      return reply.code(401).send('Bad signature');
    }
    let body: any = null;
    try { body = JSON.parse(raw); } catch { return reply.code(400).send('Bad JSON'); }
    if (waReady(s)) for (const entry of body.entry || []) for (const ch of entry.changes || []) {
      const v = ch && ch.value;
      if (!v || !Array.isArray(v.messages)) continue;
      for (const m of v.messages) {
        if (!m || !m.id || !firstTime(m.id)) continue;
        const text = m.type === 'text' ? String(m.text && m.text.body || '') : m.type === 'button' ? String(m.button && m.button.text || '') : '';
        if (!text.trim()) continue;
        const from = String(m.from || '');
        inLane(from, () => answer(from, text, app.log));      // answered after the 200, not before
      }
    }
    return reply.code(200).send('OK');
  });
}
