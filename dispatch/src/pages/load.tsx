/* The Dispatch form: the forms app's own, filled by the scanner. One empty
   field stands ready; a scan fills it and the next one opens. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, designOf, newId, num, plural, when } from '../api';
import { Btn, Card, Empty, Field, KV, Loading, Page, Row, Sheet, Split, useAct, useLoad, useSession } from '../ui';
import { LastScan, sound, useScanning, type Said } from '../scan';

interface Slab { slab: string; design: string; designName: string; size: string; grade: string }
interface Entry extends Slab { pick: string }
interface Draft { id: string; container: string; rows: Entry[] }
const fresh = (): Draft => ({ id: newId(), container: '', rows: [] });

export function Load() {
  const s = useSession(), key = 'dp.load.' + s.me.username;
  /* Kept on this device until it is submitted: a load takes an hour, and a page reload must not cost it. */
  const [d, setD] = useState<Draft>(() => { try { const v = JSON.parse(localStorage.getItem(key) || 'null'); if (v && Array.isArray(v.rows)) return v; } catch { /* start afresh */ } return fresh(); });
  const now = useRef(d); now.current = d;
  /* A new number for every change, so that only a true repeat of the same save is recognised as one. */
  const change = useCallback((patch: Partial<Draft>) => {
    const next = { ...now.current, ...patch, id: newId() };
    now.current = next; setD(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* not kept over a reload */ }
  }, [key]);
  const ready = useLoad<{ ready: number; grades: string[] }>('/ready');
  const [said, setSaid] = useState<Said | null>(null);
  const [checking, setChecking] = useState('');
  const [history, setHistory] = useState(false);
  const [saved, setSaved] = useState<{ container: string; count: number; note: string } | null>(null);
  const act = useAct(), end = useRef<HTMLDivElement>(null);
  const refuse = (title: string, text: string) => { sound('bad'); setSaid({ tone: 'bad', title, text }); };

  const scanning = useScanning(async (code) => {
    if (act.busy) { refuse(code + ' was not added', 'The entry before it was still being saved. Scan it again.'); return; }
    setSaved(null);
    if (now.current.rows.some((r) => r.slab === code)) { refuse(code + ' is already on this list', 'Row ' + (now.current.rows.findIndex((r) => r.slab === code) + 1) + '. It has not been added again.'); return; }
    setChecking(code);
    try {
      const r = await api.post<{ slab: Slab; grade: string }>('/check', { slab: code });
      if (now.current.rows.some((x) => x.slab === r.slab.slab)) return;
      change({ rows: now.current.rows.concat({ ...r.slab, pick: r.grade }) });
      sound('ok');
      setSaid(r.grade ? { tone: 'ok', title: r.slab.slab + ' added', text: 'Grade ' + r.grade + ' · ' + designOf(r.slab.design, r.slab.designName) + ' · ' + r.slab.size }
        : { tone: 'warn', title: r.slab.slab + ' added: choose its grade', text: 'Q.C. graded it "' + (r.slab.grade || 'nothing') + '", which is not a dispatch grade.' });
    } catch (e: any) { refuse('Not added', String(e.message || e)); }
    finally { setChecking(''); }
  });
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [d.rows.length]);

  const grades = ready.data?.grades || [];
  const setRow = (i: number, pick: string) => change({ rows: d.rows.map((r, j) => (j === i ? { ...r, pick } : r)) });
  const ungraded = d.rows.filter((r) => !r.pick).length;
  const missing = !d.container.trim() ? 'Type the container number.' : !d.rows.length ? 'Scan the first slab.' : ungraded ? 'Choose a grade for ' + plural(ungraded, 'slab') + '.' : '';
  const count = (of: (r: Entry) => string) => { const m = new Map<string, number>(); d.rows.forEach((r) => m.set(of(r), (m.get(of(r)) || 0) + 1)); return [...m].sort((a, b) => b[1] - a[1]); };

  const submit = () => act.run(async () => {
    const r = await api.post('/submit', { id: d.id, container: d.container.trim(), slabs: d.rows.map((x) => ({ slab: x.slab, grade: x.pick })) });
    const blank = fresh(); now.current = blank; setD(blank); setSaid(null);
    localStorage.removeItem(key);
    setSaved(r); sound('ok'); ready.reload();
    window.scrollTo(0, 0);
  });

  return (
    <Page title="Dispatch" sub="Scan each slab as it is loaded. Only slabs that have not gone out yet are taken."
      action={<><Btn kind="ghost" onClick={() => setHistory(true)}>History</Btn>{scanning.buttons}</>}>
      {scanning.camera}
      <Split phone="last" side={
        <Card title="This entry" sub={d.rows.length ? undefined : 'Nothing scanned yet'}>
          <KV k="Container">{d.container.trim() || <span className="mute">Not filled</span>}</KV>
          <KV k="Slabs"><span className="fig" style={{ fontSize: 26 }}>{num(d.rows.length)}</span></KV>
          {d.rows.length ? <KV k="By grade">{count((r) => r.pick || 'No grade').map(([g, n]) => g + ': ' + n).join(' · ')}</KV> : null}
          {d.rows.length ? <KV k="By design and size">{count((r) => designOf(r.design, r.designName) + ', ' + (r.size || 'no size')).map(([g, n]) => <div key={g} className="small">{g}: <b>{n}</b></div>)}</KV> : null}
          {missing ? <div className="alert">{missing}</div> : null}
          <Btn kind="primary" block busy={act.busy} disabled={!!missing || !!checking} onClick={submit}>Submit entry</Btn>
          {d.rows.length ? <Btn kind="ghost" block disabled={act.busy} onClick={() => { if (confirm('Clear this list of ' + plural(d.rows.length, 'slab') + '? Nothing has been submitted.')) { change(fresh()); setSaid(null); } }}>Clear the list</Btn> : null}
        </Card>
      }>
        {saved ? <div className="alert ok" role="status"><b>Container {saved.container} saved with {plural(saved.count, 'slab')}.</b> {saved.note}</div> : null}
        <LastScan said={said} />
        <Card title="Container">
          <Field label="Container No."><input className="inp" value={d.container} maxLength={100} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="e.g. BMOU1406763" onChange={(e) => change({ container: e.target.value.toUpperCase() })} /></Field>
        </Card>
        <Card title="Slabs in this container" sub={ready.data ? num(ready.data.ready - d.rows.length) + ' still available' : ''}>
          <Loading state={ready} />
          <div className="irows">
            {d.rows.length ? <div className="irow irow-head"><span /><span>Slab number</span><span className="qc-h">Q.C. grade</span><span>Dispatch grade</span><span /></div> : null}
            {d.rows.map((r, i) => (
              <div key={r.slab} className={'irow slab' + (r.pick ? '' : ' ask')}>
                <span className="irow-n">{i + 1}</span>
                <div className="scanfield"><b>{r.slab}</b><span>{designOf(r.design, r.designName)} · {r.size || 'no size'}</span></div>
                {/* What Q.C. gave it, whatever is chosen beside it: marked when the two are not the same. */}
                <span className={'qcg' + (r.pick === r.grade ? '' : ' diff')} title="The grade given on the Q.C. form"><small>Q.C.</small><b>{r.grade || 'None'}</b></span>
                <select className="inp" aria-label={'Grade of ' + r.slab} value={r.pick} onChange={(e) => { setRow(i, e.target.value); e.currentTarget.blur(); }}>
                  {r.pick ? null : <option value="">Choose…</option>}
                  {grades.concat(r.pick && !grades.includes(r.pick) ? [r.pick] : []).map((g) => <option key={g}>{g}</option>)}
                </select>
                <button type="button" className="irow-x" aria-label={'Remove ' + r.slab} onClick={() => { change({ rows: d.rows.filter((_, j) => j !== i) }); setSaid(null); }}>×</button>
              </div>
            ))}
            <div className="irow" ref={end}>
              <span className="irow-n">{d.rows.length + 1}</span>
              <div className={'scanfield wide ' + (scanning.on ? 'wait' : 'off')}>{checking ? 'Checking ' + checking + '…' : scanning.on ? 'Ready: scan the next slab' : 'The scanner is off. Activate it to add slabs.'}</div>
            </div>
          </div>
        </Card>
      </Split>
      {history ? <History onClose={() => setHistory(false)} /> : null}
    </Page>
  );
}

interface Sent { container: string; at: string; by: string; slabs: { slab: string; grade: string }[] }
function History(p: { onClose: () => void }) {
  const st = useLoad<{ loads: Sent[] }>('/history');
  const [open, setOpen] = useState(-1);
  return (
    <Sheet title="Dispatched containers" onClose={p.onClose} wide>
      <Loading state={st} />
      <div className="plist">
        {(st.data?.loads || []).map((l, i) => (
          <div key={i}>
            <Row onClick={() => setOpen(open === i ? -1 : i)} title={l.container || 'No container number'} sub={when(l.at) + (l.by ? ' · ' + l.by : '')} right={<span className="stockfig">{num(l.slabs.length)} <small>{l.slabs.length === 1 ? 'slab' : 'slabs'}</small></span>} />
            {open === i ? <div className="slablist" style={{ padding: '10px 6px 14px' }}>{l.slabs.map((x) => <span key={x.slab}>{x.slab}<small>{x.grade}</small></span>)}</div> : null}
          </div>
        ))}
        {st.data && !st.data.loads.length ? <Empty><b>Nothing dispatched yet</b></Empty> : null}
      </div>
    </Sheet>
  );
}
