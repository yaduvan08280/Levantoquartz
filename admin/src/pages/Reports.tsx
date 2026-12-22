import { useEffect, useState } from 'react';
import { api, getToken } from '../api';

type Kind = 'polishing' | 'production' | 'pending' | 'costing';
type Cfg = Record<Kind, { on: boolean; to: string[]; wa: string[] }>;
interface LogEntry { at: string; kind: Kind; day: string; to: string[]; ok: boolean; note: string; by?: string }
interface Wa { phoneId: string; tokenSet: boolean; tokenEnd: string; lang: string; tplReport: string; tplAlert: string; tplHandled: string; alertTo: string[];
  verifyToken: string; secretSet: boolean; webhookUrl: string }
interface Ai { on: boolean; keySet: boolean; keyEnd: string; model: string; effort: string; telegram: boolean; whatsapp: boolean; hourly: number; models: string[]; efforts: string[] }
interface AiLog { at: string; who: string; channel: string; q: string; ok: boolean; note?: string; tokens?: { in: number; out: number; cached: number } }
interface Person { username: string; display: string; linked: boolean; whatsapp: string }
interface Page {
  config: Cfg; botReady: boolean; sendAt: { h: number; m: number }; threshold: number; yesterday: string;
  whatsapp: Wa; assistant: Ai; assistantLog: AiLog[]; people: Person[]; log: LogEntry[];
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
const showNum = (d: string) => d ? '+' + d : '';

export function Reports() {
  const [page, setPage] = useState<Page | null>(null);
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [wa, setWa] = useState<Wa & { token: string; appSecret: string } | null>(null);
  const [ai, setAi] = useState<Ai & { apiKey: string } | null>(null);
  const [nums, setNums] = useState<Record<string, string>>({});
  const [tester, setTester] = useState('');
  const [day, setDay] = useState<Record<Kind, string>>({ polishing: '', production: '', pending: '', costing: '' });
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const take = (p: Page, keepEdits = false) => {
    setPage(p);
    if (keepEdits) return;
    setCfg(p.config);
    setWa({ ...p.whatsapp, token: '', appSecret: '' });
    setAi({ ...p.assistant, apiKey: '' });
    setNums(Object.fromEntries(p.people.map((x) => [x.username, showNum(x.whatsapp)])));
    setDay((d) => Object.fromEntries(KINDS.map((k) => [k, d[k] || p.yesterday])) as Record<Kind, string>);
  };
  useEffect(() => { api('/reports').then((p) => take(p)).catch((e) => setMsg({ kind: 'err', text: e.message })); }, []);

  if (!page || !cfg || !wa || !ai) return <>{msg ? <div className={'alert ' + msg.kind}>{msg.text}</div> : <p className="muted">Loading…</p>}</>;

  const dirty = JSON.stringify(cfg) !== JSON.stringify(page.config);
  const aiDirty = !!ai.apiKey || JSON.stringify({ ...ai, apiKey: '' }) !== JSON.stringify({ ...page.assistant, apiKey: '' });
  const waDirty = !!wa.token || !!wa.appSecret || JSON.stringify({ ...wa, token: '', appSecret: '' }) !== JSON.stringify({ ...page.whatsapp, token: '', appSecret: '' }) ||
    page.people.some((p) => (nums[p.username] || '') !== showNum(p.whatsapp));
  const waReady = !!(page.whatsapp.phoneId && page.whatsapp.tokenSet);
  const time = String(page.sendAt.h).padStart(2, '0') + ':' + String(page.sendAt.m).padStart(2, '0');
  const when: Record<Kind, string> = {
    polishing: 'Every morning at ' + time + ', for yesterday (both shifts).',
    production: 'Once per production day, as soon as ' + Math.round(page.threshold * 100) + '% of its slabs have Q.C. (checked every 10 minutes).',
    pending: 'Every morning at ' + time + '.',
    costing: 'Every morning at ' + time + ', for yesterday\'s production.'
  };
  const hasNum = (u: string) => !!page.people.find((p) => p.username === u)?.whatsapp;

  const toggle = (k: Kind, ch: 'to' | 'wa', u: string) => {
    const list = cfg[k][ch];
    setCfg({ ...cfg, [k]: { ...cfg[k], [ch]: list.includes(u) ? list.filter((x) => x !== u) : [...list, u] } });
  };
  const save = async () => {
    setBusy('save'); setMsg(null);
    try { take(await api('/reports', { method: 'PUT', json: { config: cfg } })); setMsg({ kind: 'ok', text: 'Saved.' }); }
    catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const saveWa = async () => {
    setBusy('wa'); setMsg(null);
    try {
      const p = await api('/whatsapp', { method: 'PUT', json: { settings: wa, numbers: nums } });
      const keepCfg = cfg;
      take(p); if (dirty) setCfg(keepCfg);
      setMsg({ kind: 'ok', text: 'WhatsApp settings saved.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const saveAi = async () => {
    setBusy('ai'); setMsg(null);
    try {
      const p = await api('/assistant', { method: 'PUT', json: { settings: ai } });
      const keep = { cfg, wa, nums };
      take(p);
      if (dirty) setCfg(keep.cfg);
      if (waDirty) { setWa(keep.wa); setNums(keep.nums); }
      setMsg({ kind: 'ok', text: 'Assistant settings saved.' });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const testWa = async () => {
    setBusy('watest'); setMsg(null);
    try { await api('/whatsapp/test', { method: 'POST', json: { username: tester } }); setMsg({ kind: 'ok', text: 'Test sent. A "Hello World" message from your WhatsApp number should arrive in a few seconds.' }); }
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
  const sendNow = async (k: Kind) => {
    setBusy('send-' + k); setMsg(null);
    try {
      const r = await api('/reports/send', { method: 'POST', json: { kind: k, day: day[k] } });
      take(r.page, true);
      setMsg({ kind: 'ok', text: TITLE[k] + ' sent to ' + r.sent.to.join(', ') + '.' + (r.sent.note ? ' Not to: ' + r.sent.note + '.' : '') });
    } catch (e: any) { setMsg({ kind: 'err', text: e.message }); } finally { setBusy(''); }
  };
  const field = (label: string, key: keyof Wa | 'token', props: Record<string, any> = {}) => (
    <label className="fld">{label}<input value={String((wa as any)[key] ?? '')} onChange={(e) => setWa({ ...wa, [key]: e.target.value })} {...props} /></label>
  );

  return (
    <>
      <header className="head"><div><h1>Reports &amp; alerts</h1><p className="muted">Reports the server sends by itself, as PDFs, on Telegram or WhatsApp; and grade alerts on WhatsApp.</p></div></header>
      {msg && <div className={'alert ' + msg.kind}>{msg.text}</div>}
      {!page.botReady && !waReady && <div className="alert err">Neither Telegram nor WhatsApp is set up, so nothing can be sent yet. Telegram: in the forms app, <b>Menu &rarr; Notifications</b>. WhatsApp: the section below.</div>}

      <section className="card pad">
        <h2>WhatsApp</h2>
        <p className="muted">
          From your WhatsApp Business number, through Meta's WhatsApp Cloud API. The <b>Phone number ID</b> is in WhatsApp Manager &rarr; Phone numbers;
          the <b>access token</b> is a System User's permanent token. Messages use the three approved templates named below (category Utility).
          Each message costs a little from the WhatsApp balance.
        </p>
        <div className="two">
          {field('Phone number ID', 'phoneId', { placeholder: 'e.g. 1375281848995721', inputMode: 'numeric' })}
          {field('Access token', 'token', { type: 'password', autoComplete: 'off', placeholder: page.whatsapp.tokenSet ? 'saved, ends in …' + page.whatsapp.tokenEnd + ' (leave empty to keep)' : 'paste the permanent token' })}
          {field('Report template', 'tplReport')}
          {field('Grade alert template', 'tplAlert')}
          {field('"Reported" template', 'tplHandled')}
          {field('Template language code', 'lang', { placeholder: 'en' })}
        </div>

        <div className="sublabel" style={{ marginTop: 14 }}>Incoming messages (for the assistant)</div>
        <p className="muted">In the Meta app: <b>WhatsApp &rarr; Configuration &rarr; Webhook</b>, enter this callback URL and verify token, then subscribe to <b>messages</b>.
          The <b>App secret</b> is under App settings &rarr; Basic; without it, incoming messages are refused.</p>
        <div className="two">
          <label className="fld">Callback URL<input readOnly value={page.whatsapp.webhookUrl} onFocus={(e) => e.target.select()} /></label>
          <label className="fld">Verify token<input readOnly value={page.whatsapp.verifyToken || 'appears after the first save'} onFocus={(e) => e.target.select()} /></label>
          {field('App secret', 'appSecret' as any, { type: 'password', autoComplete: 'off', placeholder: page.whatsapp.secretSet ? 'saved (leave empty to keep)' : 'paste the app secret' })}
        </div>

        <div className="sublabel" style={{ marginTop: 14 }}>WhatsApp numbers</div>
        <p className="muted">With the country code; a 10-digit Indian mobile number is read as +91. Only send to people who have agreed to get these messages.</p>
        <table className="tbl"><thead><tr><th>Person</th><th>Telegram</th><th>WhatsApp number</th><th>Grade alerts on WhatsApp</th></tr></thead>
          <tbody>{page.people.map((p) => (
            <tr key={p.username}><td>{p.display}<i className="hint"> {p.username}</i></td>
              <td className="muted">{p.linked ? 'connected' : '—'}</td>
              <td><input value={nums[p.username] || ''} placeholder="+91 98765 43210" onChange={(e) => setNums({ ...nums, [p.username]: e.target.value })} /></td>
              <td><label className="check"><input type="checkbox" checked={wa.alertTo.includes(p.username)}
                onChange={() => setWa({ ...wa, alertTo: wa.alertTo.includes(p.username) ? wa.alertTo.filter((x) => x !== p.username) : [...wa.alertTo, p.username] })} /> B / C alerts</label></td></tr>
          ))}</tbody></table>
        <div className="toolbar" style={{ marginTop: 12 }}>
          <button className="btn primary" disabled={!waDirty || !!busy} onClick={saveWa}>{busy === 'wa' ? 'Saving…' : waDirty ? 'Save WhatsApp settings' : 'Saved'}</button>
          <select className="pick" value={tester} onChange={(e) => setTester(e.target.value)}>
            <option value="">Send a test to…</option>
            {page.people.filter((p) => p.whatsapp).map((p) => <option key={p.username} value={p.username}>{p.display}</option>)}
          </select>
          <button className="btn" disabled={!tester || !waReady || waDirty || !!busy} onClick={testWa}>{busy === 'watest' ? 'Sending…' : 'Send test'}</button>
        </div>
      </section>

      <section className="card pad">
        <h2>Assistant</h2>
        <p className="muted">
          Answers staff questions on Telegram (private chat, or in a group when the bot is mentioned or replied to) and on WhatsApp (one-to-one),
          using Claude. It can only <b>read</b>: slab status, production and Q.C. by day, pending Q.C., how to fill each form, and, for admins in a
          private chat, costing. Only people known to Slabworks get answers: connected on Telegram, or with their WhatsApp number saved above.
          Each answer costs a little from your Anthropic account; the table below shows what each one used.
        </p>
        <label className="check strong"><input type="checkbox" checked={ai.on} onChange={(e) => setAi({ ...ai, on: e.target.checked })} /> Assistant on</label>
        <div className="two" style={{ marginTop: 8 }}>
          <label className="fld">Anthropic API key<input type="password" autoComplete="off" value={ai.apiKey} onChange={(e) => setAi({ ...ai, apiKey: e.target.value })}
            placeholder={page.assistant.keySet ? 'saved, ends in …' + page.assistant.keyEnd + ' (leave empty to keep)' : 'sk-ant-…'} /></label>
          <label className="fld">Model<select className="pick" value={ai.model} onChange={(e) => setAi({ ...ai, model: e.target.value })}>
            {ai.models.map((m) => <option key={m} value={m}>{m === 'claude-opus-5-6' ? 'Claude Opus 5.6 (most capable)' : m === 'claude-sonnet-5-6' ? 'Claude Sonnet 5.6 (about half the cost)' : 'Claude Haiku 5.5 (cheapest, simplest)'}</option>)}
          </select></label>
          <label className="fld">Effort<select className="pick" value={ai.effort} onChange={(e) => setAi({ ...ai, effort: e.target.value })}>
            {ai.efforts.map((x) => <option key={x} value={x}>{x === 'low' ? 'Low (fastest, cheapest)' : x === 'medium' ? 'Medium' : 'High (most careful)'}</option>)}
          </select></label>
          <label className="fld">Questions per person per hour<input value={String(ai.hourly)} inputMode="numeric" onChange={(e) => setAi({ ...ai, hourly: Number(e.target.value.replace(/\D/g, '')) || 0 })} /></label>
        </div>
        <div className="toolbar" style={{ marginTop: 10 }}>
          <label className="check"><input type="checkbox" checked={ai.telegram} onChange={(e) => setAi({ ...ai, telegram: e.target.checked })} /> Answer on Telegram</label>
          <label className="check"><input type="checkbox" checked={ai.whatsapp} onChange={(e) => setAi({ ...ai, whatsapp: e.target.checked })} /> Answer on WhatsApp</label>
          <button className="btn primary" disabled={!aiDirty || !!busy} onClick={saveAi}>{busy === 'ai' ? 'Saving…' : aiDirty ? 'Save assistant settings' : 'Saved'}</button>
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

      <p className="muted">Telegram: only people who have connected it (forms app: <b>Menu &rarr; Notifications &rarr; Connect to Telegram</b>). WhatsApp: only people with a number saved above. Grades A#, B#, C#, Sample and E are left out of every count.</p>

      {KINDS.map((k) => (
        <section key={k} className="card pad">
          <label className="check strong">
            <input type="checkbox" checked={cfg[k].on} onChange={(e) => setCfg({ ...cfg, [k]: { ...cfg[k], on: e.target.checked } })} />
            <span><b>{TITLE[k]}</b><i className="hint">{when[k]}</i></span>
          </label>
          <p className="muted">{WHAT[k]}</p>
          <table className="tbl"><thead><tr><th>Send to</th><th>Telegram</th><th>WhatsApp</th></tr></thead>
            <tbody>{page.people.map((p) => (
              <tr key={p.username}><td>{p.display}</td>
                <td><input type="checkbox" checked={cfg[k].to.includes(p.username)} disabled={!p.linked && !cfg[k].to.includes(p.username)}
                  title={p.linked ? '' : 'Has not connected Telegram'} onChange={() => toggle(k, 'to', p.username)} /></td>
                <td><input type="checkbox" checked={cfg[k].wa.includes(p.username)} disabled={!hasNum(p.username) && !cfg[k].wa.includes(p.username)}
                  title={hasNum(p.username) ? '' : 'No WhatsApp number saved'} onChange={() => toggle(k, 'wa', p.username)} /></td></tr>
            ))}</tbody></table>
          <div className="toolbar" style={{ marginTop: 12 }}>
            {DAY_BASED[k] && <label>{k === 'polishing' ? 'Q.C. day ' : 'Production day '}<input type="date" value={day[k]} max={page.yesterday} onChange={(e) => setDay({ ...day, [k]: e.target.value })} /></label>}
            <button className="btn" disabled={!!busy} onClick={() => preview(k)}>{busy === 'pdf-' + k ? 'Making…' : 'Preview PDF'}</button>
            <button className="btn" disabled={!!busy || (!page.config[k].to.length && !page.config[k].wa.length)} onClick={() => sendNow(k)}
              title={!page.config[k].to.length && !page.config[k].wa.length ? 'Choose people and save first' : ''}>{busy === 'send-' + k ? 'Sending…' : 'Send now'}</button>
          </div>
        </section>
      ))}

      <div className="toolbar"><button className="btn primary" disabled={!dirty || !!busy} onClick={save}>{busy === 'save' ? 'Saving…' : dirty ? 'Save report settings' : 'Saved'}</button></div>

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
