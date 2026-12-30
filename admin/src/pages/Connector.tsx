import { useEffect, useState } from 'react';
import { api } from '../api';

interface Session { id: string; username: string; client: string; connected: string; lastUsed: string | null; calls: number; live: boolean; ended: string | null; endedBy: string | null }
interface Batch { id: string; at: string; actor: string; workbook: string; sheet: string; cells: number; note: string; undoOf: string | null; undone: string | null; undoneBy: string | null }
interface State {
  on: boolean; url: string; secure: boolean; sessions: Session[]; changes: Batch[];
  limits: { cells: number; proposalMinutes: number; readsPerMinute: number; writesPerMinute: number };
}

const fmt = (iso: string | null) => (iso && iso !== 'expired'
  ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export function Connector() {
  const [st, setSt] = useState<State | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    try { setSt(await api('/connector')); } catch (e: any) { setMsg({ kind: 'err', text: e.message }); }
  };
  useEffect(() => { void load(); }, []);

  const act = async (key: string, work: () => Promise<unknown>, done: string) => {
    setBusy(key); setMsg(null);
    try { await work(); setMsg({ kind: 'ok', text: done }); await load(); }
    catch (e: any) { setMsg({ kind: 'err', text: e.message }); }
    finally { setBusy(''); }
  };
  const flip = (on: boolean) => {
    if (!on && !confirm('Switch the Claude connector off?\n\nNothing can be read or changed through it while it is off. Connections stay listed and work again when it is switched back on; use "Disconnect all" to end them for good.')) return;
    void act('switch', () => api('/connector', { method: 'POST', json: { on } }), on ? 'The connector is on.' : 'The connector is off. Nothing can be read or changed through it.');
  };
  const copy = async () => {
    if (!st) return;
    try { await navigator.clipboard.writeText(st.url); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* select and copy by hand */ }
  };

  if (!st) return <>{msg && <div className="alert err">{msg.text}</div>}<div className="muted">Loading…</div></>;
  const live = st.sessions.filter((s) => s.live);
  const past = st.sessions.filter((s) => !s.live);

  return (
    <>
      <header className="head">
        <div><h1>Claude connector</h1><p className="muted">Lets you ask Claude to read the data workbooks and to correct cells in them, with a before-and-after you approve first.</p></div>
        <button className="btn" onClick={() => void load()} disabled={!!busy}>Refresh</button>
      </header>
      {msg && <div className={'alert ' + msg.kind}>{msg.text}</div>}

      <section className="card pad">
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div>
            <b>{st.on ? 'The connector is on' : 'The connector is off'}</b>{' '}
            <span className={'pill' + (st.on ? '' : ' warn')} style={{ textTransform: 'none' }}>{st.on ? live.length + (live.length === 1 ? ' connection' : ' connections') : 'nothing can connect'}</span>
            <div className="hint" style={{ marginTop: 4 }}>
              {st.on ? 'Only you, signed in on this app\'s own page, can connect Claude. Switch it off whenever it is not needed.'
                : 'While it is off, nothing can be read or changed through it, not even by a connection made earlier.'}
            </div>
          </div>
          {st.on
            ? <button className="btn bad ghost" disabled={!!busy} onClick={() => flip(false)}>{busy === 'switch' ? 'Working…' : 'Switch off'}</button>
            : <button className="btn primary" disabled={!!busy} onClick={() => flip(true)}>{busy === 'switch' ? 'Working…' : 'Switch on'}</button>}
        </div>
      </section>

      <section className="card pad">
        <div className="sublabel" style={{ marginTop: 0 }}>Address to give Claude</div>
        <div className="codecell" style={{ marginTop: 8 }}>
          <code style={{ fontSize: 15, userSelect: 'all' }}>{st.url}</code>
          <button className="btn sm" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy'}</button>
        </div>
        {!st.secure && <div className="alert warn" style={{ marginTop: 10 }}>This copy of the app is not on a secure (https) address. Claude can only connect to the live site.</div>}
        <ol className="muted" style={{ margin: '12px 0 0', paddingLeft: 20, lineHeight: 1.7 }}>
          <li>Switch the connector on, above.</li>
          <li>In Claude, open <b>Customize</b>, then <b>Connectors</b>, choose <b>Add</b>, then <b>Add custom connector</b>.</li>
          <li>Paste the address, continue, and choose <b>Add</b>, then <b>Connect</b>.</li>
          <li>Claude opens this app's sign-in page. Sign in there with your own username and password. Never type a password into a chat.</li>
        </ol>
        <div className="hint" style={{ marginTop: 10 }}>
          Limits: at most {st.limits.cells} cells in one change; a proposed change waits {st.limits.proposalMinutes} minutes for your go-ahead; existing rows only, no deleting; headings, calculated columns, logs, accounts, passwords and settings cannot be changed.
        </div>
      </section>

      <section className="card">
        <div className="pad" style={{ paddingBottom: 10 }}>
          <div className="toolbar" style={{ justifyContent: 'space-between' }}>
            <div><b>Connections</b><div className="hint">Each time Claude is connected and you sign in, a line appears here. Disconnecting one ends it at once; Claude then has to be connected again.</div></div>
            <button className="btn bad ghost" disabled={!!busy || !live.length}
              onClick={() => { if (confirm('End every connection?\n\nClaude will have to be connected again, with a new sign-in.')) void act('all', () => api('/connector/disconnect', { method: 'POST', json: { all: true } }), 'Every connection was ended.'); }}>
              {busy === 'all' ? 'Working…' : 'Disconnect all'}</button>
          </div>
        </div>
        <table className="tbl">
          <thead><tr><th>Who</th><th>App</th><th style={{ width: 130 }}>Connected</th><th style={{ width: 130 }}>Last used</th><th className="num" style={{ width: 70 }}>Calls</th><th style={{ width: 120 }}></th></tr></thead>
          <tbody>
            {live.map((s) => (
              <tr key={s.id}>
                <td><b>{s.username}</b></td><td>{s.client}</td><td className="num">{fmt(s.connected)}</td><td className="num">{fmt(s.lastUsed) || 'not yet'}</td><td className="num">{s.calls}</td>
                <td><button className="btn sm" disabled={!!busy} onClick={() => void act(s.id, () => api('/connector/disconnect', { method: 'POST', json: { id: s.id } }), 'That connection was ended.')}>{busy === s.id ? 'Working…' : 'Disconnect'}</button></td>
              </tr>
            ))}
            {!live.length && <tr><td colSpan={6} className="muted pad">Nothing is connected.</td></tr>}
            {past.slice(0, 15).map((s) => (
              <tr key={s.id} className="off">
                <td>{s.username}</td><td>{s.client}</td><td className="num">{fmt(s.connected)}</td><td className="num">{fmt(s.lastUsed)}</td><td className="num">{s.calls}</td>
                <td className="sub">{s.endedBy || 'ended'}{fmt(s.ended) ? ', ' + fmt(s.ended) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <div className="pad" style={{ paddingBottom: 10 }}>
          <b>Changes made through the connector</b>
          <div className="hint">The latest batches. Every cell of each is in the Change log, marked "via Claude". To put a batch back, ask Claude to undo it by its number.</div>
        </div>
        <table className="tbl">
          <thead><tr><th style={{ width: 130 }}>When</th><th style={{ width: 110 }}>Who</th><th>Sheet</th><th className="num" style={{ width: 70 }}>Cells</th><th style={{ width: 150 }}>Batch</th><th>Note</th></tr></thead>
          <tbody>
            {st.changes.map((b) => (
              <tr key={b.id} className={b.undone ? 'off' : ''}>
                <td className="num">{fmt(b.at)}</td><td>{b.actor}</td><td><b>{b.sheet}</b> <span className="sub">{b.workbook}</span></td><td className="num">{b.cells}</td>
                <td><code>{b.id}</code></td>
                <td className="wrap">{b.undoOf ? <span className="pill" style={{ textTransform: 'none' }}>undo of {b.undoOf}</span> : null}{b.undone ? <span className="pill warn" style={{ textTransform: 'none' }}>undone {fmt(b.undone)}</span> : null} {b.note}</td>
              </tr>
            ))}
            {!st.changes.length && <tr><td colSpan={6} className="muted pad">Nothing has been changed through the connector.</td></tr>}
          </tbody>
        </table>
      </section>
    </>
  );
}
