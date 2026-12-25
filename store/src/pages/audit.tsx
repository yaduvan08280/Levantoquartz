/* Counting: the monthly audit and its report, the weekly spot check of a
   few items, and scrap (what should be in the yard, and what was sold). */
import { useMemo, useState } from 'react';
import { api, when, day, num, money } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, Qty, Tabs, KV,
  useLoad, useAct, useCan, go, toast
} from '../ui';

const signed = (n: number): string => (n > 0 ? '+' : n < 0 ? '−' : '') + num(Math.abs(n));
const plural = (n: number, one: string, many = one + 's'): string => n + ' ' + (n === 1 ? one : many);
/** A difference in words: matches, so many short, so many over. */
function Diff(p: { diff: number; unit?: string }) {
  if (!p.diff) return <span className="mute">Matches</span>;
  return <span className={p.diff > 0 ? 'pos' : 'neg'}>{num(Math.abs(p.diff))}{p.unit ? ' ' + p.unit : ''} {p.diff > 0 ? 'over' : 'short'}</span>;
}

/* ------------------------------------------------------- monthly audit -- */
export function Audits() {
  const st = useLoad<{ audits: any[] }>('/audits');
  const list = st.data?.audits || [];
  return (
    <Page title="Monthly audit" back="#/">
      <div className="alert">The audit opens by itself on the 15th and covers the 15th to the 15th.</div>
      <Loading state={st} />
      <Card><div className="list">
        {list.map((a) => (
          <Row key={a.id} onClick={() => go('#/audit/' + a.id)} title={a.code}
            sub={<>{day(a.period_from)} – {day(a.period_to)} · {a.counted} counted · {plural(a.differences, 'difference')}{a.finalised_by ? ' · closed by ' + a.finalised_by : ''}</>}
            right={a.status === 'open' ? <Badge tone="warn">Open</Badge> : <Badge tone="ok">Closed</Badge>} />
        ))}
        {st.data && !list.length ? <Empty>No audit has opened yet.</Empty> : null}
      </div></Card>
    </Page>
  );
}

export function AuditView(p: { id: number }) {
  const st = useLoad<{ audit: any }>('/audits/' + p.id);
  const a = st.data?.audit;
  if (!a) return <Page title="Audit" back><Loading state={st} /></Page>;
  return a.status === 'open' ? <AuditCount audit={a} reload={st.reload} /> : <AuditReport audit={a} />;
}

const lineKey = (l: any): string => l.kind + ':' + l.ref_id;

function AuditCount(p: { audit: any; reload: () => void }) {
  const a = p.audit;
  const can = useCan();
  const [saved, setSaved] = useState<Record<string, any>>({});
  const [tab, setTab] = useState<'all' | 'todo' | 'diff'>('all');
  const [q, setQ] = useState('');
  const [fresh, setFresh] = useState<string[]>([]);
  const [closing, setClosing] = useState(false);
  const [refused, setRefused] = useState('');
  const act = useAct();

  /* A count just typed is laid over what was loaded: the list is not fetched again for each line. */
  const lines: any[] = useMemo(() => (a.lines || []).map((l: any) => ({ ...l, ...saved[lineKey(l)] })), [a.lines, saved]);
  const counted = lines.filter((l) => l.counted !== null).length;
  const diffs = lines.filter((l) => l.counted !== null && l.diff !== 0).length;
  const left = lines.filter((l) => l.counted === null);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  /* A line counted just now stays where it is until the filter is changed, so the list does not jump under the finger. */
  const shown = lines.filter((l) => {
    const k = lineKey(l);
    if (tab === 'todo' && l.counted !== null && !fresh.includes(k)) return false;
    if (tab === 'diff' && !(l.counted !== null && l.diff !== 0) && !fresh.includes(k)) return false;
    const hay = (l.name + ' ' + l.no + ' ' + (l.slang || '') + ' ' + (l.shelf || '')).toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const onSaved = (l: any, r: any) => {
    setSaved((m) => ({ ...m, [lineKey(l)]: { app_now: r.app_qty, app_qty: r.app_qty, counted: r.counted, diff: r.diff, counted_at: new Date().toISOString() } }));
    setFresh((f) => (f.includes(lineKey(l)) ? f : f.concat(lineKey(l))));
  };
  const close = () => act.run(async () => {
    setRefused('');
    try { await api.post(`/audits/${a.id}/final`, {}); }
    catch (e: any) { if (e && e.message !== 'leaving') setRefused(String(e.message || e)); throw e; }
    setClosing(false);
    p.reload();
  }, 'Audit closed. The differences are adjusted.');

  let shelf: string | undefined;
  return (
    <Page title={a.code} sub={day(a.period_from) + ' – ' + day(a.period_to)} back>
      <Card>
        <div className="line-h">
          <div className="fig" style={{ fontSize: 20 }}>Counted {counted} of {lines.length}</div>
          <Badge tone={diffs ? 'bad' : 'mute'}>{plural(diffs, 'difference')}</Badge>
        </div>
        <span className="mute small">Count what is really on the shelf and type it. The app stock is shown beside each item.</span>
      </Card>
      <Tabs value={tab} onChange={(t) => { setTab(t); setFresh([]); }}
        options={[['all', 'All ' + lines.length], ['todo', 'Not counted ' + left.length], ['diff', 'Differences ' + diffs]]} />
      <input className="inp" placeholder="Search by name, number or shelf" value={q} onChange={(e) => setQ(e.target.value)} />

      {shown.map((l) => {
        const head = l.shelf !== shelf;
        shelf = l.shelf;
        return (
          <div key={lineKey(l)} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {head ? <h2 className="card-h" style={{ marginTop: 6 }}>{l.kind === 'scrap' ? 'Scrap yard' : l.shelf ? 'Shelf ' + l.shelf : 'No shelf'}</h2> : null}
            <AuditLine auditId={a.id} l={l} onSaved={(r) => onSaved(l, r)} />
          </div>
        );
      })}
      {!shown.length ? <Empty>{tab === 'todo' && !words.length ? 'Everything is counted.' : tab === 'diff' && !words.length ? 'No differences so far.' : 'Nothing matches.'}</Empty> : null}

      {can('store_manager') ? <Btn big block kind="primary" onClick={() => { setRefused(''); setClosing(true); }}>Adjust all differences and close the audit</Btn> : null}
      {refused && !closing ? <div className="alert bad">{refused}</div> : null}

      {closing ? (
        <Sheet title="Close the audit" onClose={() => setClosing(false)}
          foot={<Btn big block kind="primary" busy={act.busy} onClick={close}>Adjust and close</Btn>}>
          <div><b>{plural(counted, 'item')} counted, {plural(diffs, 'difference')} will be adjusted.</b> This cannot be undone.</div>
          <div className="mute small">The stock in the app is changed to what you counted, and the report is kept for good.</div>
          {left.length ? <div className="alert warn">{plural(left.length, 'item is', 'items are')} not counted yet, starting with {left[0].name}. Every item has to be counted first.</div> : null}
          {refused ? <div className="alert bad">{refused}</div> : null}
        </Sheet>
      ) : null}
    </Page>
  );
}

function AuditLine(p: { auditId: number; l: any; onSaved: (r: { app_qty: number; counted: number; diff: number }) => void }) {
  const l = p.l;
  const [v, setV] = useState(l.counted === null ? '' : num(l.counted));
  const act = useAct();
  const isSaved = v !== '' && l.counted !== null && Number(v) === l.counted;
  const save = (value: string) => {
    if (value === '' || (l.counted !== null && Number(value) === l.counted)) return;
    act.run(async () => {
      const r = await api.post<{ line: { app_qty: number; counted: number; diff: number } }>(`/audits/${p.auditId}/count`, { kind: l.kind, ref_id: l.ref_id, counted: value });
      p.onSaved(r.line);
    });
  };
  return (
    <div className="line">
      <div className="line-h">
        <div>
          <div className="line-n">{l.name}</div>
          <div className="mute small">{[l.no, l.slang, l.kind === 'scrap' ? 'Scrap yard' : l.shelf ? 'Shelf ' + l.shelf : 'No shelf'].filter(Boolean).join(' · ')}</div>
        </div>
        <div className="row-r">
          <span className="mute small">App stock</span>
          <span className="stockfig">{num(l.app_now)} <small>{l.unit}</small></span>
        </div>
      </div>
      <div className="fld">
        <span className="fld-l">Actual count</span>
        <div onBlur={() => save(v)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLElement).blur(); }}>
          <Qty value={v} onChange={setV} unit={l.unit} decimals={l.decimals} placeholder="Count" />
        </div>
      </div>
      <div className="line-h" style={{ alignItems: 'center' }}>
        <div className="small">
          {act.busy ? <span className="mute">Saving…</span>
            : v !== '' && !isSaved ? <span className="mute">Not saved yet</span>
            : l.counted !== null ? <Diff diff={l.diff} unit={l.unit} />
            : <span className="mute">Not counted</span>}
        </div>
        {!isSaved ? <Btn small kind="ghost" busy={act.busy} onClick={() => { const same = num(l.app_now); setV(same); save(same); }}>Same as app</Btn> : null}
      </div>
      {l.counted !== null && l.app_qty !== l.app_now ? (
        <div className="alert warn small">The app stock was {num(l.app_qty)} {l.unit} when you counted and is {num(l.app_now)} now. Count this item again.</div>
      ) : null}
    </div>
  );
}

const HANDLED: Record<string, string> = { issue: 'issue', return: 'return', receipt: 'receipt', manual: 'correction by hand' };

function AuditReport(p: { audit: any }) {
  const a = p.audit, r = a.report;
  const [tab, setTab] = useState<'diff' | 'all'>('diff');
  if (!r) return <Page title={a.code} back><Empty>The report for this audit is missing.</Empty></Page>;
  const lines: any[] = (r.lines || []).filter((l: any) => tab === 'all' || l.diff !== 0);
  return (
    <Page title={r.code} sub="Audit report" back action={<span className="noprint"><Btn small kind="primary" onClick={() => window.print()}>Print</Btn></span>}>
      <Card title={'Audit ' + r.code}>
        <KV k="Period">{day(r.period_from)} – {day(r.period_to)}</KV>
        <KV k="Closed">{when(r.closed_at)} by {r.closed_by}</KV>
        <KV k="Items counted">{r.totals.items}</KV>
        <KV k="Differences adjusted">{r.totals.differences}</KV>
        <KV k="Short">{r.totals.short ? <span className="neg">{r.totals.short}</span> : 0}</KV>
        <KV k="Over">{r.totals.over ? <span className="pos">{r.totals.over}</span> : 0}</KV>
      </Card>

      <Card title="Store people in this period">
        <div className="list">
          {(r.store_people || []).map((s: any) => (
            <Row key={s.name} title={s.name} sub={<>{day(s.first_at)} – {day(s.last_at)}</>} right={<span>{plural(s.movements, 'movement')}</span>} />
          ))}
          {!(r.store_people || []).length ? <Empty>Nobody issued or received stock in this period.</Empty> : null}
        </div>
      </Card>

      <div className="noprint"><Tabs value={tab} onChange={setTab} options={[['diff', 'Differences only'], ['all', 'Everything']]} /></div>
      <Card title={tab === 'diff' ? 'Differences' : 'Every item'}>
        <div className="scrollx">
          <table className="tbl">
            <thead><tr><th>Item</th><th className="n">App stock</th><th className="n">Actual count</th><th className="n">Difference</th></tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    <b>{l.name}</b>
                    <div className="mute small">{[l.no, l.kind === 'scrap' ? 'Scrap yard' : l.shelf ? 'Shelf ' + l.shelf : '', l.unit].filter(Boolean).join(' · ')}</div>
                    {(l.handled || []).length ? (
                      <div className="small" style={{ marginTop: 4 }}>
                        <span className="mute">Handled by:</span>
                        {l.handled.map((h: any, j: number) => (
                          <div key={j}>{h.by} — {HANDLED[h.kind] || h.kind} ×{h.times} ({signed(h.qty)}), {day(h.first_at)} – {day(h.last_at)}</div>
                        ))}
                      </div>
                    ) : null}
                  </td>
                  <td className="n">{num(l.app)}</td>
                  <td className="n">{num(l.actual)}</td>
                  <td className="n">{l.diff ? <span className={l.diff > 0 ? 'pos' : 'neg'}>{signed(l.diff)}</span> : '0'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!lines.length ? <Empty>{tab === 'diff' ? 'Everything matched. Nothing was adjusted.' : 'Nothing was counted.'}</Empty> : null}
      </Card>
    </Page>
  );
}

/* --------------------------------------------------------- spot checks -- */
export function SpotChecks() {
  const can = useCan();
  const st = useLoad<{ checks: any[] }>('/spot');
  const act = useAct();
  const list = st.data?.checks || [];
  const start = () => act.run(async () => {
    const r = await api.post<{ check: { id: number; code: string } }>('/spot/now', {});
    toast(r.check.code + ' started');
    go('#/spot/' + r.check.id);
  });
  return (
    <Page title="Spot checks" back="#/">
      <div className="alert">About once a week a few items are picked for a count. The store person is not told which.</div>
      {can('control') ? <Btn big block kind="primary" busy={act.busy} onClick={start}>Start a spot check now</Btn> : null}
      <Loading state={st} />
      <Card><div className="list">
        {list.map((k) => (
          <Row key={k.id} onClick={() => go('#/spot/' + k.id)} title={k.code}
            sub={<>Picked {when(k.picked_at)} · {plural(k.items, 'item')}{k.status === 'done' ? ' · ' + plural(k.differences, 'difference') + (k.done_by ? ' · counted by ' + k.done_by : '') : ''}</>}
            right={k.status === 'done' ? <Badge tone={k.differences ? 'bad' : 'ok'}>{k.differences ? plural(k.differences, 'difference') : 'Done'}</Badge> : <Badge tone="warn">To count</Badge>} />
        ))}
        {st.data && !list.length ? <Empty>No spot check has been picked yet.</Empty> : null}
      </div></Card>
    </Page>
  );
}

export function SpotView(p: { id: number }) {
  const st = useLoad<{ check: any }>('/spot/' + p.id);
  const [counts, setCounts] = useState<Record<number, string>>({});
  const act = useAct();
  const k = st.data?.check;
  if (!k) return <Page title="Spot check" back><Loading state={st} /></Page>;
  const lines: any[] = k.lines || [];
  const missing = lines.filter((l) => (counts[l.item_id] ?? '') === '').length;
  const submit = () => act.run(async () => {
    const r = await api.post<{ differences: number }>(`/spot/${p.id}/submit`, { counts });
    toast('Saved. ' + plural(r.differences, 'difference') + '.');
    st.reload();
  });
  const where = (l: any) => [l.item_no, l.slang, l.shelf ? 'Shelf ' + l.shelf : 'No shelf'].filter(Boolean).join(' · ');

  if (k.status !== 'done') {
    return (
      <Page title={k.code} sub={'Picked ' + when(k.picked_at)} back>
        <div className="alert">Go to the shelf and count each item. The app stock is not shown here on purpose.</div>
        {lines.map((l) => (
          <div className="line" key={l.item_id}>
            <div>
              <div className="line-n">{l.name}</div>
              <div className="mute small">{where(l)}</div>
            </div>
            <Field label="Count on the shelf">
              <Qty value={counts[l.item_id] ?? ''} onChange={(v) => setCounts((c) => ({ ...c, [l.item_id]: v }))} unit={l.unit} decimals={l.decimals} placeholder="Count" />
            </Field>
          </div>
        ))}
        <Btn big block kind="primary" busy={act.busy} disabled={!lines.length || missing > 0} onClick={submit}>Save the count</Btn>
        {missing ? <div className="mute small" style={{ textAlign: 'center' }}>{plural(missing, 'item')} still to count. Type 0 if there is none on the shelf.</div> : null}
      </Page>
    );
  }
  const diffs = lines.filter((l) => l.diff !== 0).length;
  return (
    <Page title={k.code} sub={'Counted ' + when(k.done_at) + (k.done_by ? ' by ' + k.done_by : '')} back>
      <div className={'alert ' + (diffs ? 'bad' : 'ok')}>{diffs ? plural(diffs, 'item differs', 'items differ') + ' from the app. This has been raised.' : 'Every item matched the app.'}</div>
      <Card title="Result">
        <div className="list">
          {lines.map((l) => (
            <Row key={l.item_id} title={l.name}
              sub={<>{where(l)}<br />App stock {num(l.app_qty)} {l.unit} · counted {num(l.counted)} {l.unit}</>}
              right={<Diff diff={l.diff} unit={l.unit} />} />
          ))}
        </div>
      </Card>
    </Page>
  );
}

/* --------------------------------------------------------------- scrap -- */
export function Scrap() {
  const can = useCan();
  const st = useLoad<{ scrap: any[] }>('/scrap');
  const sales = useLoad<{ sales: any[] }>('/scrap/sales');
  const [count, setCount] = useState<any>(null);
  const [opening, setOpening] = useState<any>(null);
  const [adding, setAdding] = useState(false);
  const list = st.data?.scrap || [];
  const manager = can('store_manager');
  return (
    <Page title="Scrap" back="#/">
      <div className="alert">Expected = opening + issued − returned − sold.</div>
      <Loading state={st} />
      {list.map((x) => (
        <Card key={x.id}>
          <div className="line-h">
            <div className="line-n" style={{ fontSize: 18 }}>{x.name}</div>
            {!x.active ? <Badge>Not in use</Badge> : null}
          </div>
          <div>
            <span className="mute small">Expected in the yard</span>
            <div className="fig" style={{ fontSize: 30, lineHeight: 1.15 }}>{num(x.expected)} <small className="mute" style={{ fontSize: 15 }}>{x.unit}</small></div>
          </div>
          <div className="small">
            {(x.items || []).length
              ? <>Comes from: {x.items.map((i: any) => i.name).join(', ')}</>
              : <span className="mute">No item is linked yet — link one on the item's page.</span>}
          </div>
          {manager ? (
            <div className="btnrow">
              <Btn big kind="dark" onClick={() => setCount(x)}>Count the yard</Btn>
              <Btn big kind="ghost" onClick={() => setOpening(x)}>Set opening quantity</Btn>
            </div>
          ) : null}
        </Card>
      ))}
      {st.data && !list.length ? <Empty>No scrap item yet. Add one, such as “Empty can”.</Empty> : null}
      {manager ? <Btn big block kind="primary" onClick={() => setAdding(true)}>Add a scrap item</Btn> : null}

      <Card title="Recent sales">
        <Loading state={sales} />
        <div className="list">
          {(sales.data?.sales || []).map((x) => (
            <Row key={x.code} title={<>{x.code} · {x.name}</>}
              sub={<>{x.buyer} · {num(x.qty)} {x.unit} × {money(x.rate)} · sold by {x.guard}, {when(x.at)}</>}
              right={<span className="stockfig">{money(x.total)}</span>} />
          ))}
          {sales.data && !sales.data.sales.length ? <Empty>No scrap has been sold yet.</Empty> : null}
        </div>
      </Card>

      {count ? <YardCount scrap={count} onClose={() => { setCount(null); st.reload(); }} /> : null}
      {opening ? <Opening scrap={opening} onClose={() => setOpening(null)} onDone={() => { setOpening(null); st.reload(); }} /> : null}
      {adding ? <AddScrap onClose={() => setAdding(false)} onDone={() => { setAdding(false); st.reload(); }} /> : null}
    </Page>
  );
}

function YardCount(p: { scrap: any; onClose: () => void }) {
  const x = p.scrap;
  const [qty, setQty] = useState('');
  const [result, setResult] = useState<{ expected: number; counted: number; diff: number } | null>(null);
  const act = useAct();
  const save = () => act.run(async () => {
    const r = await api.post<{ check: { expected: number; counted: number; diff: number } }>('/scrap/check', { scrap_item_id: x.id, counted: qty });
    setResult(r.check);
  });
  return (
    <Sheet title={'Count the yard: ' + x.name} onClose={p.onClose}
      foot={result ? <Btn big block kind="dark" onClick={p.onClose}>Done</Btn> : <Btn big block kind="primary" busy={act.busy} disabled={qty === ''} onClick={save}>Save the count</Btn>}>
      {result ? (
        result.diff === 0
          ? <div className="alert ok"><b>It matches.</b> {num(result.counted)} {x.unit} counted, {num(result.expected)} expected.</div>
          : <div className="alert bad"><b>{num(Math.abs(result.diff))} {x.unit} {result.diff < 0 ? 'short' : 'over'} — this has been raised.</b> {num(result.counted)} counted, {num(result.expected)} expected. It is put right at the monthly audit.</div>
      ) : (
        <>
          <div className="alert">Expected in the yard: <b>{num(x.expected)} {x.unit}</b>. Count what is really there.</div>
          <Field label="Counted in the yard"><Qty value={qty} onChange={setQty} unit={x.unit} decimals autoFocus placeholder="Count" /></Field>
        </>
      )}
    </Sheet>
  );
}

function Opening(p: { scrap: any; onClose: () => void; onDone: () => void }) {
  const x = p.scrap;
  const [qty, setQty] = useState('');
  const [refused, setRefused] = useState('');
  const act = useAct();
  const save = () => act.run(async () => {
    setRefused('');
    try { await api.post(`/scrap/${x.id}/opening`, { qty }); }
    catch (e: any) { if (e && e.message !== 'leaving') setRefused(String(e.message || e)); throw e; }
  }, 'Opening quantity saved').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title={'Opening quantity: ' + x.name} onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!(Number(qty) > 0)} onClick={save}>Save the opening quantity</Btn>}>
      <div className="alert">What is in the yard today, before counting starts. It can be set only once; after that a difference is corrected by a count.</div>
      <Field label="In the yard now"><Qty value={qty} onChange={setQty} unit={x.unit} decimals autoFocus /></Field>
      {refused ? <div className="alert bad">{refused}</div> : null}
    </Sheet>
  );
}

function AddScrap(p: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [unit, setUnit] = useState('');
  const [opening, setOpening] = useState('');
  const act = useAct();
  const save = () => act.run(() => api.post('/scrap', { name: name.trim(), unit: unit.trim(), opening: Number(opening) > 0 ? opening : undefined }), 'Scrap item added').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title="Add a scrap item" onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!name.trim()} onClick={save}>Add the scrap item</Btn>}>
      <Field label="Name"><input className="inp" placeholder="e.g. Empty can" value={name} onChange={(e) => setName(e.target.value)} autoFocus /></Field>
      <Field label="Counted in" hint="Leave empty for pieces (pcs)."><input className="inp" placeholder="pcs" value={unit} onChange={(e) => setUnit(e.target.value)} /></Field>
      <Field label="In the yard now (optional)" hint="The opening quantity. It can be set only once."><Qty value={opening} onChange={setOpening} unit={unit.trim() || 'pcs'} decimals /></Field>
    </Sheet>
  );
}
