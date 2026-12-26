/* Physical stock verification: the plant's stock by design and size, and
   what has been scanned of it. */
import { Fragment, useEffect, useMemo, useState } from 'react';
import { api, designOf, num, plural, when } from '../api';
import { Btn, Card, Empty, Field, Loading, Page, Row, Sheet, Split, go, useAct, useLoad } from '../ui';
import { LastScan, sound, useScanning, type Said } from '../scan';

interface Group { design: string; size: string; total: number; found: number }
interface Check { id: string; startedAt: string; startedBy: string; from: string; finishedAt: string | null; finishedBy: string; expected: number; found: number; missing: number; extra: number }
type Names = Record<string, string>;
const dmy = (iso: string) => iso.split('-').reverse().join('/');

/** Design by design, its sizes under it. With `progress`, how much of each has been found. */
function Breakup(p: { groups: Group[]; names: Names; progress?: boolean; finished?: boolean; selected?: string; onPick?: (g: Group) => void }) {
  const [q, setQ] = useState('');
  const by = useMemo(() => {
    const m = new Map<string, Group[]>();
    for (const g of p.groups) { const l = m.get(g.design); if (l) l.push(g); else m.set(g.design, [g]); }
    return [...m];
  }, [p.groups]);
  const list = by.filter(([d]) => !q || (d + ' ' + (p.names[d] || '')).toLowerCase().includes(q.toLowerCase()));
  const sum = (gs: Group[], k: 'total' | 'found') => gs.reduce((n, g) => n + g[k], 0);
  const cells = (total: number, found: number) => (p.progress ? <>
    <td className="n">{num(total)}</td><td className="n">{num(found)}</td><td className="n">{total - found ? num(total - found) : '✓'}</td>
    <td className="hide-phone"><div className="meter"><i style={{ width: (total ? Math.floor(found * 100 / total) : 0) + '%' }} /></div></td>
  </> : <td className="n">{num(total)}</td>);
  return (
    <>
      <div className="search" style={{ width: '100%' }}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.500-3.500" /></svg>
        <input className="search-in" placeholder="Design code or name" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" spellCheck={false} />
      </div>
      <div className="scrollx" style={{ width: '100%', maxHeight: '64vh' }}>
        <table className="tbl">
          <thead><tr><th>Design and size</th>{p.progress ? <><th className="n">In stock</th><th className="n">Scanned</th><th className="n">{p.finished ? 'Missing' : 'Left'}</th><th className="hide-phone" /></> : <th className="n">Slabs</th>}</tr></thead>
          <tbody>
            {list.map(([d, gs]) => (
              <Fragment key={d}>
                <tr className="grp"><td>{designOf(d, p.names[d])}</td>{cells(sum(gs, 'total'), sum(gs, 'found'))}</tr>
                {gs.map((g) => {
                  const k = g.design + '|' + g.size;
                  return <tr key={k} className={(p.onPick ? 'click ' : '') + (p.selected === k ? 'sel ' : '') + (p.progress && g.found === g.total ? 'done' : '')} onClick={p.onPick ? () => p.onPick!(g) : undefined}><td style={{ paddingLeft: 26 }}>{g.size || 'No size recorded'}</td>{cells(g.total, g.found)}</tr>;
                })}
              </Fragment>
            ))}
            {!list.length ? <tr><td colSpan={5}><Empty>{q ? 'No design matches “' + q + '”.' : 'No slab in stock.'}</Empty></td></tr> : null}
          </tbody>
        </table>
      </div>
    </>
  );
}

/* ------------------------------------------------------------- start -- */
export function StockHome() {
  const [from, setFrom] = useState('');
  const st = useLoad<{ running: Check | null; stock: { total: number; repolish: number; groups: Group[]; names: Names }; past: Check[] }>('/stock' + (from ? '?from=' + from : ''));
  const act = useAct(), d = st.data;
  const start = () => act.run(async () => { const r = await api.post<{ check: Check }>('/stock/start', { from }); go('#/stock/' + r.check.id); });
  return (
    <Page title="Stock verification" sub="Scan the slabs standing in the plant and see which are missing."
      action={d ? (d.running ? <Btn kind="primary" onClick={() => go('#/stock/' + d.running!.id)}>Continue {d.running.id}</Btn> : <Btn kind="primary" busy={act.busy} disabled={!d.stock.total} onClick={start}>Start verification</Btn>) : undefined}>
      <Loading state={st} />
      {d ? (
        <Split side={<>
          {d.running ? (
            <Card title={'Running: ' + d.running.id}>
              <div className="small" style={{ width: '100%' }}>Started by {d.running.startedBy}, {when(d.running.startedAt)}. Any number of people can scan on it at the same time.</div>
              <Btn kind="primary" block onClick={() => go('#/stock/' + d.running!.id)}>Continue scanning</Btn>
            </Card>
          ) : (
            <Card title="Before you start">
              <Field label="Count only slabs graded on or after" hint="Leave empty for all stock. Slabs that left before dispatch was recorded in the app still show as stock; a date leaves those out."><input className="inp" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
              <Btn kind="primary" block busy={act.busy} disabled={!d.stock.total} onClick={start}>Start verification</Btn>
            </Card>
          )}
          <Card title="Finished verifications">
            <div className="plist" style={{ width: '100%' }}>
              {d.past.map((c) => <Row key={c.id} onClick={() => go('#/stock/' + c.id)} title={c.id} sub={when(c.finishedAt, false) + ' · ' + c.finishedBy} right={<span>{num(c.found)} of {num(c.expected)}<br />{c.missing ? <b className="neg">{num(c.missing)} missing</b> : <b className="pos">Nothing missing</b>}</span>} />)}
              {!d.past.length ? <Empty>None yet.</Empty> : null}
            </div>
          </Card>
        </>}>
          <Card title={'Stock by the records: ' + plural(d.stock.total, 'slab')} sub={(from ? 'Graded on or after ' + dmy(from) : 'Graded and not dispatched') + (d.stock.repolish ? ' · ' + num(d.stock.repolish) + ' marked for repolish' : '')}>
            <Breakup groups={d.stock.groups} names={d.stock.names} />
          </Card>
        </Split>
      ) : null}
    </Page>
  );
}

/* --------------------------------------------------------------- one -- */
interface Scan { at: string; by: string; slab: string; result: 'Found' | 'Extra'; design: string; size: string; grade: string; note: string }
interface View { check: Check; total: number; found: number; groups: Group[]; names: Names; recent: Scan[]; extras: Scan[] }
interface Answer { kind: 'found' | 'again' | 'extra'; slab: string; design: string; designName: string; size: string; grade: string; note: string }

export function StockCheck({ id }: { id: string }) {
  const st = useLoad<View>('/stock/' + encodeURIComponent(id));
  const [said, setSaid] = useState<Said | null>(null);
  const [focus, setFocus] = useState<Group | null>(null);
  const [asking, setAsking] = useState(false);
  const act = useAct(), d = st.data, open = !!d && !d.check.finishedAt;
  /* Others may be scanning on it too. */
  const reload = st.reload;
  useEffect(() => { if (!open) return; const t = setInterval(() => { if (document.visibilityState === 'visible') reload(); }, 10000); return () => clearInterval(t); }, [open, reload]);

  const scanning = useScanning(async (code) => {
    if (!open) return;
    try {
      const { scan: r } = await api.post<{ scan: Answer }>('/stock/' + id + '/scan', { slab: code });
      const what = r.design || r.size ? designOf(r.design, r.designName) + ' · ' + (r.size || 'no size') : '';
      if (r.kind === 'found') { sound('ok'); setSaid({ tone: 'ok', title: r.slab, text: [what, r.note].filter(Boolean).join(' · ') }); reload(); }
      else if (r.kind === 'again') { sound('bad'); setSaid({ tone: 'warn', title: r.slab + ' was already scanned', text: r.note }); }
      else { sound('bad'); setSaid({ tone: 'bad', title: r.slab + ' should not be here', text: [r.note, what].filter(Boolean).join(' ') }); reload(); }
    } catch (e: any) { sound('bad'); setSaid({ tone: 'bad', title: code + ' was not saved', text: String(e.message || e) + ' Scan it again.' }); }
  });
  const finish = () => act.run(async () => { await api.post('/stock/' + id + '/finish'); setAsking(false); setSaid(null); reload(); }, 'Verification finished');
  const left = d ? d.total - d.found : 0;
  return (
    <Page title={'Verification ' + id} back="#/stock" sub={d ? 'Started by ' + d.check.startedBy + ', ' + when(d.check.startedAt) + (d.check.from ? ' · slabs graded on or after ' + dmy(d.check.from) : '') + (d.check.finishedAt ? ' · finished by ' + d.check.finishedBy + ', ' + when(d.check.finishedAt) : '') : ''}
      action={open ? <>{scanning.buttons}<Btn kind="ghost" onClick={() => setAsking(true)}>Finish</Btn></> : d ? <Btn kind="ghost" busy={act.busy} disabled={!left} onClick={() => act.run(() => download(id, d.names))}>Download missing</Btn> : undefined}>
      {scanning.camera}
      <LastScan said={said} />
      <Loading state={st} />
      {d ? <>
        <div className="kpis">
          <div className="kpi feature"><div className="kpi-label">Scanned</div><div className="kpi-val">{num(d.found)}</div><div className="kpi-sub">{d.total ? Math.floor(d.found * 100 / d.total) : 0}% of the stock</div></div>
          <div className="kpi"><div className="kpi-label">In the records</div><div className="kpi-val">{num(d.total)}</div><div className="kpi-sub">Graded, not dispatched</div></div>
          <div className={'kpi' + (d.check.finishedAt && left ? ' bad' : '')}><div className="kpi-label">{d.check.finishedAt ? 'Missing' : 'Still to find'}</div><div className="kpi-val">{num(left)}</div><div className="kpi-sub">In the records, not scanned</div></div>
          <div className={'kpi' + (d.extras.length ? ' bad' : '')}><div className="kpi-label">Extra</div><div className="kpi-val">{num(d.extras.length)}</div><div className="kpi-sub">Scanned, not in stock by the records</div></div>
        </div>
        <Split phone="last" side={<>
          {open ? (
            <Card title="Last scans" sub="Everyone's">
              <div className="plist" style={{ width: '100%', maxHeight: 420, overflow: 'auto' }}>
                {d.recent.map((x) => <Row key={x.slab} tone={x.result === 'Extra' ? 'red' : undefined} title={<span className="mono">{x.slab}</span>} sub={[x.design, x.size].filter(Boolean).join(' · ') || x.note} right={<span>{when(x.at)}<br />{x.by}</span>} />)}
                {!d.recent.length ? <Empty>{scanning.on ? 'Scan the first slab.' : 'Activate the scanner to begin.'}</Empty> : null}
              </div>
            </Card>
          ) : null}
          <Card title={'Extra slabs (' + num(d.extras.length) + ')'} sub="Here, but not in stock by the records">
            <div className="plist" style={{ width: '100%', maxHeight: 420, overflow: 'auto' }}>
              {d.extras.map((x) => <Row key={x.slab} title={<span className="mono">{x.slab}</span>} sub={x.note} right={<span>{x.by}</span>} />)}
              {!d.extras.length ? <Empty>None.</Empty> : null}
            </div>
          </Card>
        </>}>
          <Card title="By design and size" sub={open ? 'Tap a size to see its slab numbers' : 'Tap a size to see which are missing'}>
            <Breakup progress finished={!open} groups={d.groups} names={d.names} selected={focus ? focus.design + '|' + focus.size : ''} onPick={setFocus} />
          </Card>
        </Split>
      </> : null}
      {focus && d ? <Numbers id={id} group={d.groups.find((g) => g.design === focus.design && g.size === focus.size) || focus} names={d.names} finished={!open} onClose={() => setFocus(null)} /> : null}
      {asking && d ? (
        <Sheet title={'Finish ' + id + '?'} onClose={() => setAsking(false)} foot={<Btn kind="primary" busy={act.busy} onClick={finish}>Finish</Btn>}>
          <div>{left ? <><b>{plural(left, 'slab')}</b> not scanned will be recorded as missing.</> : 'Every slab in the records was found.'} Nothing more can be scanned on it afterwards. The slabs' own records are not changed.</div>
        </Sheet>
      ) : null}
    </Page>
  );
}

/** The slab numbers of one design and size: still to find, or found. */
function Numbers(p: { id: string; group: Group; names: Names; finished: boolean; onClose: () => void }) {
  const [show, setShow] = useState<'missing' | 'found'>('missing');
  const st = useLoad<{ slabs: { slab: string; grade: string }[] }>('/stock/' + p.id + '/slabs?show=' + show + '&design=' + encodeURIComponent(p.group.design) + '&size=' + encodeURIComponent(p.group.size), [p.group.found, p.group.total]);
  const left = p.group.total - p.group.found;
  return (
    <Sheet title={designOf(p.group.design, p.names[p.group.design])} onClose={p.onClose} wide>
      <div className="mute">{p.group.size || 'No size recorded'} · {num(p.group.found)} of {num(p.group.total)} scanned</div>
      <div className="seg" role="tablist" style={{ alignSelf: 'flex-start' }}>
        <button type="button" className={show === 'missing' ? 'on' : ''} onClick={() => setShow('missing')}>{p.finished ? 'Missing' : 'Still to find'} ({num(left)})</button>
        <button type="button" className={show === 'found' ? 'on' : ''} onClick={() => setShow('found')}>Scanned ({num(p.group.found)})</button>
      </div>
      <Loading state={st} />
      <div className="slablist">{(st.data?.slabs || []).map((x) => <span key={x.slab}>{x.slab}<small>{x.grade}</small></span>)}</div>
      {st.data && !st.data.slabs.length ? <Empty>{show === 'missing' ? 'All of them have been found ✓' : 'None scanned yet.'}</Empty> : null}
    </Sheet>
  );
}

/** The missing slabs as a file Excel opens. */
async function download(id: string, names: Names) {
  const r = await api.get<{ slabs: { slab: string; design: string; size: string; grade: string }[] }>('/stock/' + id + '/slabs?show=missing');
  /* Text that begins like a formula is kept as text. */
  const cell = (v: string) => '"' + (/^[=+\-@]/.test(v) ? "'" : '') + v.replace(/"/g, '""') + '"';
  const rows = [['Slab Number', 'Design Code', 'Design', 'Size', 'Grade']].concat(r.slabs.map((x) => [x.slab, x.design, names[x.design] || '', x.size, x.grade]));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['\ufeff' + rows.map((x) => x.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  a.download = id + ' missing slabs.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
