import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';

interface Section { id: number; name: string; active: boolean }
interface Health { stock_adds_up: boolean; drifting_items: number; log_whole: boolean; log_broken_at: number | string | null; log_entries: number }
interface Page { values: Record<string, number>; defaults: Record<string, number>; health: Health; sections: Section[] }
type Note = { kind: 'ok' | 'err'; text: string } | null;

/* The Store app's rules: the same keys and limits the server checks (stock/control.ts saveSettings). */
const RULES: { key: string; label: string; decimal?: boolean; min: number; max: number }[] = [
  { key: 'confirmHours', label: 'Hours before an unconfirmed issue is flagged', min: 1, max: 720 },
  { key: 'returnDays', label: 'Days an indent stays open for returns', min: 0, max: 60 },
  { key: 'gateHours', label: 'Hours before a gate entry with no receipt is flagged', min: 1, max: 720 },
  { key: 'usageFactor', label: 'Consumption alert: times the normal week', decimal: true, min: 1.1, max: 100 },
  { key: 'usageWeeks', label: '…worked out over this many weeks', min: 2, max: 26 },
  { key: 'usageMin', label: '…and at least this much above normal', decimal: true, min: 0, max: 1000000 },
  { key: 'spotItems', label: 'Items in each spot check', min: 1, max: 50 },
  { key: 'auditDay', label: 'Day of the month the audit opens', min: 1, max: 28 }
];

const num = (n: unknown): string => (n === null || n === undefined || n === '' ? '' : String(Math.round(Number(n) * 1000) / 1000));
const count = (n: number, one: string, many: string) => Number(n || 0).toLocaleString('en-IN') + ' ' + (Number(n) === 1 ? one : many);
const toPage = (r: any): Page => ({ values: r.values || {}, defaults: r.defaults || {}, health: r.health || {}, sections: r.sections || [] });
const boxes = (values: Record<string, number>): Record<string, string> => Object.fromEntries(RULES.map((r) => [r.key, num(values[r.key])]));

export function StoreSettings() {
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');

  useEffect(() => { api('/store/settings').then((r) => setPage(toPage(r))).catch((e) => setError(e.message)); }, []);

  if (error && !page) return <div className="alert err">{error}</div>;
  if (!page) return <div className="muted">Loading…</div>;

  return (
    <>
      <header className="head">
        <div>
          <h1>Store settings</h1>
          <p className="muted">The Store app's rules, its plant sections and its self-check.</p>
        </div>
      </header>
      <RulesCard values={page.values} defaults={page.defaults} onChanged={setPage} />
      <SectionsCard sections={page.sections} onChanged={setPage} />
      <SelfCheckCard health={page.health} onChanged={setPage} />
    </>
  );
}

function RulesCard({ values, defaults, onChanged }: { values: Record<string, number>; defaults: Record<string, number>; onChanged: (p: Page) => void }) {
  const [vals, setVals] = useState<Record<string, string>>(() => boxes(values));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);

  const bad = (r: typeof RULES[number]): boolean => {
    const v = (vals[r.key] || '').trim(), n = Number(v);
    return v === '' || !isFinite(n) || n < r.min || n > r.max || (!r.decimal && !Number.isInteger(n));
  };
  const changed = RULES.filter((r) => !bad(r) && Number(vals[r.key]) !== Number(values[r.key]));
  const wrong = RULES.some(bad);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || wrong || !changed.length) return;
    setBusy(true); setNote(null);
    try {
      const p = toPage(await api('/store/settings', { method: 'PUT', json: Object.fromEntries(changed.map((r) => [r.key, Number(vals[r.key])])) }));
      onChanged(p); setVals(boxes(p.values));
      setNote({ kind: 'ok', text: 'Saved. The Store app goes by ' + (changed.length === 1 ? 'the new number' : 'the new numbers') + ' from now on.' });
    } catch (e: any) { setNote({ kind: 'err', text: e.message }); }
    finally { setBusy(false); }
  };

  return (
    <form className="card pad" onSubmit={save}>
      <h2>Rules</h2>
      <p className="muted">When the Store app flags something, and how its checks are sized.</p>
      <div className="srows">
        {RULES.map((r) => (
          <label className="srow" key={r.key}>
            <span>
              <b>{r.label}</b>
              <i className={bad(r) ? 'bad' : undefined}>
                {r.decimal ? 'A number' : 'A whole number'} from {num(r.min)} to {num(r.max)}.{defaults[r.key] !== undefined ? ' Normally ' + num(defaults[r.key]) + '.' : ''}
              </i>
            </span>
            <input inputMode={r.decimal ? 'decimal' : 'numeric'} autoComplete="off" value={vals[r.key] || ''} aria-invalid={bad(r)}
              onChange={(e) => { const v = e.target.value.replace(r.decimal ? /[^0-9.]/g : /[^0-9]/g, ''); setNote(null); setVals((x) => ({ ...x, [r.key]: v })); }} />
          </label>
        ))}
      </div>
      {note && <div className={'alert ' + note.kind} style={{ marginTop: 12 }}>{note.text}</div>}
      <div className="toolbar" style={{ marginTop: 12 }}>
        <button className="btn primary" disabled={busy || wrong || !changed.length}>{busy ? 'Saving…' : 'Save'}</button>
        {wrong
          ? <span className="muted">Put right the number marked in red first.</span>
          : changed.length > 0 && <span className="muted">{count(changed.length, 'change', 'changes')} not saved yet.</span>}
      </div>
    </form>
  );
}

function SectionsCard({ sections, onChanged }: { sections: Section[]; onChanged: (p: Page) => void }) {
  const [name, setName] = useState('');
  const [edit, setEdit] = useState<Section | null>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<Note>(null);

  const send = async (id: string, json: unknown, done: string, after: () => void) => {
    setBusy(id); setNote(null);
    try {
      onChanged(toPage(await api('/store/sections', { method: 'POST', json })));
      setNote({ kind: 'ok', text: done }); after();
    } catch (e: any) { setNote({ kind: 'err', text: e.message }); }
    finally { setBusy(''); }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || busy) return;
    void send('add', { name: n }, '“' + n + '” added. It can be chosen on new indents.', () => setName(''));
  };
  const was = edit ? sections.find((s) => s.id === edit.id) : undefined;
  const same = !!edit && !!was && edit.name.trim() === was.name && edit.active === was.active;
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit || busy || !edit.name.trim() || same) return;
    const n = edit.name.trim();
    const done = was && was.active !== edit.active
      ? '“' + n + '” is ' + (edit.active ? 'in use again.' : 'switched off: it can no longer be chosen on new indents.')
      : 'Saved: “' + n + '”.';
    void send('edit', { id: edit.id, name: n, active: edit.active }, done, () => setEdit(null));
  };

  return (
    <section className="card pad">
      <h2>Plant sections</h2>
      <p className="muted">The parts of the plant an indent, a breakdown or maintenance is for. A section that is switched off can no longer be chosen on new indents. Its past records stay.</p>
      {note && <div className={'alert ' + note.kind} style={{ marginBottom: 12 }}>{note.text}</div>}
      {!sections.length ? <p className="muted">No sections yet.</p> : (
        <table className="tbl">
          <thead><tr><th>Section</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {sections.map((s) => (edit && edit.id === s.id ? (
              <tr key={s.id}>
                <td colSpan={3}>
                  <form className="inrow" onSubmit={save} onKeyDown={(e) => { if (e.key === 'Escape' && !busy) setEdit(null); }}>
                    <input autoFocus maxLength={60} value={edit.name} aria-label={'Name of ' + s.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
                    <label className="check"><input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> In use</label>
                    <button className="btn sm primary" disabled={!!busy || !edit.name.trim() || same}>{busy === 'edit' ? 'Saving…' : 'Save'}</button>
                    <button type="button" className="btn sm" disabled={!!busy} onClick={() => setEdit(null)}>Cancel</button>
                  </form>
                </td>
              </tr>
            ) : (
              <tr key={s.id} className={s.active ? undefined : 'off'}>
                <td><b>{s.name}</b></td>
                <td>{s.active ? <span className="pill ok" style={{ textTransform: 'none' }}>In use</span> : <span className="pill" style={{ textTransform: 'none' }}>Switched off</span>}</td>
                <td className="right"><button className="btn sm" disabled={!!busy} onClick={() => { setNote(null); setEdit({ ...s }); }}>Change</button></td>
              </tr>
            )))}
          </tbody>
        </table>
      )}
      <form className="addrow" style={{ marginTop: 12 }} onSubmit={add}>
        <input value={name} maxLength={60} placeholder="New section" aria-label="New section" onChange={(e) => setName(e.target.value)} />
        <button className="btn primary" disabled={!!busy || !name.trim()}>{busy === 'add' ? 'Adding…' : 'Add'}</button>
      </form>
    </section>
  );
}

function SelfCheckCard({ health, onChanged }: { health: Health; onChanged: (p: Page) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const again = async () => {
    setBusy(true); setError('');
    try { onChanged(toPage(await api('/store/settings'))); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  };
  const verdict = (ok: boolean) => <span className={'pill ' + (ok ? 'ok' : 'gone')} style={{ textTransform: 'none', margin: 0 }}>{ok ? 'OK' : 'Check'}</span>;
  return (
    <section className="card pad">
      <h2>Self-check</h2>
      <p className="muted">Whether the Store's records still fit together.</p>
      {error && <div className="alert err" style={{ marginBottom: 12 }}>{error}</div>}
      <div className="srows">
        <div className="srow">
          <span>
            <b>Stock equals the sum of its movements</b>
            {!health.stock_adds_up && <i className="bad">{count(health.drifting_items, 'item does', 'items do')} not add up</i>}
          </span>
          {verdict(!!health.stock_adds_up)}
        </div>
        <div className="srow">
          <span>
            <b>The log is whole</b>
            {!health.log_whole && <i className="bad">Broken from entry {String(health.log_broken_at ?? '')}</i>}
          </span>
          {verdict(!!health.log_whole)}
        </div>
      </div>
      <div className="toolbar" style={{ marginTop: 12 }}>
        <span className="muted">{count(health.log_entries, 'log entry', 'log entries')}</span>
        <button className="btn sm" disabled={busy} onClick={again}>{busy ? 'Checking…' : 'Check again'}</button>
      </div>
    </section>
  );
}
