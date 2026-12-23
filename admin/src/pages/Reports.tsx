import { useEffect, useState } from 'react';
import { api, getToken } from '../api';

type Kind = 'polishing' | 'production' | 'pending' | 'costing';
type Cfg = Record<Kind, { on: boolean; to: string[] }>;
interface LogEntry { at: string; kind: Kind; day: string; to: string[]; ok: boolean; note: string; by?: string }
interface Ai { on: boolean; keySet: boolean; keyEnd: string; model: string; baseUrl: string; hourly: number; botSet: boolean; botUsername: string; models: string[] }
interface AiLog { at: string; who: string; channel: string; q: string; ok: boolean; note?: string; tokens?: { in: number; out: number; cached: number } }
interface Page {
  config: Cfg; botReady: boolean; sendAt: { h: number; m: number }; threshold: number; yesterday: string;
  reportsBot: { set: boolean; username: string; tokenEnd: string }; gradeBotReady: boolean;
  appBots: { app: 'marketing' | 'tracker'; label: string; set: boolean; username: string; tokenEnd: string }[];
  gradeBot: { set: boolean; username: string; tokenEnd: string; polling: boolean; scanning: boolean; grades: string;
    team: { username: string; name: string; role: string; linked: boolean }[] };
  assistant: Ai; assistantLog: AiLog[];
  people: { username: string; display: string; linked: boolean }[];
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
  const take = (p: Page) => {
    setPage(p); setCfg(p.config); setAi({ ...p.assistant, apiKey: '', botToken: '' });
    setDay((d) => Object.fromEntries(KINDS.map((k) => [k, d[k] || p.yesterday])) as Record<Kind, string>);
  };
  useEffect(() => { api('/reports').then(take).catch((e) => setMsg({ kind: 'err', text: e.message })); }, []);

  if (!page || !cfg || !ai) return <>{msg ? <div className={'alert ' + msg.kind}>{msg.text}</div> : <p className="muted">Loading…</p>}</>;

  const dirty = JSON.stringify(cfg) !== JSON.stringify(page.config);
  const time = String(page.sendAt.h).padStart(2, '0') + ':' + String(page.sendAt.m).padStart(2, '0');
  const when: Record<Kind, string> = {
    polishing: 'Every morning at ' + time + ', for yesterday (both shifts).',
    production: 'Once per production day, as soon as ' + Math.round(page.threshold * 100) + '% of its slabs have Q.C. (checked every 10 minutes).',
    pending: 'Every morning at ' + time + '.',
    costing: 'Every morning at ' + time + ', for yesterday\'s production.'
  };

  const toggle = (k: Kind, u: string) => setCfg({ ...cfg, [k]: { ...cfg[k], to: cfg[k].to.includes(u) ? cfg[k].to.filter((x) => x !== u) : [...cfg[k].to, u] } });
  const save = async () => {
    setBusy('save'); setMsg(null);
    try { take(await api('/reports', { method: 'PUT', json: { config: cfg } })); setMsg({ kind: 'ok', text: 'Saved.' }); }
    catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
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
  const aiDirty = !!ai.apiKey || !!ai.botToken || JSON.stringify({ ...ai, apiKey: '', botToken: '' }) !== JSON.stringify({ ...page.assistant, apiKey: '', botToken: '' });
  const saveAi = async () => {
    setBusy('ai'); setMsg(null);
    try {
      const keep = cfg;
      take(await api('/assistant', { method: 'PUT', json: { settings: ai } }));
      setCfg(keep);                // keep any unsaved ticks
      setMsg({ kind: 'ok', text: 'Help chatbot settings saved.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const saveBot = async (remove: boolean) => {
    setBusy('bot'); setMsg(null);
    try {
      const keep = cfg;
      take(await api('/reports/bot', remove ? { method: 'DELETE' } : { method: 'PUT', json: { token: botTok } }));
      setCfg(keep); setBotTok('');
      setMsg({ kind: 'ok', text: remove ? 'Reports bot removed: reports use the grade reporting bot again.' : 'Reports bot saved.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  /* The grade reporting bot: token, alert checking, reset. */
  const gradeCall = async (what: 'token' | 'alerts' | 'reset') => {
    setBusy('grade-' + what); setMsg(null);
    try {
      const keep = cfg;
      const r = what === 'token' ? await api('/telegram/grade-bot', { method: 'PUT', json: { token: gradeTok } })
        : await api('/telegram/' + (what === 'alerts' ? 'alert-checking' : 'reset'), { method: 'POST' });
      take(r); setCfg(keep);
      if (what === 'token') setGradeTok('');
      setMsg({ kind: 'ok', text: what === 'token' ? 'Grade reporting bot saved: @' + r.gradeBot.username + '.'
        : what === 'alerts' ? 'Q.C. Final is being watched now.' : 'Reset. The bot is checked every minute again.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  /* Send now goes to the people ticked on screen: unsaved ticks are saved first. */
  const saveAppBot = async (app: string, label: string, remove: boolean) => {
    setBusy('app-' + app); setMsg(null);
    try {
      const keep = cfg;
      const r = await api('/telegram/app-bot/' + app, remove ? { method: 'DELETE' } : { method: 'PUT', json: { token: appTok[app] || '' } });
      take(r); setCfg(keep); setAppTok({ ...appTok, [app]: '' });
      const b = (r.appBots || []).find((x: any) => x.app === app);
      setMsg({ kind: 'ok', text: remove ? label + ' bot removed: its messages stop until a new one is set.' : label + ' bot saved: @' + (b ? b.username : '') + '.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const sendNow = async (k: Kind) => {
    setBusy('send-' + k); setMsg(null);
    try {
      if (dirty) take(await api('/reports', { method: 'PUT', json: { config: cfg } }));
      const r = await api('/reports/send', { method: 'POST', json: { kind: k, day: day[k] } });
      take(r.page);
      setMsg({ kind: 'ok', text: TITLE[k] + ' sent to ' + r.sent.to.join(', ') + '.' + (r.sent.note ? ' Not to: ' + r.sent.note + '.' : '') });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };

  return (
    <>
      <header className="head"><div><h1>Telegram</h1><p className="muted">Every app's Telegram bot, set here only. Each needs a bot of its own.</p></div></header>
      {msg && <div className={'alert ' + msg.kind}>{msg.text}</div>}
      {!page.botReady && <div className="alert err">No Telegram bot is set up, so nothing can be sent. Add the reports bot below.</div>}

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
          <button className="btn primary" disabled={!gradeTok.trim() || !!busy} onClick={() => gradeCall('token')}>{busy === 'grade-token' ? 'Checking…' : 'Save bot'}</button>
        </div>
        {page.gradeBot.set && <>
          <div className="sublabel" style={{ marginTop: 14 }}>Alert checking</div>
          {page.gradeBot.scanning
            ? <p>Q.C. Final is being watched: checked every five minutes, so a {page.gradeBot.grades || 'B or C'} reaches Telegram within five minutes of Q.C. saving it.</p>
            : <div className="toolbar"><span><b>Nothing is watching Q.C. Final</b>, so no alert will be raised.</span>
                <button className="btn primary" disabled={!!busy} onClick={() => gradeCall('alerts')}>{busy === 'grade-alerts' ? 'Setting up…' : 'Turn on alert checking'}</button></div>}
          <div className="sublabel" style={{ marginTop: 14 }}>If the bot goes quiet or repeats itself</div>
          <div className="toolbar">
            <span className="muted">Throws away anything Telegram is still holding and makes sure the bot is checked every minute.{page.gradeBot.polling ? '' : ' (It is not being checked right now.)'}</span>
            <button className="btn" disabled={!!busy} onClick={() => gradeCall('reset')}>{busy === 'grade-reset' ? 'Clearing…' : 'Reset the bot connection'}</button>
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
          <button className="btn primary" disabled={!botTok.trim() || !!busy} onClick={() => saveBot(false)}>{busy === 'bot' ? 'Checking…' : 'Save bot'}</button>
          {page.reportsBot.set && <button className="btn" disabled={!!busy} onClick={() => saveBot(true)}>Remove</button>}
        </div>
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
            <button className="btn primary" disabled={!(appTok[b.app] || '').trim() || !!busy} onClick={() => saveAppBot(b.app, b.label, false)}>{busy === 'app-' + b.app ? 'Checking…' : 'Save bot'}</button>
            {b.set && <button className="btn" disabled={!!busy} onClick={() => saveAppBot(b.app, b.label, true)}>Remove</button>}
          </div>
        </section>
      ))}

      <section className="card pad">
        <h2>Help chatbot</h2>
        <p className="muted">
          A third bot of its own, apart from the two above. Staff ask it questions in a private chat, or in a group by mentioning it or replying to it, and
          it answers with DeepSeek. It can only <b>read</b>: slab status, production and Q.C. by day, pending Q.C., how to fill each form, and, for admins
          in a private chat, costing. Only people connected to Slabworks get answers; someone not yet connected can send it their code from Menu &rarr;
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
        </div>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <button className="btn primary" disabled={!aiDirty || !!busy} onClick={saveAi}>{busy === 'ai' ? 'Saving…' : aiDirty ? 'Save chatbot settings' : 'Saved'}</button>
          {ai.on && (!page.assistant.botSet || !page.assistant.keySet) && <span className="muted">It starts once both the bot token and the DeepSeek key are saved.</span>}
        </div>
        <div className="sublabel" style={{ marginTop: 14 }}>Recent questions</div>
        {!page.assistantLog.length ? <p className="muted">None yet.</p> : (
          <table className="tbl"><thead><tr><th>When</th><th>Who</th><th>Question</th><th className="num">Tokens in / out</th><th>Problem</th></tr></thead>
            <tbody>{page.assistantLog.slice(0, 25).map((e, i) => (
              <tr key={i}><td>{fmtAt(e.at)}</td><td>{e.who}<i className="hint"> {e.channel}</i></td><td>{e.q}</td>
                <td className="num">{e.tokens ? e.tokens.in.toLocaleString('en-IN') + ' / ' + e.tokens.out.toLocaleString('en-IN') + (e.tokens.cached ? ' (' + e.tokens.cached.toLocaleString('en-IN') + ' cached)' : '') : '—'}</td>
                <td className={e.ok ? 'muted' : ''}>{e.note || ''}</td></tr>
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
          <div className="grid">
            {page.people.map((p) => (
              <label key={p.username} className="check" title={p.linked ? '' : 'Has not connected Telegram'}>
                <input type="checkbox" checked={cfg[k].to.includes(p.username)} disabled={!p.linked && !cfg[k].to.includes(p.username)} onChange={() => toggle(k, p.username)} />
                {p.display}{!p.linked && <i className="hint"> (no Telegram)</i>}
              </label>
            ))}
          </div>
          <div className="toolbar" style={{ marginTop: 12 }}>
            {DAY_BASED[k] && <label>{k === 'polishing' ? 'Q.C. day ' : 'Production day '}<input type="date" value={day[k]} max={page.yesterday} onChange={(e) => setDay({ ...day, [k]: e.target.value })} /></label>}
            <button className="btn" disabled={!!busy} onClick={() => preview(k)}>{busy === 'pdf-' + k ? 'Making…' : 'Preview PDF'}</button>
            <button className="btn" disabled={!!busy || !page.botReady || !cfg[k].to.length} onClick={() => sendNow(k)}>
              {busy === 'send-' + k ? 'Sending…' : cfg[k].to.length && JSON.stringify(cfg[k]) !== JSON.stringify(page.config[k]) ? 'Save and send now' : 'Send now'}</button>
          </div>
          {!page.botReady
            ? <p className="muted">Send now needs a bot to send from: add the reports bot at the top of this page.</p>
            : !cfg[k].to.length
              ? <p className="muted">Tick at least one person to send it to (only people who have connected Telegram can be ticked).</p>
              : JSON.stringify(cfg[k]) !== JSON.stringify(page.config[k])
                ? <p className="muted">Changes to this report are not saved yet: use <b>Save changes</b> at the bottom, or <b>Save and send now</b>.</p>
                : null}
        </section>
      ))}

      {/* Pinned to the bottom of the window while there is something to save, so it cannot be missed. */}
      <div className="toolbar" style={dirty ? { position: 'sticky', bottom: 0, zIndex: 5, padding: '12px 0', background: 'linear-gradient(transparent, var(--bg, #f4f1e8) 30%)' } : undefined}>
        <button className="btn primary" disabled={!dirty || !!busy} onClick={save}>{busy === 'save' ? 'Saving…' : dirty ? 'Save changes' : 'Saved'}</button>
        {dirty && <span className="muted">You have unsaved changes to the reports.</span>}
      </div>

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
