import { useEffect, useState } from 'react';
import { api, type AuditEntry } from '../api';

const LABEL: Record<string, string> = {
  'data.edit': 'Cell edited', 'data.rows': 'Rows changed', 'data.bulk': 'Bulk edit', 'user.create': 'User added',
  'user.update': 'User changed', 'user.delete': 'User deleted', 'tab.create': 'Tab added', 'tab.update': 'Tab changed',
  'masters.add': 'Dropdown option added', 'masters.remove': 'Dropdown option removed', 'masters.pair': 'Design pair changed',
  import: 'Data imported', reload: 'Data reloaded', backup: 'Full backup downloaded', restore: 'Full backup restored',
  textdates: 'Text timestamps fixed',
  'connector.on': 'Claude connector switched on', 'connector.off': 'Claude connector switched off', 'connector.connect': 'Claude connected', 'connector.disconnect': 'Claude disconnected',
  'reports.config': 'Telegram reports changed', 'reports.send': 'Telegram report sent', 'assistant.config': 'Help chatbot settings changed', 'reports.bot': 'Reports bot changed', 'telegram.gradebot': 'Grade reporting bot changed', 'telegram.alerts': 'Alert checking turned on', 'telegram.reset': 'Grade bot reset', 'telegram.appbot': 'App bot changed', 'telegram.disconnect': 'Telegram disconnected', 'telegram.pause': 'Notifications paused', 'telegram.resume': 'Notifications resumed'
};

function colLetter(n: number): string {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/* A change that came through the Claude connector says so, with its batch. */
const via = (e: AuditEntry) => (e.detail && e.detail.via === 'claude-connector'
  ? <> <span className="pill" style={{ textTransform: 'none' }}>via Claude{e.detail.batch ? ' · ' + e.detail.batch : ''}</span></> : null);

function describe(e: AuditEntry) {
  if (e.action === 'data.edit') {
    return <><b>{e.tab}</b> {colLetter(e.col_no || 0)}{e.row_no}: <del>{e.old_val || '(empty)'}</del> &rarr; <ins>{e.new_val || '(empty)'}</ins>{via(e)}</>;
  }
  if (e.action === 'connector.connect') return <>{e.detail?.app || 'Claude'}</>;
  if (e.action === 'connector.disconnect') return <>{e.detail?.all ? 'every connection (' + e.detail.sessions + ')' : 'one connection'}</>;
  if (e.action === 'data.rows') {
    const d = e.detail || {};
    return <><b>{e.tab}</b> {d.note || (d.inserted ? d.inserted + ' row(s) inserted at row ' + e.row_no : (d.deleted || 0) + ' row(s) deleted from row ' + e.row_no)}</>;
  }
  if (e.action === 'data.bulk') return <><b>{e.tab}</b> {e.detail?.cells} cells changed in one go</>;
  if (e.action.startsWith('user.')) {
    const { username, ...rest } = e.detail || {};
    const bits = Object.keys(rest).map((k) => k + (rest[k] === true || rest[k] === 'changed' ? '' : ': ' + String(rest[k])));
    return <><b>{username}</b>{bits.length ? ' — ' + bits.join(', ') : ''}</>;
  }
  if (e.action === 'masters.pair') return <><b>{e.detail?.name}</b>: <del>{e.detail?.was || '(not paired)'}</del> &rarr; <ins>{e.detail?.code || '(not paired)'}</ins>{e.detail?.addedCode ? ' — code added to the list' : ''}</>;
  if (e.action.startsWith('masters.')) return <><b>{e.detail?.list}</b> — {e.detail?.value}{e.detail?.restored ? ' (put back)' : ''}</>;
  if (e.action === 'addrows') return <>{e.detail?.file} — {(e.detail?.tabs || []).map((t: any) => t.rows + ' rows added to ' + t.tab).join(', ')}</>;
  if (e.action === 'reports.send') return <>{e.detail?.kind} for {e.detail?.day} — {e.detail?.ok ? 'to ' + (e.detail?.to || []).join(', ') : 'not sent: ' + e.detail?.note}</>;
  if (e.action === 'reports.config') return <>{Object.entries(e.detail || {}).map(([k, v]: [string, any]) => k + (v.on ? ' on (' + (v.to || []).length + ')' : ' off')).join(', ')}</>;
  if (e.action === 'textdates') return <>{e.detail?.fixed} timestamps made real dates — {(e.detail?.columns || []).map((c: any) => c.tab + ' (' + c.rows.length + ')').join(', ')}</>;
  if (e.action === 'import') return <>{e.detail?.file} — {(e.detail?.tabs || []).length} tabs</>;
  return <>{e.tab || ''}</>;
}

export function Audit() {
  const [list, setList] = useState<AuditEntry[]>([]);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  const more = async (reset = false) => {
    setBusy(true);
    try {
      const before = !reset && list.length ? '&before=' + list[list.length - 1].id : '';
      const r = await api('/audit?limit=200' + before);
      setList(reset ? r.entries : list.concat(r.entries));
      setDone(r.entries.length < 200);
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  useEffect(() => { void more(true); }, []);

  return (
    <>
      <header className="head">
        <div><h1>Change log</h1><p className="muted">Every change made from this admin panel. Entries made by operators are in the "App Submission Log" tab under Raw data.</p></div>
        <button className="btn" onClick={() => more(true)} disabled={busy}>Refresh</button>
      </header>
      {error && <div className="alert err">{error}</div>}
      <section className="card">
        <table className="tbl">
          <thead><tr><th style={{ width: 150 }}>When</th><th style={{ width: 110 }}>Who</th><th style={{ width: 130 }}>What</th><th>Detail</th></tr></thead>
          <tbody>
            {list.map((e) => (
              <tr key={e.id}>
                <td className="num">{new Date(e.at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
                <td>{e.actor}</td><td>{LABEL[e.action] || e.action}</td><td className="wrap">{describe(e)}</td>
              </tr>
            ))}
            {!list.length && !busy && <tr><td colSpan={4} className="muted pad">No changes recorded yet.</td></tr>}
          </tbody>
        </table>
      </section>
      {!done && list.length > 0 && <button className="btn" onClick={() => more()} disabled={busy}>Show older</button>}
    </>
  );
}
