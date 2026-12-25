/* Everything in one place: the overview, flags and their history, the log,
   the gate register, who holds which role, and the settings. */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { api, when, day, num } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, ReasonSheet, Tabs, KV,
  useLoad, useAct, useSession, go, query, toast, statusTone, statusWord
} from '../ui';

/* Cards sit side by side where the screen is wide enough, one under the other on a phone. */
const GRID: CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,320px),1fr))', gap: 12, alignItems: 'start' };
const INNER: CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,250px),1fr))', gap: 10, alignItems: 'start' };
const WRAP: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' };
const BULLETS: CSSProperties = { margin: 0, paddingLeft: 22, lineHeight: 1.6 };

const KIND_ORDER = ['gate_mismatch', 'receipt_no_gate', 'gate_no_receipt', 'price_up', 'usage', 'invoice_missing', 'unconfirmed', 'dispute', 'scrap', 'spot_check', 'override', 'stock_check', 'log_chain'];
const byKind = (a: string, b: string) => {
  const x = KIND_ORDER.indexOf(a), y = KIND_ORDER.indexOf(b);
  return (x < 0 ? 99 : x) - (y < 0 ? 99 : y) || a.localeCompare(b);
};

/* ------------------------------------------------------------- words -- */
/** "received_by" or "indent.line.change" as words: "Received by", "Indent line change". */
const words = (k: unknown): string => { const s = String(k ?? '').replace(/[._]+/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const isObj = (v: unknown): boolean => !!v && typeof v === 'object';
const filled = (v: unknown): boolean => v !== null && v !== undefined && v !== '';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
function plain(v: any): string {
  if (!filled(v)) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return num(v);
  if (typeof v === 'string') return ISO.test(v) ? when(v) : v;
  return compact(v);
}
/** A stored value on one line: "status: open, qty: 4" instead of braces and quotes. */
function compact(v: any): string {
  if (!isObj(v)) return plain(v);
  if (Array.isArray(v)) return v.length ? v.map((x) => (isObj(x) ? '(' + compact(x) + ')' : plain(x))).join(', ') : 'none';
  return Object.keys(v).filter((k) => filled(v[k]))
    .map((k) => words(k).toLowerCase() + ': ' + (isObj(v[k]) && !Array.isArray(v[k]) ? '(' + compact(v[k]) + ')' : compact(v[k]))).join(', ');
}
const signed = (n: number): string => (n > 0 ? '+' : '') + num(n);
const plural = (n: number, one: string, many: string): string => n + ' ' + (n === 1 ? one : many);

/* One line of the log: when, who, what, what changed, and the note. */
function Entry(p: { e: any }) {
  const e = p.e, was = compact(e.old_val), now = compact(e.new_val);
  return (
    <div className="line">
      <div className="line-h">
        <div className="line-n">{words(e.action)}</div>
        <span className="mute small" style={{ whiteSpace: 'nowrap' }}>{when(e.at)}</span>
      </div>
      <div className="mute small">{e.actor === 'system' ? 'Automatic' : e.actor}{e.ref ? ' · ' + e.ref : ''}</div>
      {was || now ? (
        <div className="small" style={{ overflowWrap: 'anywhere' }}>
          {was ? <><span className="mute">{was}</span> → </> : null}{now || 'removed'}
        </div>
      ) : null}
      {e.note ? <div className="small" style={{ overflowWrap: 'anywhere' }}>Note: {e.note}</div> : null}
    </div>
  );
}

/* ----------------------------------------------------------- overview -- */
/** A card with a short list: the first rows, then a way to the rest. */
function Block(p: { title: string; rows: any[]; none: string; all?: string; render: (r: any) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const shown = open ? p.rows : p.rows.slice(0, 8);
  return (
    <Card title={<>{p.title}{p.rows.length ? ' · ' + p.rows.length : ''}</>}>
      {p.rows.length ? <div className="list">{shown.map(p.render)}</div> : <span className="mute">{p.none}</span>}
      {p.all && p.rows.length ? <button className="link" style={{ alignSelf: 'flex-start' }} onClick={() => go(p.all!)}>See all</button>
        : p.rows.length > 8 ? <button className="link" style={{ alignSelf: 'flex-start' }} onClick={() => setOpen(!open)}>{open ? 'Show fewer' : 'Show all ' + p.rows.length}</button> : null}
    </Card>
  );
}

export function Overview() {
  const s = useSession();
  const st = useLoad<any>('/control/dashboard', [s.unread]);
  const reload = st.reload;
  useEffect(() => { const id = setInterval(reload, 60000); return () => clearInterval(id); }, [reload]);
  const d = st.data;
  const labels: Record<string, string> = (d && d.labels) || {};
  const counts: { kind: string; n: number }[] = d ? [...d.flagCounts].sort((a: any, b: any) => byKind(a.kind, b.kind)) : [];
  const today = new Date().setHours(0, 0, 0, 0);
  return (
    <Page title="Overview" back="#/" action={<Btn small kind="ghost" disabled={st.loading} onClick={reload}>Refresh</Btn>}>
      <Loading state={st} />
      {d ? (
        <>
          {counts.length ? (
            <div className="tiles">
              {counts.map((c) => (
                <button key={c.kind} className="tile" style={{ justifyContent: 'flex-end', paddingTop: 44 }} onClick={() => go('#/flags?kind=' + encodeURIComponent(c.kind))}>
                  <span className="count">{c.n}</span><b>{labels[c.kind] || words(c.kind)}</b>
                </button>
              ))}
            </div>
          ) : <Card tone="ok"><b>Nothing is flagged.</b></Card>}

          <div style={GRID}>
            <Block title="Open flags" rows={d.openFlags} none="No open flags." all="#/flags" render={(f) => (
              <Row key={f.id} onClick={() => go('#/flags/' + f.id)} title={f.title}
                sub={<>{labels[f.kind] || words(f.kind)} · {when(f.created_at)}</>} />
            )} />
            <Block title="Manual stock adjustments (30 days)" rows={d.adjustments} none="No stock was adjusted by hand." render={(m) => (
              <Row key={m.id} onClick={() => go('#/items/' + m.item_id)} title={m.name}
                sub={<>{m.item_no} · {m.by}, {when(m.at)}{m.reason ? ' · ' + m.reason : ''}</>}
                right={<>
                  <span className={'fig ' + (m.qty < 0 ? 'neg' : 'pos')}>{signed(m.qty)} <small className="mute">{m.unit}</small></span>
                  <span className="mute small">now {num(m.balance)}</span>
                </>} />
            )} />
            <Block title="Waiting for approval" rows={d.approvals} none="No order is waiting." all="#/orders" render={(o) => (
              <Row key={o.id} onClick={() => go('#/orders/' + o.id)} title={o.code} sub={<>{o.by} · {when(o.created_at)}</>}
                right={<Badge tone="info">{plural(o.quotations, 'quotation', 'quotations')}</Badge>} />
            )} />
            <Block title="Active breakdowns" rows={d.breakdowns} none="No breakdown is open." all="#/breakdowns" render={(b) => (
              <Row key={b.id} onClick={() => go('#/breakdowns/' + b.id)} title={<>{b.code} · {b.section}</>}
                sub={<>Reported by {b.reported_by}, {when(b.reported_at)}{b.attended_by ? ' · attended by ' + b.attended_by : ''}</>}
                right={<Badge tone={b.status === 'open' ? 'bad' : statusTone(b.status)}>{b.status === 'open' ? 'Not attended' : statusWord(b.status)}</Badge>} />
            )} />
            <Block title="Low stock" rows={d.low} none="Nothing is below its minimum." all="#/items" render={(i) => (
              <Row key={i.id} onClick={() => go('#/items/' + i.id)} title={i.name} sub={i.item_no}
                right={<>
                  <span className="fig neg">{num(i.available)} <small className="mute">{i.unit} available</small></span>
                  <span className="mute small">minimum {num(i.min_qty)}</span>
                </>} />
            )} />
            <Block title="Issues not confirmed" rows={d.unconfirmed} none="Every issue has been confirmed." render={(x) => (
              <Row key={x.id} onClick={() => go('#/indents/' + x.indent_id)} title={<>{x.code} · {num(x.qty)} {x.unit} {x.name}</>}
                sub={<>Raised by {x.raiser} · given by {x.issuer}, {when(x.issued_at)}</>} />
            )} />
            <Block title="Invoices missing" rows={d.invoices} none="No invoice is missing." all="#/invoices" render={(r) => {
              const late = r.invoice_expected && new Date(r.invoice_expected).getTime() < today;
              return (
                <Row key={r.id} title={r.code} sub={<>Order {r.order_code} · received by {r.received_by}</>}
                  right={<span className={late ? 'neg small' : 'mute small'}>{r.invoice_expected ? 'Expected ' + day(r.invoice_expected) : 'No date given'}</span>} />
              );
            }} />
            <Block title="At the gate, not received" rows={d.gates} none="Everything at the gate has been received." all="#/gate-register" render={(g) => (
              <Row key={g.id} onClick={() => go('#/gate-register')} title={g.code} sub={<>Guard {g.guard} · {when(g.at)}</>} />
            )} />
            <Block title="Audit reports" rows={d.audits} none="No audit yet." all="#/audit" render={(a) => (
              <Row key={a.id} onClick={() => go('#/audit/' + a.id)} title={a.code}
                sub={a.finalised_at ? <>{a.differences === null || a.differences === undefined ? '' : plural(a.differences, 'difference', 'differences') + ' · '}closed by {a.finalised_by || 'nobody'}, {when(a.finalised_at)}</> : 'Counting is still going on'}
                right={<Badge tone={statusTone(a.status)}>{statusWord(a.status)}</Badge>} />
            )} />
          </div>

          <div className="btnrow">
            <Btn kind="ghost" onClick={() => go('#/flags')}>Flags</Btn>
            <Btn kind="ghost" onClick={() => go('#/log')}>Log</Btn>
            <Btn kind="ghost" onClick={() => go('#/gate-register')}>Gate register</Btn>
            <Btn kind="ghost" onClick={() => go('#/people')}>People and roles</Btn>
            <Btn kind="ghost" onClick={() => go('#/settings')}>Settings</Btn>
          </div>
        </>
      ) : null}
    </Page>
  );
}

/* -------------------------------------------------------------- flags -- */
export function Flags() {
  const s = useSession();
  const [tab, setTab] = useState<'open' | 'all'>('open');
  const [kind, setKind] = useState(query().get('kind') || '');
  const ask = new URLSearchParams();
  if (tab === 'open') ask.set('open', '1');
  if (kind) ask.set('kind', kind);
  const st = useLoad<{ flags: any[]; labels: Record<string, string> }>('/control/flags' + (ask.toString() ? '?' + ask.toString() : ''), [s.unread]);
  const labels = st.data?.labels || {};
  const kinds = Object.keys(labels).sort(byKind);
  if (kind && !kinds.includes(kind)) kinds.push(kind);
  const list = st.data?.flags || [];
  return (
    <Page title="Flags" back>
      <Tabs value={tab} onChange={setTab} options={[['open', 'Open'], ['all', 'All']]} />
      <select className="inp" aria-label="Kind of flag" value={kind} onChange={(e) => setKind(e.target.value)}>
        <option value="">Every kind</option>
        {kinds.map((k) => <option key={k} value={k}>{labels[k] || words(k)}</option>)}
      </select>
      <Loading state={st} />
      <Card><div className="list">
        {list.map((f) => (
          <Row key={f.id} onClick={() => go('#/flags/' + f.id)}
            title={<><Badge tone={f.closed_at ? 'mute' : 'warn'}>{labels[f.kind] || words(f.kind)}</Badge> {f.title}</>}
            sub={<>{when(f.created_at)}{f.ref ? ' · ' + f.ref : ''}{f.closed_at ? <><br />Closed by {f.closed_by || 'someone'}: {f.close_note}</> : null}</>}
            right={tab === 'all' ? <Badge tone={f.closed_at ? 'ok' : 'warn'}>{f.closed_at ? 'Closed' : 'Open'}</Badge> : undefined} />
        ))}
        {st.data && !list.length ? <Empty>{tab === 'open' ? 'Nothing is flagged.' : 'No flags yet.'}</Empty> : null}
      </div></Card>
    </Page>
  );
}

/* What a flag carries, whatever its kind: plain values, lists, and small tables. */
const HEADING: Record<string, string> = { gate: 'What the guard wrote', received: 'What the store received' };
const heading = (k: string) => HEADING[k] || words(k);

function Table(p: { rows: any[] }) {
  const rows = p.rows.filter(isObj);
  /* Lines of material read best as "item, quantity". */
  if (rows.length && rows.every((r) => 'qty' in r && ('name' in r || 'material_text' in r))) {
    return (
      <div className="scrollx"><table className="tbl">
        <thead><tr><th>Item</th><th className="n">Quantity</th></tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i}>
            <td>{r.name || r.material_text || 'Not named'}{!r.name && r.material_text ? <div className="mute small">Typed in, not picked from the item list</div> : null}</td>
            <td className="n">{num(r.qty)} {r.unit || ''}</td>
          </tr>
        ))}</tbody>
      </table></div>
    );
  }
  let cols: string[] = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
  cols = cols.filter((k) => rows.some((r) => filled(r[k])));
  const named = cols.filter((k) => k !== 'id' && !k.endsWith('_id'));
  if (named.length) cols = named;
  return (
    <div className="scrollx"><table className="tbl">
      <thead><tr>{cols.map((k) => <th key={k} className={rows.every((r) => !filled(r[k]) || typeof r[k] === 'number') ? 'n' : undefined}>{words(k)}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => (
        <tr key={i}>{cols.map((k) => <td key={k} className={typeof r[k] === 'number' ? 'n' : undefined}>{compact(r[k])}</td>)}</tr>
      ))}</tbody>
    </table></div>
  );
}

function Detail(p: { detail: any }) {
  const d = isObj(p.detail) && !Array.isArray(p.detail) ? p.detail : {};
  const keys = Object.keys(d).filter((k) => filled(d[k]));
  const simple = keys.filter((k) => !isObj(d[k]));
  const lists = keys.filter((k) => Array.isArray(d[k]) && !d[k].some(isObj));
  const tables = keys.filter((k) => Array.isArray(d[k]) && d[k].some(isObj));
  const nested = keys.filter((k) => isObj(d[k]) && !Array.isArray(d[k]));
  const first = lists.filter((k) => k === 'differences'), later = lists.filter((k) => k !== 'differences');
  const bullets = (k: string) => (d[k].length ? <ul style={BULLETS}>{d[k].map((x: any, i: number) => <li key={i} style={{ overflowWrap: 'anywhere' }}>{plain(x)}</li>)}</ul> : <span className="mute">None</span>);
  if (!keys.length) return null;
  return (
    <>
      {first.map((k) => <Card key={k} tone="warn" title={heading(k)}>{bullets(k)}</Card>)}
      {simple.length ? <Card title="Details"><div>{simple.map((k) => <KV key={k} k={heading(k)}>{plain(d[k])}</KV>)}</div></Card> : null}
      {tables.length ? <div style={GRID}>{tables.map((k) => <Card key={k} title={heading(k)}><Table rows={d[k]} /></Card>)}</div> : null}
      {later.map((k) => <Card key={k} title={heading(k)}>{bullets(k)}</Card>)}
      {nested.map((k) => (
        <Card key={k} title={heading(k)}>
          <div>{Object.keys(d[k]).filter((x) => filled(d[k][x])).map((x) => <KV key={x} k={words(x)}>{compact(d[k][x])}</KV>)}</div>
        </Card>
      ))}
    </>
  );
}

/** Where a flagged record can be opened, if it has a screen of its own. */
const recordLink = (entity: string, entityId: unknown): string => {
  const base = ({ indent: '#/indents/', order: '#/orders/', item: '#/items/', spot_check: '#/spot/' } as Record<string, string>)[entity];
  return base && filled(entityId) ? base + entityId : '';
};

export function FlagView(p: { id: number }) {
  const s = useSession();
  const st = useLoad<{ flag: any; labels: Record<string, string> }>('/control/flags/' + p.id);
  const [closing, setClosing] = useState(false);
  const f = st.data?.flag;
  if (!f) return <Page title="Flag" back><Loading state={st} /></Page>;
  const label = (st.data!.labels || {})[f.kind] || words(f.kind);
  const link = recordLink(f.entity, f.entity_id);
  const history: any[] = f.history || [];
  return (
    <Page title="Flag" sub={label} back>
      <Card tone={f.closed_at ? undefined : 'warn'}>
        <div className="line-h"><Badge tone="info">{label}</Badge><Badge tone={f.closed_at ? 'ok' : 'warn'}>{f.closed_at ? 'Closed' : 'Open'}</Badge></div>
        <b style={{ fontSize: 17, overflowWrap: 'anywhere' }}>{f.title}</b>
        <div>
          <KV k="Raised">{when(f.created_at)}</KV>
          {f.ref ? <KV k="Record">{link ? <button className="link" onClick={() => go(link)}>{f.ref}</button> : f.ref}</KV> : null}
        </div>
      </Card>

      {f.closed_at ? (
        <Card tone="ok" title="Closed">
          <span>By {f.closed_by_name || 'someone'}, {when(f.closed_at)}</span>
          <span style={{ overflowWrap: 'anywhere' }}>{f.close_note}</span>
        </Card>
      ) : null}

      <Detail detail={f.detail} />

      <Card title="Full history">
        {history.map((e) => <Entry key={e.id} e={e} />)}
        {!history.length ? <span className="mute">Nothing else is recorded about this.</span> : null}
        {f.ref ? <button className="link" style={{ alignSelf: 'flex-start' }} onClick={() => go('#/log?ref=' + encodeURIComponent(f.ref))}>Open {f.ref} in the log</button> : null}
      </Card>

      {!f.closed_at ? <Btn big block kind="primary" onClick={() => setClosing(true)}>Close this flag</Btn> : null}
      <span className="mute small">A flag is closed with a note. It is never removed.</span>

      {closing ? <ReasonSheet title="Close this flag" label="What did you find?" button="Close the flag" onClose={() => setClosing(false)}
        onSubmit={(note) => api.post(`/control/flags/${p.id}/close`, { note }).then(() => { toast('Flag closed'); st.reload(); s.refresh(); })} /> : null}
    </Page>
  );
}

/* ---------------------------------------------------------------- log -- */
export function LogView() {
  const [text, setText] = useState(query().get('ref') || '');
  const [ref, setRef] = useState(text.trim());
  const st = useLoad<{ log: any[] }>('/control/log' + (ref ? '?ref=' + encodeURIComponent(ref) : ''));
  const [older, setOlder] = useState<any[]>([]);
  const [end, setEnd] = useState(false);
  const act = useAct();
  useEffect(() => { setOlder([]); setEnd(false); }, [st.data]);
  const first = st.data?.log || [];
  const list = first.concat(older);
  const find = (v: string) => { if (v === ref) st.reload(); else setRef(v); };
  const more = () => act.run(async () => {
    const least = Math.min(...list.map((e) => Number(e.id)));
    const r = await api.get<{ log: any[] }>('/control/log?before=' + least);
    setOlder((o) => o.concat(r.log));
    if (r.log.length < 200) setEnd(true);
  });
  return (
    <Page title="Log" back>
      <div className="alert small">Every change is recorded here with who made it and when. Entries cannot be edited or removed.</div>
      <form style={{ display: 'flex', gap: 8 }} onSubmit={(e) => { e.preventDefault(); find(text.trim()); }}>
        <input className="inp" style={{ flex: 1, minWidth: 0 }} placeholder="Record number, such as GS-000012" value={text} onChange={(e) => setText(e.target.value)} />
        <Btn type="submit" kind="dark">Find</Btn>
      </form>
      {ref ? (
        <div className="small">Everything about <b>{ref}</b>, oldest first. <button className="link" onClick={() => { setText(''); find(''); }}>Show the whole log</button></div>
      ) : <div className="mute small">Newest first.</div>}
      <Loading state={st} />
      {st.loading && st.data ? <div className="mute small">Loading…</div> : null}
      {list.map((e) => <Entry key={e.id} e={e} />)}
      {st.data && !list.length ? <Empty>{ref ? 'Nothing is recorded under “' + ref + '”.' : 'The log is empty.'}</Empty> : null}
      {!ref && first.length >= 200 && !end ? <Btn block kind="ghost" busy={act.busy} onClick={more}>Older</Btn> : null}
      {!ref && end ? <div className="mute small" style={{ textAlign: 'center' }}>That is the start of the log.</div> : null}
    </Page>
  );
}

/* ------------------------------------------------------ gate register -- */
export function GateRegister() {
  const [tab, setTab] = useState<'all' | 'waiting' | 'store'>('all');
  const st = useLoad<{ entries: any[] }>('/control/gate');
  const all = st.data?.entries || [];
  const list = all.filter((g) => (tab === 'all' ? true : tab === 'store' ? g.kind === 'store' : g.kind === 'store' && !g.receipt));
  const material = (l: any, i: number) => (
    <div key={i} className="small" style={{ overflowWrap: 'anywhere' }}>
      <b>{num(l.qty)} {l.unit || ''}</b> {l.name || l.material_text}{!l.name && l.material_text ? <span className="mute"> (typed in)</span> : null}
    </div>
  );
  return (
    <Page title="Gate register" sub="What the guard wrote beside what the store received" back>
      <Tabs value={tab} onChange={setTab} options={[['all', 'All'], ['waiting', 'Not received'], ['store', 'For the store only']]} />
      <Loading state={st} />
      {list.map((g) => (
        <Card key={g.id}>
          <div className="line-h">
            <div className="line-n">{g.code}</div>
            <span style={WRAP}>
              {g.kind !== 'store' ? <Badge>Not for the store</Badge> : null}
              <Badge tone={g.closed_at ? 'ok' : 'warn'}>{g.closed_at ? 'Closed' : 'Open'}</Badge>
            </span>
          </div>
          <div style={INNER}>
            <div className="line">
              <div className="mute small">Guard: {g.guard}, {when(g.at)}</div>
              <div>
                <KV k="Dealer">{g.vendor || g.dealer_text || 'Not written'}{!g.vendor && g.dealer_text ? ' (typed in)' : ''}</KV>
                <KV k="Invoice">{g.invoice_no || (g.no_invoice ? 'No invoice' : 'Not written')}</KV>
                <KV k="Vehicle">{g.vehicle_no || 'Not written'}</KV>
              </div>
              {g.kind !== 'store' && g.note ? <div className="small" style={{ overflowWrap: 'anywhere' }}>{g.note}</div> : null}
              {(g.lines || []).map(material)}
            </div>
            <div className="line">
              {g.kind !== 'store' ? <div className="mute small">Not for the store. Nothing is received against this entry.</div>
                : g.receipt ? (
                  <>
                    <div className="mute small">Store: {g.received_by}, {when(g.received_at)}</div>
                    <div>
                      <KV k="Receipt">{g.receipt}</KV>
                      <KV k="Order">{g.order_code}{g.order_vendor ? ' (' + g.order_vendor + ')' : ''}</KV>
                    </div>
                    {(g.received || []).map(material)}
                  </>
                ) : <div className="alert warn small">Not received by the store yet.</div>}
            </div>
          </div>
        </Card>
      ))}
      {st.data && !list.length ? <Empty>{tab === 'waiting' ? 'Everything at the gate has been received.' : 'No gate entries yet.'}</Empty> : null}
      {all.length >= 200 ? <div className="mute small" style={{ textAlign: 'center' }}>The newest 200 entries are shown.</div> : null}
    </Page>
  );
}

/* ---------------------------------------------------- people and roles -- */
type RoleDef = { id: string; label: string };

export function People() {
  const s = useSession();
  const st = useLoad<{ people: any[]; roles: RoleDef[]; clash: [string, string][] }>('/control/people');
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<any>(null);
  const roles = st.data?.roles || [];
  const label = (id: string) => roles.find((r) => r.id === id)?.label || words(id);
  const needle = q.trim().toLowerCase();
  const list = (st.data?.people || []).filter((u) => !needle || String(u.name).toLowerCase().includes(needle) || String(u.username).toLowerCase().includes(needle));
  return (
    <Page title="People and roles" back>
      <input className="inp" placeholder="Name or username" value={q} onChange={(e) => setQ(e.target.value)} />
      <Loading state={st} />
      <Card><div className="list">
        {list.map((u) => (
          <Row key={u.username} onClick={() => setEdit(u)} title={u.name || u.username}
            sub={<>
              {u.username} · {words(u.role)}
              <span style={{ ...WRAP, marginTop: 6 }}>
                {u.top ? <Badge tone="info">All access</Badge> : null}
                {(u.roles || []).map((r: string) => <Badge key={r} tone="ok">{label(r)}</Badge>)}
                {!u.top && !(u.roles || []).length ? <span>No store role</span> : null}
                {u.telegram ? <Badge>Telegram</Badge> : null}
              </span>
            </>} />
        ))}
        {st.data && !list.length ? <Empty>{needle ? 'Nobody matches “' + q.trim() + '”.' : 'There are no active users.'}</Empty> : null}
      </div></Card>
      {edit ? <RolesSheet person={edit} roles={roles} clash={st.data?.clash || []} onClose={() => setEdit(null)}
        onDone={() => { setEdit(null); st.reload(); s.refresh(); }} /> : null}
    </Page>
  );
}

function RolesSheet(p: { person: any; roles: RoleDef[]; clash: [string, string][]; onClose: () => void; onDone: () => void }) {
  const u = p.person;
  /* Quotations go only to administrators, so only they are offered that tick. */
  const offered = p.roles.filter((r) => r.id !== 'approver' || u.role === 'admin');
  const had: string[] = (u.roles || []).filter((r: string) => offered.some((o) => o.id === r));
  const [picked, setPicked] = useState<string[]>(had);
  const [refused, setRefused] = useState('');
  const act = useAct();
  const label = (id: string) => p.roles.find((r) => r.id === id)?.label || words(id);
  const blocker = (id: string): string => {
    for (const [a, b] of p.clash) {
      if (a === id && picked.includes(b)) return b;
      if (b === id && picked.includes(a)) return a;
    }
    return '';
  };
  const changed = picked.length !== had.length || picked.some((r) => !had.includes(r));
  const save = () => act.run(async () => {
    setRefused('');
    try { await api.post('/control/people/' + encodeURIComponent(u.username) + '/roles', { roles: picked }); }
    catch (e: any) { setRefused(String((e && e.message) || e)); throw e; }
  }, 'Roles saved').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title={u.name || u.username} onClose={p.onClose} foot={<Btn big block kind="primary" busy={act.busy} disabled={!changed} onClick={save}>Save</Btn>}>
      <div className="mute small">{u.username} · {words(u.role)}{u.telegram ? ' · Telegram connected' : ''}</div>
      {/^sup/.test(String(u.role)) ? <div className="alert small">{words(u.role)}s can already raise green slips and report breakdowns.</div> : null}
      <div className="list">
        {offered.map((r) => {
          const on = picked.includes(r.id), other = on ? '' : blocker(r.id);
          return (
            <div key={r.id}>
              <label className="check" style={other ? { opacity: 0.55 } : undefined}>
                <input type="checkbox" checked={on} disabled={!!other} onChange={() => setPicked((x) => (on ? x.filter((y) => y !== r.id) : x.concat(r.id)))} />
                <span>{r.label}</span>
              </label>
              {other ? <div className="mute small" style={{ marginLeft: 32, marginBottom: 6 }}>Cannot be the same person as {label(other)}: one checks the other's work</div> : null}
            </div>
          );
        })}
      </div>
      {refused ? <div className="alert bad">{refused}</div> : null}
    </Sheet>
  );
}

/* ----------------------------------------------------------- settings -- */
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

export function Settings() {
  const st = useLoad<any>('/control/settings');
  const d = st.data;
  return (
    <Page title="Settings" back>
      <Loading state={st} />
      {d ? (
        <div style={GRID}>
          <RulesCard key={JSON.stringify(d.values)} values={d.values} defaults={d.defaults || {}} onSaved={st.reload} />
          <BotCard bot={d.bot || {}} onSaved={st.reload} />
          <SectionsCard />
          <Card title="Self-check">
            <div className="list">
              <Row title="Stock equals the sum of its movements"
                sub={d.health.stock_adds_up ? undefined : plural(d.health.drifting_items, 'item does', 'items do') + ' not add up'}
                right={<Badge tone={d.health.stock_adds_up ? 'ok' : 'bad'}>{d.health.stock_adds_up ? 'OK' : 'Check'}</Badge>} />
              <Row title="The log is whole"
                sub={d.health.log_whole ? undefined : 'Broken from entry ' + d.health.log_broken_at}
                right={<Badge tone={d.health.log_whole ? 'ok' : 'bad'}>{d.health.log_whole ? 'OK' : 'Check'}</Badge>} />
            </div>
            <span className="mute small">{plural(d.health.log_entries, 'log entry', 'log entries')}</span>
          </Card>
        </div>
      ) : null}
    </Page>
  );
}

function RulesCard(p: { values: Record<string, number>; defaults: Record<string, number>; onSaved: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(RULES.map((r) => [r.key, num(p.values[r.key])])));
  const act = useAct();
  const bad = (r: typeof RULES[number]): boolean => {
    const v = vals[r.key].trim(), n = Number(v);
    return v === '' || !isFinite(n) || n < r.min || n > r.max || (!r.decimal && !Number.isInteger(n));
  };
  const changed = RULES.filter((r) => !bad(r) && Number(vals[r.key]) !== Number(p.values[r.key]));
  const wrong = RULES.some(bad);
  const save = () => act.run(() => api.post('/control/settings', Object.fromEntries(changed.map((r) => [r.key, Number(vals[r.key])]))), 'Saved').then((ok) => { if (ok) p.onSaved(); });
  return (
    <Card title="Rules">
      {RULES.map((r) => (
        <Field key={r.key} label={r.label}
          hint={<span className={bad(r) ? 'neg' : undefined}>
            {r.decimal ? 'A number' : 'A whole number'} from {num(r.min)} to {num(r.max)}.{p.defaults[r.key] !== undefined ? ' Normally ' + num(p.defaults[r.key]) + '.' : ''}
          </span>}>
          <input className="inp" inputMode={r.decimal ? 'decimal' : 'numeric'} value={vals[r.key]}
            onChange={(e) => { const v = e.target.value.replace(r.decimal ? /[^0-9.]/g : /[^0-9]/g, ''); setVals((x) => ({ ...x, [r.key]: v })); }} />
        </Field>
      ))}
      <Btn big block kind="primary" busy={act.busy} disabled={wrong || !changed.length} onClick={save}>Save</Btn>
    </Card>
  );
}

function BotCard(p: { bot: { set?: boolean; username?: string; tokenEnd?: string }; onSaved: () => void }) {
  const [token, setToken] = useState('');
  const [removing, setRemoving] = useState(false);
  const act = useAct();
  const save = () => act.run(() => api.post('/control/bot', { token: token.trim() }), 'Telegram bot connected').then((ok) => { if (ok) { setToken(''); p.onSaved(); } });
  const remove = () => act.run(() => api.post('/control/bot', { remove: true }), 'Telegram bot removed').then((ok) => { if (ok) { setRemoving(false); p.onSaved(); } });
  return (
    <Card title="Telegram bot">
      {p.bot.set ? (
        <>
          <div className="alert ok">Connected as {p.bot.username ? '@' + p.bot.username : 'a bot'} (token ending …{p.bot.tokenEnd})</div>
          <Btn kind="ghost" onClick={() => setRemoving(true)}>Remove</Btn>
        </>
      ) : (
        <>
          <ol style={BULLETS}>
            <li>In Telegram, open @BotFather and send /newbot. Give the bot a name.</li>
            <li>Copy the token it sends back.</li>
            <li>Paste the token here and press Save.</li>
          </ol>
          <Field label="Bot token">
            <input className="inp" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
          </Field>
          <Btn big block kind="primary" busy={act.busy} disabled={!token.trim()} onClick={save}>Save</Btn>
        </>
      )}
      <span className="mute small">Quotations go to the administrators ticked “Receives quotations” under People and roles. Each person connects their own Telegram from Menu &gt; Telegram.</span>
      {removing ? (
        <Sheet title="Remove the Telegram bot" onClose={() => setRemoving(false)} foot={<Btn big block kind="bad" busy={act.busy} onClick={remove}>Remove the bot</Btn>}>
          <div className="alert warn">Alerts and quotations will stop arriving on Telegram. They will still show in the app.</div>
        </Sheet>
      ) : null}
    </Card>
  );
}

function SectionsCard() {
  const st = useLoad<{ sections: { id: number; name: string; active: boolean }[] }>('/sections');
  const [name, setName] = useState('');
  const [edit, setEdit] = useState<{ id: number; name: string; active: boolean } | null>(null);
  const act = useAct();
  const list = st.data?.sections || [];
  const add = () => act.run(() => api.post('/sections', { name: name.trim() }), 'Section added').then((ok) => { if (ok) { setName(''); st.reload(); } });
  const save = () => act.run(() => api.post('/sections', { id: edit!.id, name: edit!.name.trim(), active: edit!.active }), 'Saved').then((ok) => { if (ok) { setEdit(null); st.reload(); } });
  return (
    <Card title="Plant sections">
      <Loading state={st} />
      <div className="list">
        {list.map((x) => (
          <Row key={x.id} onClick={() => setEdit({ ...x })} title={x.name} right={x.active ? undefined : <Badge>Switched off</Badge>} />
        ))}
        {st.data && !list.length ? <Empty>No sections yet.</Empty> : null}
      </div>
      <form style={{ display: 'flex', gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (name.trim()) add(); }}>
        <input className="inp" style={{ flex: 1, minWidth: 0 }} placeholder="New section" value={name} onChange={(e) => setName(e.target.value)} />
        <Btn type="submit" kind="dark" busy={act.busy && !edit} disabled={!name.trim()}>Add</Btn>
      </form>
      {edit ? (
        <Sheet title="Plant section" onClose={() => setEdit(null)} foot={<Btn big block kind="primary" busy={act.busy} disabled={!edit.name.trim()} onClick={save}>Save</Btn>}>
          <Field label="Name"><input className="inp" value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
          <label className="check">
            <input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} />
            <span>In use</span>
          </label>
          <span className="mute small">A section that is switched off can no longer be chosen on new indents. Its past records stay.</span>
        </Sheet>
      ) : null}
    </Card>
  );
}
