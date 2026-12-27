import { useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api';

type Kind = 'polishing' | 'production' | 'pending' | 'costing';
type BotId = 'grade' | 'reports' | 'chat' | 'marketing' | 'tracker' | 'store' | 'quote';
const BOT_NAME: Record<BotId, string> = { grade: 'grade reporting bot', reports: 'reports bot', chat: 'help chatbot', marketing: 'Domestic Marketing bot', tracker: 'Container Tracker bot', store: 'Store bot', quote: 'Store quotations bot' };
type Cfg = Record<Kind, { on: boolean; to: string[] }>;
interface LogEntry { at: string; kind: Kind; day: string; to: string[]; ok: boolean; note: string; by?: string }
interface Ai { on: boolean; keySet: boolean; keyEnd: string; model: string; baseUrl: string; hourly: number; botSet: boolean; botUsername: string; models: string[]; visionModel: string }
interface AiLog { at: string; who: string; channel: string; q: string; ok: boolean; note?: string; tokens?: { in: number; out: number; cached: number }; sql?: string[] }
interface Page {
  config: Cfg; botReady: boolean; sendAt: { h: number; m: number }; threshold: number; yesterday: string;
  reportsBot: { set: boolean; username: string; tokenEnd: string }; gradeBotReady: boolean;
  appBots: { app: 'marketing' | 'tracker'; label: string; set: boolean; username: string; tokenEnd: string }[];
  storeBots: { id: 'store' | 'quote'; set: boolean; username: string; tokenEnd: string }[];
  gradeBot: { set: boolean; username: string; tokenEnd: string; polling: boolean; scanning: boolean; grades: string;
    team: { username: string; name: string; role: string; linked: boolean }[] };
  assistant: Ai; assistantLog: AiLog[];
  custom: { id: string; name: string; report: string; format: string; to: string[]; when: string; on: boolean; next: string;
    last?: { at: string; ok: boolean; reached: string[]; note?: string } }[];
  people: { username: string; display: string; linked: boolean }[];
  connected: { id: string; username: string; name: string; apps: string[] }[];
  pause: Record<BotId, { set: boolean; paused: { at: string; by: string } | null; reach: number }>;
  log: LogEntry[];
  productionDays: { day: string; total: number; done: number; sent: string }[];
}

const KINDS: Kind[] = ['polishing', 'production', 'pending', 'costing'];
const TITLE: Record<Kind, string> = {
  polishing: 'Day-wise polishing report',
  production: 'Production report',
  pending: 'Raw slabs pending Q.C.',
  costing: 'Costing & extras report'
};
const WHAT: Record<Kind, string> = {
  polishing: 'The slabs that had their Q.C. yesterday, whatever day they were made: day and night shift, by design and size, with totals of A, B and C, and the A / B / C share of the day at the end.',
  production: 'For one production day, by design and size: totals of A, B and C, pending and total, with the A / B / C percentages at the end.',
  pending: 'Every production day that still has slabs without Q.C., with how many; then the same again by design and size.',
  costing: 'Yesterday\'s production per shift, by design and size: cost as per formula, original production cost, extra resin, grit and filler (negative when less was used). Cost in green up to +2% over the formula, red above.'
};
const DAY_BASED: Record<Kind, boolean> = { polishing: true, production: true, pending: false, costing: true };
/* The Store app's two bots: what each is for. */
const STORE_BOT: Record<'store' | 'quote', { title: string; what: string }> = {
  store: {
    title: 'Store bot',
    what: 'Sends the Store app\'s alerts (what needs a person: indents, breakdowns, deliveries, invoices). People connect from the Store app\'s Menu > Telegram.'
  },
  quote: {
    title: 'Store quotations bot',
    what: 'Used only to send quotations to the administrators who approve them: each quotation arrives as a message with its photo and an Approve button. ' +
      'Each approver opens this bot once and presses Start (the Store app\'s Menu > Telegram has the link). Until this bot is set, quotations go out from the Store bot.'
  }
};

/* A whole bot token, as @BotFather sends it: only then is it worth checking with Telegram. */
const TOKEN = /^\d{6,}:[A-Za-z0-9_-]{30,}$/;
const SAVE_AFTER_MS = 2000;

const fmtDay = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', weekday: 'short' });
const fmtAt = (s: string) => new Date(s).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export function Reports() {
  const [page, setPage] = useState<Page | null>(null);
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [day, setDay] = useState<Record<Kind, string>>({ polishing: '', production: '', pending: '', costing: '' });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [ai, setAi] = useState<Ai & { apiKey: string; botToken: string } | null>(null);
  const [botTok, setBotTok] = useState('');
  const [gradeTok, setGradeTok] = useState('');
  const [appTok, setAppTok] = useState<Record<string, string>>({});
  const [storeTok, setStoreTok] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState<Kind | ''>('');
  const [find, setFind] = useState('');
  /* Everything on this page saves itself 2 seconds after the last change. */
  const [saving, setSaving] = useState<'' | 'saving' | 'saved' | 'error'>('');
  const [saveErr, setSaveErr] = useState('');
  const cfgRef = useRef<Cfg | null>(null); cfgRef.current = cfg;
  const aiRef = useRef<typeof ai>(null); aiRef.current = ai;
  const savedCfg = useRef('');       // the config as last saved (or loaded)
  const savedAi = useRef('');        // the chatbot settings as last saved (without key and token)

  const aiPlain = (a: Ai) => JSON.stringify({ on: a.on, model: a.model, hourly: a.hourly, visionModel: a.visionModel || '' });
  /** A fresh page from the server. Settings being edited on screen are kept. */
  const take = (p: Page, first = false) => {
    setPage(p);
    if (first || JSON.stringify(cfgRef.current) === savedCfg.current) { setCfg(p.config); }
    savedCfg.current = JSON.stringify(p.config);
    if (first || !aiRef.current || aiPlain(aiRef.current) === savedAi.current) setAi((a) => ({ ...p.assistant, apiKey: first || !a ? '' : a.apiKey, botToken: first || !a ? '' : a.botToken }));
    savedAi.current = aiPlain(p.assistant);
    setDay((d) => Object.fromEntries(KINDS.map((k) => [k, d[k] || p.yesterday])) as Record<Kind, string>);
  };
  useEffect(() => { api('/reports').then((p) => take(p, true)).catch((e) => setMsg({ kind: 'err', text: e.message })); }, []);

  /** Runs a save; the page shows Saving… / All changes saved / the problem. */
  const autosave = async (what: () => Promise<Page>) => {
    setSaving('saving'); setSaveErr('');
    try { take(await what()); setSaving('saved'); return true; }
    catch (e: any) { setSaving('error'); setSaveErr(e.message); return false; }
  };
  /* Who gets which report, and on/off. */
  useEffect(() => {
    if (!cfg || JSON.stringify(cfg) === savedCfg.current) return;
    const t = setTimeout(() => autosave(() => api('/reports', { method: 'PUT', json: { config: cfg } })), SAVE_AFTER_MS);
    return () => clearTimeout(t);
  }, [cfg]);
  /* The chatbot: on/off, model, limit; the key and the bot token once they are whole. */
  useEffect(() => {
    if (!ai) return;
    const keyReady = ai.apiKey.trim().length >= 20, tokReady = TOKEN.test(ai.botToken.trim());
    if (aiPlain(ai) === savedAi.current && !keyReady && !tokReady) return;
    const t = setTimeout(async () => {
      const sent = { ...ai, apiKey: keyReady ? ai.apiKey.trim() : '', botToken: tokReady ? ai.botToken.trim() : '' };
      if (await autosave(() => api('/assistant', { method: 'PUT', json: { settings: sent } })))
        setAi((a) => a && ({ ...a, apiKey: keyReady && a.apiKey === ai.apiKey ? '' : a.apiKey, botToken: tokReady && a.botToken === ai.botToken ? '' : a.botToken }));
    }, SAVE_AFTER_MS);
    return () => clearTimeout(t);
  }, [ai]);
  /* Bot tokens: saved once a whole token has been pasted. */
  const tokenSave = (value: string, save: () => Promise<boolean>) => {
    if (!TOKEN.test(value.trim())) return;
    const t = setTimeout(save, SAVE_AFTER_MS);
    return () => clearTimeout(t);
  };
  useEffect(() => tokenSave(gradeTok, async () => { const ok = await autosave(() => api('/telegram/grade-bot', { method: 'PUT', json: { token: gradeTok.trim() } })); setGradeTok(''); return ok; }), [gradeTok]);
  useEffect(() => tokenSave(botTok, async () => { const ok = await autosave(() => api('/reports/bot', { method: 'PUT', json: { token: botTok.trim() } })); setBotTok(''); return ok; }), [botTok]);
  useEffect(() => {
    const app = Object.keys(appTok).find((k) => TOKEN.test((appTok[k] || '').trim()));
    if (!app) return;
    return tokenSave(appTok[app], async () => { const ok = await autosave(() => api('/telegram/app-bot/' + app, { method: 'PUT', json: { token: appTok[app].trim() } })); setAppTok((x) => ({ ...x, [app]: '' })); return ok; });
  }, [appTok]);
  useEffect(() => {
    const kind = Object.keys(storeTok).find((k) => TOKEN.test((storeTok[k] || '').trim()));
    if (!kind) return;
    return tokenSave(storeTok[kind], async () => { const ok = await autosave(() => api('/telegram/store-bot/' + kind, { method: 'PUT', json: { token: storeTok[kind].trim() } })); setStoreTok((x) => ({ ...x, [kind]: '' })); return ok; });
  }, [storeTok]);

  if (!page || !cfg || !ai) return <>{msg ? <div className={'alert ' + msg.kind}>{msg.text}</div> : <p className="muted">Loading…</p>}</>;

  const dirty = JSON.stringify(cfg) !== savedCfg.current;
  const time = String(page.sendAt.h).padStart(2, '0') + ':' + String(page.sendAt.m).padStart(2, '0');
  const when: Record<Kind, string> = {
    polishing: 'Every morning at ' + time + ', for yesterday (both shifts).',
    production: 'Once per production day, as soon as ' + Math.round(page.threshold * 100) + '% of its slabs have Q.C. (checked every 10 minutes).',
    pending: 'Every morning at ' + time + '.',
    costing: 'Every morning at ' + time + ', for yesterday\'s production.'
  };

  const addTo = (k: Kind, u: string) => { if (!cfg[k].to.includes(u)) setCfg({ ...cfg, [k]: { ...cfg[k], to: [...cfg[k].to, u] } }); };
  const removeFrom = (k: Kind, u: string) => setCfg({ ...cfg, [k]: { ...cfg[k], to: cfg[k].to.filter((x) => x !== u) } });
  const nameOf = (u: string) => (page.people.find((p) => p.username === u) || { display: u }).display;
  const linkedOf = (u: string) => !!(page.people.find((p) => p.username === u) || { linked: false }).linked;
  /* Search as you type: every word must appear in the name or username. */
  const matches = (k: Kind) => {
    const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return page.people
      .filter((p) => !cfg[k].to.includes(p.username))
      .filter((p) => words.every((w) => (p.display + ' ' + p.username).toLowerCase().includes(w)))
      .sort((a, b) => Number(b.linked) - Number(a.linked) || a.display.localeCompare(b.display))
      .slice(0, 12);
  };
  const disconnect = async (p: Page['connected'][number]) => {
    if (!confirm('Disconnect ' + p.name + '\'s Telegram in ' + p.apps.join(', ') + '?\n\nThey stop getting messages there until they connect again.')) return;
    setBusy('dc-' + p.id); setMsg(null);
    try {
      const r = await api('/telegram/disconnect', { method: 'POST', json: { id: p.id } });
      take(r); setMsg({ kind: 'ok', text: p.name + ' disconnected from Telegram in ' + r.disconnected.join(', ') + '.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const preview = async (k: Kind) => {
    setBusy('pdf-' + k); setMsg(null);
    const w = window.open('', '_blank');
    try {
      const res = await fetch('/api/admin/reports/pdf?kind=' + k + '&day=' + day[k], { headers: { Authorization: 'Bearer ' + getToken() } });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) || {}).error || 'The report could not be made (HTTP ' + res.status + ').');
      const url = URL.createObjectURL(await res.blob());
      if (w) w.location.href = url; else location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e: any) { if (w) w.close(); setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  /* Actions that are not settings: removing a bot, alert checking, the reset. */
  const action = async (id: string, call: () => Promise<Page>, done: string) => {
    setBusy(id); setMsg(null);
    try { take(await call()); setMsg({ kind: 'ok', text: done }); }
    catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  /* Pausing: a last message to everyone the bot writes to, then nothing until resumed. */
  const pauseBot = async (bot: BotId | 'all', paused: boolean) => {
    const ids = (bot === 'all' ? (Object.keys(page.pause) as BotId[]) : [bot]).filter((id) => page.pause[id].set && !!page.pause[id].paused !== paused);
    if (!ids.length) return;
    const reach = ids.reduce((n, id) => n + page.pause[id].reach, 0);
    const what = bot === 'all' ? 'all bots' : 'the ' + BOT_NAME[bot];
    const text = paused
      ? 'Pause notifications from ' + what + '?\n\nFirst ' + reach + ' message' + (reach === 1 ? '' : 's') + ' go out: "Notifications are paused, as the app is in maintenance." ' +
        'Then nothing is sent until you resume: whatever would have been sent meanwhile is lost.' + (ids.includes('chat') ? ' The help chatbot answers that it is in maintenance.' : '')
      : 'Resume notifications from ' + what + '?\n\n' + reach + ' message' + (reach === 1 ? '' : 's') + ' go out: "Notifications are now live. Some notifications were lost while they were paused, so please check the app once."';
    if (!confirm(text)) return;
    setBusy('pause-' + bot); setMsg(null);
    try {
      const r = await api('/telegram/pause', { method: 'POST', json: { bot, paused } });
      take(r);
      const parts = (r.changed as { bot: BotId; label: string; sent: number; failed: number; lost?: number }[]).map((c) => c.bot === 'chat'
        ? c.label + (paused ? ': answers that it is in maintenance' : ': answering again')
        : c.label + ': told ' + c.sent + (c.failed ? ' (' + c.failed + ' could not be reached)' : '') + (c.lost ? ', ' + c.lost + ' notification' + (c.lost === 1 ? '' : 's') + ' were not sent while paused' : ''));
      setMsg({ kind: 'ok', text: (paused ? 'Paused. ' : 'Live again. ') + parts.join('; ') + '.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const pauseRow = (id: BotId) => {
    const st = page.pause[id];
    if (!st || !st.set) return null;
    return (
      <div className="toolbar" style={{ marginTop: 12 }}>
        {st.paused
          ? <span className="pill warn" style={{ textTransform: 'none' }}>Paused since {fmtAt(st.paused.at)}{st.paused.by ? ' by ' + st.paused.by : ''}</span>
          : <span className="pill" style={{ textTransform: 'none' }}>Notifications live</span>}
        <button className="btn" disabled={!!busy} onClick={() => pauseBot(id, !st.paused)}>
          {busy === 'pause-' + id ? (st.paused ? 'Resuming…' : 'Pausing…') : st.paused ? 'Resume notifications' : 'Pause notifications'}</button>
        {id !== 'chat' && <span className="muted">{st.reach} {st.reach === 1 ? 'person gets' : 'people get'} the {st.paused ? 'resume' : 'pause'} message.</span>}
      </div>
    );
  };
  const anyPaused = (Object.keys(page.pause) as BotId[]).some((id) => page.pause[id].set && page.pause[id].paused);
  const anyLive = (Object.keys(page.pause) as BotId[]).some((id) => page.pause[id].set && !page.pause[id].paused);
  const tokenHint = (v: string) => v.trim() && !TOKEN.test(v.trim())
    ? <p className="muted" style={{ marginTop: 6 }}>Paste the whole token, as @BotFather sends it: it saves itself once complete.</p> : null;
  /* What stops when one of the Store's bots is taken away: quotations fall back on the Store bot while it is set. */
  const storeBotRemoved = (id: 'store' | 'quote') => {
    const other = (page.storeBots || []).some((b) => b.id !== id && b.set);
    if (id === 'quote') return 'Store quotations bot removed: quotations ' + (other ? 'go out from the Store bot again.' : 'stop arriving on Telegram until a bot is set again. They still show in the Store app.');
    return 'Store bot removed: the Store app\'s alerts' + (other ? '' : ' and quotations') + ' stop arriving on Telegram until a bot is set again. They still show in the Store app.';
  };
  const customAct = async (c: Page['custom'][number], what: 'on' | 'off' | 'remove' | 'send') => {
    if (what === 'remove' && !confirm('Remove the scheduled report "' + c.name + '"?\n\nIt stops going out. The people who got it are not told.')) return;
    setBusy('custom-' + what + '-' + c.id); setMsg(null);
    try {
      const r = await api('/reports/custom', { method: 'POST', json: { id: c.id, action: what } });
      take(r);
      setMsg({ kind: 'ok', text: what === 'send' ? '"' + c.name + '" sent to ' + r.sent.to.join(', ') + '.' + (r.sent.note ? ' Not to: ' + r.sent.note + '.' : '')
        : '"' + c.name + '" ' + (what === 'remove' ? 'removed.' : what === 'on' ? 'is on again.' : 'is paused.') });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const sendNow = async (k: Kind) => {
    setBusy('send-' + k); setMsg(null);
    try {
      if (dirty) take(await api('/reports', { method: 'PUT', json: { config: cfg } }));     // the latest ticks, without waiting
      const r = await api('/reports/send', { method: 'POST', json: { kind: k, day: day[k] } });
      take(r.page);
      setMsg({ kind: 'ok', text: TITLE[k] + ' sent to ' + r.sent.to.join(', ') + '.' + (r.sent.note ? ' Not to: ' + r.sent.note + '.' : '') });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };

  return (
    <>
      <header className="head"><div><h1>Telegram &amp; Reports</h1><p className="muted">Every app's Telegram bot, the reports and who gets them. Changes save themselves.</p></div>
        <span className={saving === 'error' ? 'pill gone' : 'pill'} style={{ textTransform: 'none', alignSelf: 'center' }} title={saveErr}>
          {saving === 'error' ? 'Not saved' : saving === 'saving' || dirty ? 'Saving…' : 'All changes saved'}</span></header>
      {saving === 'error' && <div className="alert err">Not saved: {saveErr}</div>}
      {msg && <div className={'alert ' + msg.kind}>{msg.text}</div>}
      {!page.botReady && <div className="alert err">No Telegram bot is set up, so nothing can be sent. Add the reports bot below.</div>}

      <section className="card pad">
        <h2>Maintenance</h2>
        <p className="muted">
          Pause every bot at once before working on the app. Each sends a last message, "notifications are paused, as the app is in maintenance", and then
          nothing until you resume; on resume each says notifications are live again and that some were lost, so people check the app once.
          Each bot below can also be paused on its own.
        </p>
        <div className="toolbar">
          {anyPaused && <span className="pill warn" style={{ textTransform: 'none' }}>{(Object.keys(page.pause) as BotId[]).filter((id) => page.pause[id].paused).map((id) => BOT_NAME[id]).join(', ')} paused</span>}
          <button className="btn primary" disabled={!!busy || !anyLive} onClick={() => pauseBot('all', true)}>{busy === 'pause-all' ? 'Working…' : 'Pause all notifications'}</button>
          <button className="btn" disabled={!!busy || !anyPaused} onClick={() => pauseBot('all', false)}>Resume all</button>
        </div>
      </section>

      <section className="card pad">
        <h2>Grade reporting bot</h2>
        <p className="muted">
          Tells supervisors and admins when Q.C. Final grades a slab {page.gradeBot.grades || 'B or C'}, with a link to the Grade Reporting form; and
          it is the bot people connect through, in the forms app under Menu &rarr; Notifications.
        </p>
        {page.gradeBot.set
          ? <p><b>{page.gradeBot.username ? '@' + page.gradeBot.username : 'Set'}</b> <span className="muted">(token ends in …{page.gradeBot.tokenEnd})</span></p>
          : <p className="muted">Not set up yet. In Telegram, message <b>@BotFather</b>, send <b>/newbot</b>, answer its two questions, and paste the token it sends here.</p>}
        <div className="toolbar">
          <input type="password" autoComplete="off" style={{ maxWidth: 420 }} value={gradeTok} onChange={(e) => setGradeTok(e.target.value)}
            placeholder={page.gradeBot.set ? 'paste a new token to change the bot' : 'bot token from @BotFather'} />
          {page.gradeBot.set && <button className="btn" disabled={!!busy} onClick={() => {
            if (!confirm('Remove the grade reporting bot?\n\nB / C grade alerts stop being sent, and people connect through the reports bot instead. You can add a bot again at any time.')) return;
            action('grade-remove', () => api('/telegram/grade-bot', { method: 'DELETE' }), 'Grade reporting bot removed: grade alerts are not sent until a bot is set again.');
          }}>Remove</button>}
        </div>
        {tokenHint(gradeTok)}
        {pauseRow('grade')}
        {page.gradeBot.set && <>
          <div className="sublabel" style={{ marginTop: 14 }}>Alert checking</div>
          {page.gradeBot.scanning
            ? <p>Q.C. Final is being watched: checked every five minutes, so a {page.gradeBot.grades || 'B or C'} reaches Telegram within five minutes of Q.C. saving it.</p>
            : <div className="toolbar"><span><b>Nothing is watching Q.C. Final</b>, so no alert will be raised.</span>
                <button className="btn primary" disabled={!!busy} onClick={() => action('grade-alerts', () => api('/telegram/alert-checking', { method: 'POST' }), 'Q.C. Final is being watched now.')}>{busy === 'grade-alerts' ? 'Setting up…' : 'Turn on alert checking'}</button></div>}
          <div className="sublabel" style={{ marginTop: 14 }}>If the bot goes quiet or repeats itself</div>
          <div className="toolbar">
            <span className="muted">Throws away anything Telegram is still holding and makes sure the bot is checked every minute.{page.gradeBot.polling ? '' : ' (It is not being checked right now.)'}</span>
            <button className="btn" disabled={!!busy} onClick={() => action('grade-reset', () => api('/telegram/reset', { method: 'POST' }), 'Reset. The bot is checked every minute again.')}>{busy === 'grade-reset' ? 'Clearing…' : 'Reset the bot connection'}</button>
          </div>
          <div className="sublabel" style={{ marginTop: 14 }}>Who alerts reach</div>
          {!page.gradeBot.team.length
            ? <p className="muted">Nobody has the supervisor or admin role yet. Set it under Users.</p>
            : <table className="tbl"><thead><tr><th>Person</th><th>Role</th><th>Telegram</th></tr></thead>
                <tbody>{page.gradeBot.team.map((p) => <tr key={p.username}><td>{p.name}</td><td>{p.role}</td><td>{p.linked ? 'connected' : <span className="muted">not yet: Menu &rarr; Notifications on their phone</span>}</td></tr>)}</tbody></table>}
        </>}
      </section>

      <section className="card pad">
        <h2>Reports bot</h2>
        <p className="muted">
          The bot the four report PDFs come from: a separate bot from the grade reporting bot above. People can also connect through it
          (Start, or their code from Menu &rarr; Notifications), which is how they connect while there is no grade reporting bot.
        </p>
        {page.reportsBot.set
          ? <p><b>@{page.reportsBot.username}</b> <span className="muted">(token ends in …{page.reportsBot.tokenEnd})</span>.
              Everyone who should get reports must open <a href={'https://t.me/' + page.reportsBot.username} target="_blank" rel="noreferrer">t.me/{page.reportsBot.username}</a> and
              press <b>Start</b> once: a bot cannot write first to someone who has never opened it.</p>
          : <p className="muted">Not set: reports use the grade reporting bot for now. To use a separate bot, create one with <b>@BotFather</b> (/newbot) and paste its token here.</p>}
        <div className="toolbar">
          <input type="password" autoComplete="off" style={{ maxWidth: 420 }} value={botTok} onChange={(e) => setBotTok(e.target.value)}
            placeholder={page.reportsBot.set ? 'paste a new token to change the bot' : 'bot token from @BotFather'} />
          {page.reportsBot.set && <button className="btn" disabled={!!busy} onClick={() => action('bot', () => api('/reports/bot', { method: 'DELETE' }), 'Reports bot removed: reports use the grade reporting bot again.')}>Remove</button>}
        </div>
        {tokenHint(botTok)}
        {pauseRow('reports')}
      </section>
      {page.appBots.map((b) => (
        <section key={b.app} className="card pad">
          <h2>{b.label} bot</h2>
          <p className="muted">
            {b.app === 'marketing'
              ? 'Sends Domestic Marketing\'s order steps, late alerts and the morning work list. People connect from inside Domestic Marketing (their profile, Connect Telegram).'
              : 'Sends Container Tracker\'s tasks, deadline reminders and approval notices. People connect from inside Container Tracker (Profile, Link Telegram).'}
          </p>
          {b.set
            ? <p><b>{b.username ? '@' + b.username : 'Set'}</b> <span className="muted">(token ends in …{b.tokenEnd})</span></p>
            : <p className="muted">Not set up yet: create a bot with <b>@BotFather</b> (/newbot) and paste its token here.</p>}
          <div className="toolbar">
            <input type="password" autoComplete="off" style={{ maxWidth: 420 }} value={appTok[b.app] || ''} onChange={(e) => setAppTok({ ...appTok, [b.app]: e.target.value })}
              placeholder={b.set ? 'paste a new token to change the bot' : 'bot token from @BotFather'} />
            {b.set && <button className="btn" disabled={!!busy} onClick={() => action('app-' + b.app, () => api('/telegram/app-bot/' + b.app, { method: 'DELETE' }), b.label + ' bot removed: its messages stop until a new one is set.')}>Remove</button>}
          </div>
          {tokenHint(appTok[b.app] || '')}
          {pauseRow(b.app)}
        </section>
      ))}

      {(page.storeBots || []).map((b) => (
        <section key={b.id} className="card pad">
          <h2>{STORE_BOT[b.id].title}</h2>
          <p className="muted">{STORE_BOT[b.id].what}</p>
          {b.set
            ? <p><b>{b.username ? '@' + b.username : 'Set'}</b> <span className="muted">(token ends in …{b.tokenEnd})</span></p>
            : <p className="muted">Not set up yet: create a bot with <b>@BotFather</b> (/newbot) and paste its token here.</p>}
          <div className="toolbar">
            <input type="password" autoComplete="off" style={{ maxWidth: 420 }} value={storeTok[b.id] || ''} onChange={(e) => setStoreTok({ ...storeTok, [b.id]: e.target.value })}
              placeholder={b.set ? 'paste a new token to change the bot' : 'bot token from @BotFather'} />
            {b.set && <button className="btn" disabled={!!busy} onClick={() => action('store-' + b.id, () => api('/telegram/store-bot/' + b.id, { method: 'DELETE' }), storeBotRemoved(b.id))}>Remove</button>}
          </div>
          {tokenHint(storeTok[b.id] || '')}
          {pauseRow(b.id)}
        </section>
      ))}

      <section className="card pad">
        <h2>Help chatbot</h2>
        <p className="muted">
          A bot of its own, apart from the ones above. Staff ask it questions in a private chat, or in a group by mentioning it or replying to it, and
          it answers with DeepSeek. It can only <b>read</b>: slab status, production and Q.C. by day, pending Q.C., how to fill each form, and, for admins
          in a private chat, costing. Anyone can also ask it for a report made their way (tables, charts, their own headers, colours, fonts and pictures,
          as a PDF or Excel file): every figure in it is read from the data when the file is made, never typed by the chatbot. For a question no ready
          tool answers, it writes its own read-only query over the tables that person may read; those queries are kept under <b>Recent questions</b> below,
          so how it related the data can be checked. Only people connected to Slabworks get answers; someone not yet connected can send it their code from Menu &rarr;
          Notifications. Each answer costs a little from your DeepSeek balance; the table below shows what each one used.
        </p>
        {page.assistant.botSet
          ? <p><b>@{page.assistant.botUsername}</b> <span className="muted">· share <a href={'https://t.me/' + page.assistant.botUsername} target="_blank" rel="noreferrer">t.me/{page.assistant.botUsername}</a> with staff</span></p>
          : <p className="muted">No bot yet: create one with <b>@BotFather</b> (/newbot) and paste its token below.</p>}
        <label className="check strong"><input type="checkbox" checked={ai.on} onChange={(e) => setAi({ ...ai, on: e.target.checked })} /> Chatbot on</label>
        <div className="two" style={{ marginTop: 8 }}>
          <label className="fld">Chatbot's bot token<input type="password" autoComplete="off" value={ai.botToken} onChange={(e) => setAi({ ...ai, botToken: e.target.value })}
            placeholder={page.assistant.botSet ? '@' + page.assistant.botUsername + ' (leave empty to keep)' : 'bot token from @BotFather'} /></label>
          <label className="fld">DeepSeek API key<input type="password" autoComplete="off" value={ai.apiKey} onChange={(e) => setAi({ ...ai, apiKey: e.target.value })}
            placeholder={page.assistant.keySet ? 'saved, ends in …' + page.assistant.keyEnd + ' (leave empty to keep)' : 'sk-…'} /></label>
          <label className="fld">Model<select className="pick" value={ai.model} onChange={(e) => setAi({ ...ai, model: e.target.value })}>
            {(ai.models.includes(ai.model) ? ai.models : [...ai.models, ai.model]).map((m) => <option key={m} value={m}>{m === 'deepseek-chat' ? 'deepseek-chat (fast, recommended)' : m === 'deepseek-reasoner' ? 'deepseek-reasoner (thinks longer, slower)' : m}</option>)}
          </select></label>
          <label className="fld">Questions per person per hour<input value={String(ai.hourly)} inputMode="numeric" onChange={(e) => setAi({ ...ai, hourly: Number(e.target.value.replace(/\D/g, '')) || 0 })} /></label>
          <label className="fld">Model that reads pictures (optional)<input value={ai.visionModel || ''} autoComplete="off" spellCheck={false} onChange={(e) => setAi({ ...ai, visionModel: e.target.value })}
            placeholder="empty: pictures are not read" /></label>
        </div>
        <p className="muted" style={{ marginTop: 6 }}>
          The chat model reads text only. To have the chatbot understand a screenshot or a photo someone sends, put here the name of a model on the same
          DeepSeek account that accepts pictures: the picture is described by it, and the chatbot answers from the description. Left empty, the chatbot says it
          cannot see pictures and asks for the point in words. If a picture cannot be read, the reason shows under <b>Problem</b> in the questions below.
        </p>
        <div className="toolbar" style={{ marginTop: 10 }}>
          {ai.on && (!page.assistant.botSet || !page.assistant.keySet) && <span className="muted">It starts once both the bot token and the DeepSeek key are saved.</span>}
        </div>
        {pauseRow('chat')}
        <div className="sublabel" style={{ marginTop: 14 }}>Recent questions</div>
        {!page.assistantLog.length ? <p className="muted">None yet.</p> : (
          <table className="tbl"><thead><tr><th>When</th><th>Who</th><th>Question</th><th className="num">Tokens in / out</th><th>Problem</th></tr></thead>
            <tbody>{page.assistantLog.slice(0, 25).map((e, i) => (
              <tr key={i}><td>{fmtAt(e.at)}</td><td>{e.who}<i className="hint"> {e.channel}</i></td>
                <td>{e.q}{e.sql && e.sql.length ? (
                  <details style={{ marginTop: 4 }}><summary className="hint" style={{ cursor: 'pointer' }}>{e.sql.length === 1 ? 'the query it wrote' : 'the ' + e.sql.length + ' queries it wrote'}</summary>
                    {e.sql.map((q, k) => <pre key={k} style={{ whiteSpace: 'pre-wrap', fontSize: 12, margin: '4px 0' }}>{q}</pre>)}</details>
                ) : null}</td>
                <td className="num">{e.tokens ? e.tokens.in.toLocaleString('en-IN') + ' / ' + e.tokens.out.toLocaleString('en-IN') + (e.tokens.cached ? ' (' + e.tokens.cached.toLocaleString('en-IN') + ' cached)' : '') : '—'}</td>
                <td className={e.ok ? 'muted' : ''}>{e.note || ''}</td></tr>
            ))}</tbody></table>
        )}
      </section>

      <section className="card pad">
        <h2>Reports scheduled from the chatbot</h2>
        <p className="muted">
          Custom reports put on a clock by asking the help chatbot in a private chat, for example <i>&ldquo;send this to Ramesh and the supervisors every
          day at 9&rdquo;</i>. Each is made fresh at its time and sent from the reports bot (or the help chatbot's bot, to someone who has not opened
          the reports bot). Other people can ask the chatbot for any report at once, but cannot put one on a clock.
        </p>
        {!page.custom.length ? <p className="muted">None yet.</p> : (
          <table className="tbl"><thead><tr><th>Name</th><th>Report</th><th>To</th><th>When</th><th>Last sent</th><th></th></tr></thead>
            <tbody>{page.custom.map((c) => (
              <tr key={c.id}>
                <td>{c.name}{!c.on && <> <span className="pill warn" style={{ textTransform: 'none' }}>Paused</span></>}</td>
                <td>{c.report} <i className="hint">{c.format === 'excel' ? 'Excel' : 'PDF'}</i></td>
                <td>{c.to.join(', ')}</td>
                <td>{c.when}{c.on && c.next ? <i className="hint"> next {c.next}</i> : null}</td>
                <td className={c.last && !c.last.ok ? '' : 'muted'}>{c.last ? fmtAt(c.last.at) + (c.last.ok ? ' to ' + c.last.reached.join(', ') : ' not sent') + (c.last.note ? ' (' + c.last.note + ')' : '') : 'not yet'}</td>
                <td className="num" style={{ whiteSpace: 'nowrap' }}>
                  <button className="btn sm" disabled={!!busy} onClick={() => customAct(c, 'send')}>{busy === 'custom-send-' + c.id ? 'Sending…' : 'Send now'}</button>{' '}
                  <button className="btn sm" disabled={!!busy} onClick={() => customAct(c, c.on ? 'off' : 'on')}>{c.on ? 'Pause' : 'Resume'}</button>{' '}
                  <button className="btn sm" disabled={!!busy} onClick={() => customAct(c, 'remove')}>Remove</button>
                </td>
              </tr>
            ))}</tbody></table>
        )}
      </section>

      <p className="muted">Only people who have connected Telegram (forms app: <b>Menu &rarr; Notifications &rarr; Connect to Telegram</b>) can receive reports{page.reportsBot.set ? <>, and only after pressing Start on @{page.reportsBot.username}</> : null}. Grades A#, B#, C#, Sample and E are left out of every count.</p>

      {KINDS.map((k) => (
        <section key={k} className="card pad">
          <label className="check strong">
            <input type="checkbox" checked={cfg[k].on} onChange={(e) => setCfg({ ...cfg, [k]: { ...cfg[k], on: e.target.checked } })} />
            <span><b>{TITLE[k]}</b><i className="hint">{when[k]}</i></span>
          </label>
          <p className="muted">{WHAT[k]}</p>
          <div className="sublabel">Send to</div>
          <div className="toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
            {!cfg[k].to.length && <span className="muted">Nobody yet.</span>}
            {cfg[k].to.map((u) => (
              <span key={u} className="pill" style={{ textTransform: 'none', display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 6px 4px 10px', fontSize: 13 }}>
                {nameOf(u)}{!linkedOf(u) && <i className="hint"> (no Telegram)</i>}
                <button className="btn sm" style={{ padding: '0 6px', lineHeight: '18px' }} title={'Remove ' + nameOf(u)} onClick={() => removeFrom(k, u)}>×</button>
              </span>
            ))}
            {adding !== k && <button className="btn sm" onClick={() => { setAdding(k); setFind(''); }}>+ Add person</button>}
          </div>
          {adding === k && (
            <div style={{ marginTop: 8, maxWidth: 420 }}>
              <div className="toolbar" style={{ flexWrap: 'nowrap' }}>
                <input autoFocus style={{ flex: 1, minWidth: 0, width: 'auto' }} value={find} placeholder="Type a name to search…" onChange={(e) => setFind(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setAdding('');
                    if (e.key === 'Enter') { const first = matches(k).find((p) => p.linked); if (first) { addTo(k, first.username); setFind(''); } }
                  }} />
                <button className="btn sm" onClick={() => setAdding('')}>Done</button>
              </div>
              <div className="card" style={{ marginTop: 4, padding: 4, maxHeight: 280, overflowY: 'auto' }}>
                {!matches(k).length && <p className="muted" style={{ margin: 8 }}>{find.trim() ? 'Nobody called "' + find.trim() + '".' : 'Everyone is on this report already.'}</p>}
                {matches(k).map((p) => (
                  <button key={p.username} className="btn" disabled={!p.linked}
                    style={{ display: 'flex', width: '100%', justifyContent: 'space-between', border: 0, background: 'transparent', textAlign: 'left' }}
                    title={p.linked ? 'Add to this report' : 'Has not connected Telegram, so cannot get reports'}
                    onClick={() => { addTo(k, p.username); setFind(''); }}>
                    <span>{p.display} <i className="hint">@{p.username}</i></span>{p.linked ? <b>Add</b> : <i className="hint">no Telegram</i>}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="toolbar" style={{ marginTop: 12 }}>
            {DAY_BASED[k] && <label>{k === 'polishing' ? 'Q.C. day ' : 'Production day '}<input type="date" value={day[k]} max={page.yesterday} onChange={(e) => setDay({ ...day, [k]: e.target.value })} /></label>}
            <button className="btn" disabled={!!busy} onClick={() => preview(k)}>{busy === 'pdf-' + k ? 'Making…' : 'Preview PDF'}</button>
            <button className="btn" disabled={!!busy || !page.botReady || !cfg[k].to.length} onClick={() => sendNow(k)}>{busy === 'send-' + k ? 'Sending…' : 'Send now'}</button>
          </div>
          {!page.botReady
            ? <p className="muted">Send now needs a bot to send from: add the reports bot at the top of this page.</p>
            : !cfg[k].to.length
              ? <p className="muted">Add at least one person to send it to (only people who have connected Telegram can be added).</p>
              : null}
        </section>
      ))}

      <section className="card pad">
        <h2>People connected to Telegram</h2>
        <p className="muted">Everyone connected in any app. <b>Disconnect</b> stops all Telegram messages to them in the apps listed, until they connect again themselves.</p>
        {!page.connected.length ? <p className="muted">Nobody is connected yet.</p> : (
          <table className="tbl"><thead><tr><th>Person</th><th>Connected in</th><th></th></tr></thead>
            <tbody>{page.connected.map((p) => (
              <tr key={p.id}><td>{p.name} <i className="hint">@{p.username}</i></td><td>{p.apps.join(', ')}</td>
                <td className="num"><button className="btn sm" disabled={!!busy} onClick={() => disconnect(p)}>{busy === 'dc-' + p.id ? 'Disconnecting…' : 'Disconnect'}</button></td></tr>
            ))}</tbody></table>
        )}
      </section>

      <section className="card pad">
        <h2>Production days and their Q.C.</h2>
        <p className="muted">The production report for a day goes out once its Q.C. reaches {Math.round(page.threshold * 100)}%.</p>
        <table className="tbl"><thead><tr><th>Production day</th><th className="num">Slabs</th><th className="num">Q.C. done</th><th>Production report</th></tr></thead>
          <tbody>{page.productionDays.map((d) => (
            <tr key={d.day}><td>{fmtDay(d.day)}</td><td className="num">{d.total}</td>
              <td className="num">{d.done} ({d.total ? Math.round(d.done / d.total * 100) : 0}%)</td>
              <td>{d.sent ? 'Sent ' + fmtAt(d.sent) : <span className="muted">not yet</span>}</td></tr>
          ))}</tbody></table>
      </section>

      <section className="card pad">
        <h2>Recently sent</h2>
        {!page.log.length ? <p className="muted">Nothing yet.</p> : (
          <table className="tbl"><thead><tr><th>When</th><th>Report</th><th>For</th><th>To</th><th>Problems</th></tr></thead>
            <tbody>{page.log.map((e, i) => (
              <tr key={i}><td>{fmtAt(e.at)}{e.by ? <i className="hint"> by {e.by}</i> : ''}</td><td>{TITLE[e.kind]}</td>
                <td>{e.kind === 'pending' ? '—' : fmtDay(e.day)}</td><td>{e.to.join(', ') || '—'}</td>
                <td className={e.ok ? 'muted' : ''}>{e.note || (e.ok ? '' : 'Not sent')}</td></tr>
            ))}</tbody></table>
        )}
      </section>
    </>
  );
}
