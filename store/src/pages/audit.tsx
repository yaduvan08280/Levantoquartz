/* Counting: the monthly audit and its report, the weekly spot check of a
   few items, and scrap (what should be in the yard, and what was sold). */
import { useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, when, day, num, money } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, Qty, Tabs, KV, ItemSearch, UNITS,
  useLoad, useAct, useCan, go, toast
} from '../ui';
import { Grid, useWide } from '../grid';

/** A date as a number, for sorting a column by it. */
const ms = (x: unknown): number | null => (x ? new Date(x as string).getTime() : null);
const dash = <span className="mute">-</span>;
/** The words for an empty list: plain inside a grid, in the usual box on a phone. */
function None(p: { children: string }) { return useWide() ? <>{p.children}</> : <Empty>{p.children}</Empty>; }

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
      <Card>
        {st.data ? (
          <Grid rows={list} rowKey={(a) => a.id} noun="audits" onOpen={(a) => go('#/audit/' + a.id)} empty={<None>No audit has opened yet.</None>}
            cols={[
              { head: 'Audit', val: (a) => a.code, cell: (a) => <span className="code">{a.code}</span>, nowrap: true },
              { head: 'From', val: (a) => ms(a.period_from), cell: (a) => day(a.period_from), nowrap: true },
              { head: 'To', val: (a) => ms(a.period_to), cell: (a) => day(a.period_to), nowrap: true },
              { head: 'Counted', num: true, val: (a) => Number(a.counted) || 0, cell: (a) => a.counted },
              { head: 'Differences', num: true, val: (a) => Number(a.differences) || 0, cell: (a) => (a.differences ? <span className="fig">{a.differences}</span> : 0) },
              { head: 'Closed by', val: (a) => a.finalised_by, cell: (a) => a.finalised_by || dash },
              { head: 'Status', val: (a) => (a.status === 'open' ? 'Open' : 'Closed'), cell: (a) => (a.status === 'open' ? <Badge tone="warn">Open</Badge> : <Badge tone="ok">Closed</Badge>), nowrap: true }
            ]}
            phone={(a) => (
              <Row onClick={() => go('#/audit/' + a.id)} title={a.code}
                sub={<>{day(a.period_from)} – {day(a.period_to)} · {a.counted} counted · {plural(a.differences, 'difference')}{a.finalised_by ? ' · closed by ' + a.finalised_by : ''}</>}
                right={a.status === 'open' ? <Badge tone="warn">Open</Badge> : <Badge tone="ok">Closed</Badge>} />
            )} />
        ) : null}
      </Card>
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
/** Where a counted line is kept: its shelf, or the scrap yard. */
const place = (l: any): string => (l.kind === 'scrap' ? 'Scrap yard' : l.shelf ? 'Shelf ' + l.shelf : 'No shelf');
/** The app stock moved after the line was counted: it has to be counted again. */
const stale = (l: any): boolean => l.counted !== null && l.app_qty !== l.app_now;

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
  const wide = useWide();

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

      {wide ? (shown.length ? (
        <Grid rows={shown} rowKey={lineKey} noun="items"
          tone={(l) => (l.counted === null ? undefined : stale(l) ? 'warn' : l.diff !== 0 ? 'red' : 'green')}
          cols={[
            { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 180 },
            { head: 'Item no.', val: (l) => l.no, cell: (l) => (l.no ? <span className="code">{l.no}</span> : dash), nowrap: true },
            { head: 'Called', val: (l) => l.slang, cell: (l) => l.slang || dash },
            { head: 'Shelf', val: place, cell: place, nowrap: true },
            { head: 'App stock', num: true, val: (l) => Number(l.app_now) || 0, cell: (l) => <><span className="fig">{num(l.app_now)}</span> <span className="mute">{l.unit}</span></> },
            { head: 'Difference', val: (l) => (l.counted === null ? null : Number(l.diff) || 0), w: 130, cell: (l) => (l.counted === null
              ? <span className="mute">Not counted</span>
              : <><Diff diff={l.diff} unit={l.unit} />{stale(l) ? <small>The app stock was {num(l.app_qty)} {l.unit} when you counted and is {num(l.app_now)} now. Count this item again.</small> : null}</>) },
            { head: 'Actual count', num: true, cell: (l) => <AuditBox auditId={a.id} l={l} onSaved={(r) => onSaved(l, r)} /> }
          ]} />
      ) : null) : shown.map((l) => {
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

interface CountProps { auditId: number; l: any; onSaved: (r: { app_qty: number; counted: number; diff: number }) => void }

/** What is typed as the count of one line, and saving it. The card on a phone and the box in the grid both work from this. */
function useCount(p: CountProps) {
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
  return { v, setV, act, isSaved, save };
}

/** The count of one line in the grid: the box at the right, "Same as app" beside it. */
function AuditBox(p: CountProps) {
  const l = p.l;
  const { v, setV, act, isSaved, save } = useCount(p);
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
      {act.busy ? <span className="mute small">Saving…</span> : v !== '' && !isSaved ? <span className="mute small">Not saved yet</span> : null}
      {!isSaved ? <Btn small kind="ghost" busy={act.busy} onClick={() => { const same = num(l.app_now); setV(same); save(same); }}>Same as app</Btn> : null}
      <div onBlur={() => save(v)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLElement).blur(); }}>
        <Qty value={v} onChange={setV} unit={l.unit} decimals={l.decimals} placeholder="Count" />
      </div>
    </div>
  );
}

function AuditLine(p: CountProps) {
  const l = p.l;
  const { v, setV, act, isSaved, save } = useCount(p);
  return (
    <div className="line">
      <div className="line-h">
        <div>
          <div className="line-n">{l.name}</div>
          <div className="mute small">{[l.no, l.slang, place(l)].filter(Boolean).join(' · ')}</div>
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
      {stale(l) ? (
        <div className="alert warn small">The app stock was {num(l.app_qty)} {l.unit} when you counted and is {num(l.app_now)} now. Count this item again.</div>
      ) : null}
    </div>
  );
}

const HANDLED: Record<string, string> = { issue: 'issue', return: 'return', receipt: 'receipt', manual: 'correction by hand' };

function AuditReport(p: { audit: any }) {
  const a = p.audit, r = a.report;
  const [tab, setTab] = useState<'diff' | 'all'>('diff');
  const wide = useWide();
  /* On paper the report stays the plain table it always was: a grid as wide as the screen would be cut off at the edge of the sheet. */
  const [paper, setPaper] = useState(false);
  useEffect(() => {
    const on = () => flushSync(() => setPaper(true)), off = () => setPaper(false);
    window.addEventListener('beforeprint', on);
    window.addEventListener('afterprint', off);
    return () => { window.removeEventListener('beforeprint', on); window.removeEventListener('afterprint', off); };
  }, []);
  if (!r) return <Page title={a.code} back><Empty>The report for this audit is missing.</Empty></Page>;
  const lines: any[] = (r.lines || []).filter((l: any) => tab === 'all' || l.diff !== 0);
  const at = new Map<any, number>(lines.map((l, i) => [l, i]));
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
        <Grid<any> rows={r.store_people || []} rowKey={(s) => s.name} empty={<None>Nobody issued or received stock in this period.</None>}
          cols={[
            { head: 'Name', val: (s) => s.name, cell: (s) => <b>{s.name}</b>, w: 180 },
            { head: 'From', val: (s) => ms(s.first_at), cell: (s) => day(s.first_at), nowrap: true },
            { head: 'To', val: (s) => ms(s.last_at), cell: (s) => day(s.last_at), nowrap: true },
            { head: 'Movements', num: true, val: (s) => Number(s.movements) || 0, cell: (s) => <span className="fig">{s.movements}</span> }
          ]}
          phone={(s) => <Row title={s.name} sub={<>{day(s.first_at)} – {day(s.last_at)}</>} right={<span>{plural(s.movements, 'movement')}</span>} />} />
      </Card>

      <div className="noprint"><Tabs value={tab} onChange={setTab} options={[['diff', 'Differences only'], ['all', 'Everything']]} /></div>
      <Card title={tab === 'diff' ? 'Differences' : 'Every item'}>
        {wide && !paper ? (lines.length ? (
          <Grid rows={lines} rowKey={(l) => at.get(l) ?? 0}
            cols={[
              { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
              { head: 'Item no.', val: (l) => l.no, cell: (l) => (l.no ? <span className="code">{l.no}</span> : dash), nowrap: true },
              { head: 'Shelf', val: (l) => (l.kind === 'scrap' ? 'Scrap yard' : l.shelf), cell: (l) => (l.kind === 'scrap' ? 'Scrap yard' : l.shelf ? 'Shelf ' + l.shelf : dash), nowrap: true },
              { head: 'Unit', val: (l) => l.unit, cell: (l) => l.unit || dash },
              { head: 'Handled by', w: 240, cell: (l) => ((l.handled || []).length
                ? l.handled.map((h: any, j: number) => <div key={j}>{h.by} — {HANDLED[h.kind] || h.kind} ×{h.times} ({signed(h.qty)}), {day(h.first_at)} – {day(h.last_at)}</div>)
                : dash) },
              { head: 'App stock', num: true, val: (l) => Number(l.app) || 0, cell: (l) => num(l.app) },
              { head: 'Actual count', num: true, val: (l) => Number(l.actual) || 0, cell: (l) => <span className="fig">{num(l.actual)}</span> },
              { head: 'Difference', num: true, val: (l) => Number(l.diff) || 0, cell: (l) => (l.diff ? <span className={'fig ' + (l.diff > 0 ? 'pos' : 'neg')}>{signed(l.diff)}</span> : '0') }
            ]} />
        ) : null) : (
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
        )}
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
      <Card>
        {st.data ? (
          <Grid rows={list} rowKey={(k) => k.id} noun="spot checks" onOpen={(k) => go('#/spot/' + k.id)} empty={<None>No spot check has been picked yet.</None>}
            cols={[
              { head: 'Spot check', val: (k) => k.code, cell: (k) => <span className="code">{k.code}</span>, nowrap: true },
              { head: 'Picked', val: (k) => ms(k.picked_at), cell: (k) => when(k.picked_at), nowrap: true },
              { head: 'Counted by', val: (k) => (k.status === 'done' ? k.done_by : ''), cell: (k) => (k.status === 'done' && k.done_by ? k.done_by : dash) },
              { head: 'Items', num: true, val: (k) => Number(k.items) || 0, cell: (k) => k.items },
              { head: 'Differences', num: true, val: (k) => (k.status === 'done' ? Number(k.differences) || 0 : null), cell: (k) => (k.status !== 'done' ? dash : k.differences ? <span className="fig">{k.differences}</span> : 0) },
              { head: 'Status', val: (k) => (k.status !== 'done' ? 'To count' : k.differences ? 'Differs' : 'Done'), nowrap: true,
                cell: (k) => (k.status === 'done' ? <Badge tone={k.differences ? 'bad' : 'ok'}>{k.differences ? plural(k.differences, 'difference') : 'Done'}</Badge> : <Badge tone="warn">To count</Badge>) }
            ]}
            phone={(k) => (
              <Row onClick={() => go('#/spot/' + k.id)} title={k.code}
                sub={<>Picked {when(k.picked_at)} · {plural(k.items, 'item')}{k.status === 'done' ? ' · ' + plural(k.differences, 'difference') + (k.done_by ? ' · counted by ' + k.done_by : '') : ''}</>}
                right={k.status === 'done' ? <Badge tone={k.differences ? 'bad' : 'ok'}>{k.differences ? plural(k.differences, 'difference') : 'Done'}</Badge> : <Badge tone="warn">To count</Badge>} />
            )} />
        ) : null}
      </Card>
    </Page>
  );
}

export function SpotView(p: { id: number }) {
  const st = useLoad<{ check: any }>('/spot/' + p.id);
  const [counts, setCounts] = useState<Record<number, string>>({});
  const act = useAct();
  const wide = useWide();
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
        {wide ? (lines.length ? (
          <Grid rows={lines} rowKey={(l) => l.item_id}
            cols={[
              { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 200 },
              { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
              { head: 'Called', val: (l) => l.slang, cell: (l) => l.slang || dash },
              { head: 'Shelf', val: (l) => l.shelf, cell: (l) => (l.shelf ? 'Shelf ' + l.shelf : 'No shelf'), nowrap: true },
              { head: 'Count on the shelf', num: true, cell: (l) => <Qty value={counts[l.item_id] ?? ''} onChange={(v) => setCounts((c) => ({ ...c, [l.item_id]: v }))} unit={l.unit} decimals={l.decimals} placeholder="Count" /> }
            ]} />
        ) : null) : lines.map((l) => (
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
        <Grid rows={lines} rowKey={(l) => l.item_id} tone={(l) => (l.diff !== 0 ? 'red' : undefined)}
          cols={[
            { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 200 },
            { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
            { head: 'Called', val: (l) => l.slang, cell: (l) => l.slang || dash },
            { head: 'Shelf', val: (l) => l.shelf, cell: (l) => (l.shelf ? 'Shelf ' + l.shelf : 'No shelf'), nowrap: true },
            { head: 'App stock', num: true, val: (l) => Number(l.app_qty) || 0, cell: (l) => <>{num(l.app_qty)} <span className="mute">{l.unit}</span></> },
            { head: 'Counted', num: true, val: (l) => Number(l.counted) || 0, cell: (l) => <><span className="fig">{num(l.counted)}</span> <span className="mute">{l.unit}</span></> },
            { head: 'Difference', num: true, val: (l) => Number(l.diff) || 0, cell: (l) => <Diff diff={l.diff} unit={l.unit} /> }
          ]}
          phone={(l) => (
            <Row title={l.name}
              sub={<>{where(l)}<br />App stock {num(l.app_qty)} {l.unit} · counted {num(l.counted)} {l.unit}</>}
              right={<Diff diff={l.diff} unit={l.unit} />} />
          )} />
      </Card>
    </Page>
  );
}

/* --------------------------------------------------------------- scrap -- */
/** The stock items that leave a scrap item, each with its measure: every so many of the item given out leaves so many
    of the scrap. Whoever may set this links another item by typing its name, changes a measure in its two boxes, and
    unlinks with the cross. */
function ComesFrom(p: { x: any; onDone: () => void }) {
  const can = useCan();
  const [text, setText] = useState('');
  const act = useAct();
  const items: any[] = p.x.items || [];
  const edits = can('control') && p.x.active;
  const link = (itemId: number, name: string, on: boolean) => act.run(async () => {
    await api.post('/items/' + itemId, { scrap_item_id: on ? p.x.id : null });
    setText(''); p.onDone();
  }, on ? name + ' now leaves ' + p.x.name + '. Set how much, if it is not one for one.' : name + ' no longer leaves ' + p.x.name);
  return (
    <div className="comes">
      {items.map((i) => <Measure key={i.id} i={i} scrap={p.x} edits={edits} onDone={p.onDone} onUnlink={() => link(i.id, i.name, false)} />)}
      {!items.length ? <span className="mute">No stock item is linked yet{edits ? '.' : '. It is linked by an administrator.'}</span> : null}
      {edits ? <ItemSearch text={text} onText={setText} exclude={items.map((i) => i.id)} placeholder="Link a stock item: name or number" onPick={(it) => link(it.id, it.name, true)} /> : null}
    </div>
  );
}
/** One linked item: "every [200] litre leaves [1] pcs". */
function Measure(p: { i: any; scrap: any; edits: boolean; onDone: () => void; onUnlink: () => void }) {
  const i = p.i;
  const [per, setPer] = useState(num(i.per));
  const [out, setOut] = useState(num(i.out));
  const act = useAct();
  const changed = Number(per) !== Number(i.per) || Number(out) !== Number(i.out);
  const ok = Number(per) > 0 && Number(out) > 0;
  const save = () => act.run(async () => { await api.post('/items/' + i.id, { scrap_per: per, scrap_out: out }); p.onDone(); },
    'From now on, every ' + per + ' ' + i.unit + ' of ' + i.name + ' leaves ' + out + ' ' + p.scrap.unit + ' of ' + p.scrap.name);
  return (
    <div className="measure">
      <span className="measure-n"><b>{i.name}</b> <span className="mute">{i.item_no}</span></span>
      {p.edits ? (
        <span className="measure-f" onKeyDown={(e) => { if (e.key === 'Enter' && changed && ok) { e.preventDefault(); save(); } }}>
          every <Qty value={per} onChange={setPer} unit={i.unit} decimals />
          leaves <Qty value={out} onChange={setOut} unit={p.scrap.unit} decimals />
          {changed ? <Btn small kind="primary" busy={act.busy} disabled={!ok} onClick={save}>Save</Btn> : null}
          <button type="button" className="measure-x" aria-label={'Unlink ' + i.name} title="Unlink" onClick={p.onUnlink}>×</button>
        </span>
      ) : <span className="mute">every {num(i.per)} {i.unit} leaves {num(i.out)} {p.scrap.unit}</span>}
    </div>
  );
}

export function Scrap() {
  const can = useCan();
  const st = useLoad<{ scrap: any[] }>('/scrap');
  const sales = useLoad<{ sales: any[] }>('/scrap/sales');
  const [count, setCount] = useState<any>(null);
  const [opening, setOpening] = useState<any>(null);
  const [adding, setAdding] = useState(false);
  const list = st.data?.scrap || [];
  const manager = can('store_manager');
  const wide = useWide();
  return (
    <Page title="Scrap" back="#/">
      <div className="alert">Scrap is worked out from the store's stock. Each scrap item is linked to the stock items that leave it; every time one of those is given out on an indent, that much scrap is expected in the yard. You choose the measure for each item, such as every 200 litre leaves 1 drum. Expected = opening + what the items given out left − returned − sold.</div>
      <Loading state={st} />
      {wide ? (st.data ? (
        <Grid rows={list} rowKey={(x) => x.id} noun="scrap items" tone={(x) => (!x.active ? 'dim' : undefined)} empty="No scrap item yet. Add one, such as “Empty can”."
          cols={[
            { head: 'Scrap item', val: (x) => x.name, cell: (x) => <b>{x.name}</b>, w: 170 },
            { head: 'Comes from (stock item, and how much scrap it leaves)', w: 380, cell: (x) => <ComesFrom x={x} onDone={st.reload} /> },
            { head: 'Status', val: (x) => (x.active ? '' : 'Not in use'), cell: (x) => (!x.active ? <Badge>Not in use</Badge> : dash), nowrap: true },
            { head: 'Expected in the yard', num: true, val: (x) => Number(x.expected) || 0, cell: (x) => <><span className="fig">{num(x.expected)}</span> <span className="mute">{x.unit}</span></> },
            { head: '', num: true, hide: !manager, cell: (x) => (
              <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                <Btn small kind="dark" onClick={() => setCount(x)}>Count the yard</Btn>
                <Btn small kind="ghost" onClick={() => setOpening(x)}>Set opening quantity</Btn>
              </span>
            ) }
          ]} />
      ) : null) : list.map((x) => (
        <Card key={x.id}>
          <div className="line-h">
            <div className="line-n" style={{ fontSize: 18 }}>{x.name}</div>
            {!x.active ? <Badge>Not in use</Badge> : null}
          </div>
          <div>
            <span className="mute small">Expected in the yard</span>
            <div className="fig" style={{ fontSize: 30, lineHeight: 1.15 }}>{num(x.expected)} <small className="mute" style={{ fontSize: 15 }}>{x.unit}</small></div>
          </div>
          <div className="small"><span className="mute">Comes from</span><ComesFrom x={x} onDone={st.reload} /></div>
          {manager ? (
            <div className="btnrow">
              <Btn big kind="dark" onClick={() => setCount(x)}>Count the yard</Btn>
              <Btn big kind="ghost" onClick={() => setOpening(x)}>Set opening quantity</Btn>
            </div>
          ) : null}
        </Card>
      ))}
      {!wide && st.data && !list.length ? <Empty>No scrap item yet. Add one, such as “Empty can”.</Empty> : null}
      {manager ? <Btn big block kind="primary" onClick={() => setAdding(true)}>Add a scrap item</Btn> : null}

      <Card title="Recent sales">
        <Loading state={sales} />
        {sales.data ? (
          <Grid rows={sales.data.sales} rowKey={(x) => x.code} empty={<None>No scrap has been sold yet.</None>}
            cols={[
              { head: 'Sale', val: (x) => x.code, cell: (x) => <span className="code">{x.code}</span>, nowrap: true },
              { head: 'Scrap', val: (x) => x.name, cell: (x) => <b>{x.name}</b>, w: 150 },
              { head: 'Buyer', val: (x) => x.buyer, cell: (x) => x.buyer, w: 140 },
              { head: 'Sold by', val: (x) => x.guard, cell: (x) => x.guard || dash },
              { head: 'Sold', val: (x) => ms(x.at), cell: (x) => when(x.at), nowrap: true },
              { head: 'Quantity', num: true, val: (x) => Number(x.qty) || 0, cell: (x) => <>{num(x.qty)} <span className="mute">{x.unit}</span></> },
              { head: 'Rate', num: true, val: (x) => Number(x.rate) || 0, cell: (x) => money(x.rate) },
              { head: 'Total', num: true, val: (x) => Number(x.total) || 0, cell: (x) => <span className="fig">{money(x.total)}</span> }
            ]}
            phone={(x) => (
              <Row title={<>{x.code} · {x.name}</>}
                sub={<>{x.buyer} · {num(x.qty)} {x.unit} × {money(x.rate)} · sold by {x.guard}, {when(x.at)}</>}
                right={<span className="stockfig">{money(x.total)}</span>} />
            )} />
        ) : null}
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
  const [unit, setUnit] = useState('pcs');
  const [opening, setOpening] = useState('');
  const act = useAct();
  const save = () => act.run(() => api.post('/scrap', { name: name.trim(), unit: unit.trim(), opening: Number(opening) > 0 ? opening : undefined }), 'Scrap item added').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title="Add a scrap item" onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!name.trim()} onClick={save}>Add the scrap item</Btn>}>
      <Field label="Name"><input className="inp" placeholder="e.g. Empty can" value={name} onChange={(e) => setName(e.target.value)} autoFocus /></Field>
      <Field label="Counted in" hint="What the scrap is counted and sold in.">
        <select className="inp" value={unit} onChange={(e) => setUnit(e.target.value)}>
          {UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
        </select>
      </Field>
      <Field label="In the yard now (optional)" hint="The opening quantity. It can be set only once."><Qty value={opening} onChange={setOpening} unit={unit.trim() || 'pcs'} decimals /></Field>
    </Sheet>
  );
}
