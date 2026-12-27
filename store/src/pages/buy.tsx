/* Buying: the lists waiting to be ordered, orders with their quotations,
   approval and dispatch, and the vendors. */
import { Fragment, useEffect, useRef, useState } from 'react';
import { api, when, day, num, money, isoDay, type Uploaded } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, ReasonSheet, Qty, ItemSearch, FilePick, Files, Tabs, KV,
  useLoad, useAct, useSession, useCan, go, back, toast, statusTone, statusWord
} from '../ui';
import { Grid, useWide, type Col } from '../grid';

const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's');
const okRate = (v: string | undefined) => v !== undefined && v !== '' && isFinite(Number(v));
const place = (v: { vendor?: string; vendor_location?: string }) => (v.vendor || '') + (v.vendor_location ? ', ' + v.vendor_location : '');
const HUB: Record<string, string> = { dealer: 'Direct from dealer', jaipur: 'From Jaipur' };
const none = <span className="mute">-</span>;

/* ------------------------------------------------------ lists to order -- */
export function Buy() {
  const s = useSession();
  const st = useLoad<{ lines: any[] }>('/lists/pending', [s.unread]);
  const vs = useLoad<{ vendors: any[] }>('/vendors');
  const act = useAct();
  const [picked, setPicked] = useState<Record<number, string>>({});      // list line -> quantity for this order
  const [drop, setDrop] = useState<any>(null);
  const lines = st.data?.lines || [];
  const names = new Map<number, string>((vs.data?.vendors || []).map((v) => [v.id, v.name]));
  const groups: { code: string; lines: any[] }[] = [];
  for (const l of lines) {
    const g = groups[groups.length - 1];
    if (g && g.code === l.list_code) g.lines.push(l); else groups.push({ code: l.list_code, lines: [l] });
  }
  const ticked = lines.filter((l) => picked[l.id] !== undefined);
  const wrong = ticked.some((l) => !(Number(picked[l.id]) > 0) || Number(picked[l.id]) > l.open_qty);
  const toggle = (l: any) => setPicked((p) => {
    const next = { ...p };
    if (next[l.id] === undefined) next[l.id] = num(l.open_qty); else delete next[l.id];
    return next;
  });
  const start = () => act.run(async () => {
    const r = await api.post<{ order: { id: number; code: string } }>('/orders', { lines: ticked.map((l) => ({ list_line_id: l.id, qty: picked[l.id] })) });
    toast(r.order.code + ' started');
    go('#/orders/' + r.order.id);
  });
  const sellersOf = (l: any): string[] => (l.vendors || []).map((id: number) => names.get(id)).filter(Boolean);
  const quoteWord = (l: any) => (l.needs_quotation ? 'Needs quotation' : 'No quotation needed');
  /* One list's lines on a computer: the details at the left, the tick and the quantity at the right. */
  const cols = (rows: any[]): Col<any>[] => {
    const bought = rows.some((l) => l.last);
    return [
      { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
      { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
      { head: 'To order', num: true, val: (l) => Number(l.open_qty) || 0, cell: (l) => <><span className="fig">{num(l.open_qty)}</span> <span className="mute">{l.unit}</span></> },
      { head: 'Asked', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => num(l.qty) },
      { head: 'Last rate', num: true, hide: !bought, val: (l) => (l.last ? Number(l.last.rate) : null), cell: (l) => (l.last ? money(l.last.rate) : none) },
      { head: 'Last bought from', hide: !bought, val: (l) => (l.last ? l.last.vendor : ''), cell: (l) => (l.last ? l.last.vendor : none) },
      { head: 'Last bought', hide: !bought, val: (l) => (l.last ? new Date(l.last.at).getTime() : null), cell: (l) => (l.last ? day(l.last.at) : none), nowrap: true },
      { head: 'Sold by', hide: !rows.some((l) => sellersOf(l).length), val: (l) => sellersOf(l).join(', '), cell: (l) => sellersOf(l).join(', ') || none },
      { head: 'Quotation', val: quoteWord, cell: (l) => <Badge tone={l.needs_quotation ? 'warn' : 'ok'}>{quoteWord(l)}</Badge>, nowrap: true },
      { head: 'Tick', num: true, cell: (l) => (
        <label className="check" style={{ justifyContent: 'flex-end' }}>
          <input type="checkbox" aria-label={'Order ' + l.name} checked={picked[l.id] !== undefined} onChange={() => toggle(l)} />
        </label>
      ) },
      { head: 'Quantity on this order', num: true, cell: (l) => (picked[l.id] !== undefined ? (
        <>
          <Qty value={picked[l.id]} onChange={(v) => setPicked((p) => ({ ...p, [l.id]: v }))} unit={l.unit} decimals={l.decimals} max={l.open_qty} />
          {Number(picked[l.id]) > l.open_qty ? <div className="small neg">Not more than {num(l.open_qty)} {l.unit}.</div> : null}
        </>
      ) : none) },
      { head: '', num: true, cell: (l) => <button className="link" onClick={() => setDrop(l)}>Will not buy</button> }
    ];
  };

  return (
    <Page title="Lists to order" back="#/" action={<Btn small kind="ghost" onClick={() => go('#/orders')}>Orders</Btn>}>
      <div className="alert">Tick the items you will buy from one vendor. One list can become several orders.</div>
      <Loading state={st} />
      {groups.map((g) => (
        <Card key={g.code} title={'List ' + g.code}>
          <Grid rows={g.lines} rowKey={(l) => l.id} cols={cols(g.lines)} tone={(l) => (picked[l.id] !== undefined ? 'green' : undefined)}
            phone={(l) => {
            const on = picked[l.id] !== undefined;
            const sellers = sellersOf(l);
            return (
              <div className="line">
                <label className="check" style={{ alignItems: 'flex-start' }}>
                  <input type="checkbox" style={{ width: 30, height: 30, flex: 'none', marginTop: 2 }} checked={on} onChange={() => toggle(l)} />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span className="line-n" style={{ display: 'block' }}>{l.name}</span>
                    <span style={{ display: 'block' }}>{num(l.open_qty)} {l.unit} to order</span>
                    <span className="mute small" style={{ display: 'block', fontWeight: 400 }}>{l.item_no}{l.open_qty < l.qty ? ' · ' + num(l.qty) + ' asked' : ''}</span>
                  </span>
                </label>
                <div className="line-h" style={{ alignItems: 'center' }}>
                  {l.needs_quotation ? <Badge tone="warn">Needs quotation</Badge> : <Badge tone="ok">No quotation needed</Badge>}
                  <button className="link" onClick={() => setDrop(l)}>Will not buy</button>
                </div>
                {l.last ? <div className="mute small">Last bought at {money(l.last.rate)} from {l.last.vendor}, {day(l.last.at)}</div> : null}
                {sellers.length ? <div className="mute small">Sold by {sellers.join(', ')}</div> : null}
                {on ? (
                  <>
                    <Field label="Quantity on this order"><Qty value={picked[l.id]} onChange={(v) => setPicked((p) => ({ ...p, [l.id]: v }))} unit={l.unit} decimals={l.decimals} max={l.open_qty} /></Field>
                    {Number(picked[l.id]) > l.open_qty ? <div className="alert bad small">Not more than {num(l.open_qty)} {l.unit}.</div> : null}
                  </>
                ) : null}
              </div>
            );
          }} />
        </Card>
      ))}
      {st.data && !lines.length ? <Card><Empty>Nothing is waiting to be ordered.</Empty></Card> : null}
      {lines.length ? (
        <div style={{ position: 'sticky', bottom: 'calc(67px + env(safe-area-inset-bottom))', zIndex: 5, background: 'var(--bg)', padding: '8px 0', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {ticked.length ? <div className="mute small">{ticked.some((l) => l.needs_quotation) ? 'This order will need an approved quotation.' : 'No quotation needed: you choose the vendor and type the rates.'}</div> : null}
          <Btn big block kind="primary" busy={act.busy} disabled={!ticked.length || wrong} onClick={start}>
            {ticked.length ? 'Start an order with ' + plural(ticked.length, 'item') : 'Tick items to start an order'}
          </Btn>
        </div>
      ) : null}
      {drop ? (
        <ReasonSheet title={'Will not buy ' + drop.name} label="Why will it not be bought?" button="Will not buy" kind="bad"
          onClose={() => setDrop(null)}
          onSubmit={(reason) => api.post(`/list-lines/${drop.id}/drop`, { reason }).then(() => {
            setPicked((p) => { const next = { ...p }; delete next[drop.id]; return next; });
            toast('Recorded. The store is told.'); st.reload();
          })}>
          <div className="alert">{num(drop.open_qty)} {drop.unit} on list {drop.list_code} will be taken off. The reason stays on the list.</div>
        </ReasonSheet>
      ) : null}
    </Page>
  );
}

/* -------------------------------------------------------------- orders -- */
const GROUPS: Record<string, string> = {
  hand: 'draft,sent_back,awaiting,approved', way: 'dispatched', done: 'received,cancelled',
  approve: 'awaiting', decided: 'approved,dispatched,received,sent_back'
};
export function Orders() {
  const s = useSession(), can = useCan();
  const approving = can('approver') && !can('purchase');
  const buying = can('purchase', 'store_manager');
  const priced = can('purchase', 'approver', 'store_manager');
  const options: [string, string][] = approving ? [['approve', 'To approve'], ['decided', 'Decided']]
    : buying ? [['hand', 'In hand'], ['way', 'On the way'], ['done', 'Done']] : [['way', 'On the way'], ['done', 'Done']];
  const [tab, setTab] = useState<string>(options[0][0]);
  /* read again when alerts arrive, and when the count of orders waiting on this person moves (one was just sent or decided) */
  const st = useLoad<{ orders: any[] }>('/orders?status=' + GROUPS[tab], [s.unread, (s.badges || {}).orders]);
  const list = st.data?.orders || [];
  const wide = useWide();
  const nothing = tab === 'approve' ? 'Nothing is waiting for your approval.' : tab === 'hand' ? 'No orders in hand.' : 'Nothing here.';
  const cols: Col<any>[] = [
    { head: 'Order', val: (o) => o.code, cell: (o) => <span className="code">{o.code}</span>, nowrap: true },
    { head: 'Vendor', val: (o) => o.vendor, cell: (o) => (o.vendor ? <b>{o.vendor}</b> : <span className="mute">No vendor yet</span>), w: 170 },
    { head: 'Made by', val: (o) => o.created_by, cell: (o) => o.created_by || none },
    { head: 'Made on', val: (o) => new Date(o.created_at).getTime(), cell: (o) => when(o.created_at), nowrap: true },
    { head: 'Items', num: true, val: (o) => Number(o.lines) || 0, cell: (o) => num(o.lines) },
    { head: 'Total', num: true, hide: !priced, val: (o) => Number(o.total) || 0, cell: (o) => (o.total > 0 ? <span className="fig">{money(o.total)}</span> : none) },
    { head: 'Status', val: (o) => statusWord(o.status), cell: (o) => <Badge tone={statusTone(o.status)}>{statusWord(o.status)}</Badge>, nowrap: true }
  ];
  /* The ticks under a heading belong to one tab: each tab starts with every line showing. */
  const grid = (
    <Grid key={tab} rows={list} cols={cols} rowKey={(o) => o.id} noun="orders" onOpen={(o) => go('#/orders/' + o.id)}
      empty={wide ? nothing : st.data ? <Empty>{nothing}</Empty> : null}
      phone={(o) => (
        <Row onClick={() => go('#/orders/' + o.id)} title={o.code}
          sub={<>{o.vendor || 'No vendor yet'}<br />{o.created_by} · {plural(o.lines, 'item')}{priced && o.total > 0 ? ' · ' + money(o.total) : ''}</>}
          right={<><Badge tone={statusTone(o.status)}>{statusWord(o.status)}</Badge><span className="mute small">{when(o.created_at)}</span></>} />
      )} />
  );
  return (
    <Page title={approving ? 'Quotations to approve' : 'Orders'} back="#/">
      <Tabs value={tab} onChange={setTab} options={options} />
      <Loading state={st} />
      {wide ? (st.data ? grid : null) : <Card>{grid}</Card>}
    </Page>
  );
}

/* ----------------------------------------------------------- one order -- */
export function OrderView(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<{ order: any }>('/orders/' + p.id, [s.unread]);
  const act = useAct();
  const [quote, setQuote] = useState<any>(null);            // {} for a new quotation, or the one being changed
  const [removing, setRemoving] = useState(0);
  const [approveId, setApproveId] = useState(0);
  const [sheet, setSheet] = useState<'cancel' | 'send_back' | null>(null);
  const [closing, setClosing] = useState<any>(null);
  const o = st.data?.order;
  const done = () => { st.reload(); s.refresh(); };
  /* Quotations go for approval by themselves when the purchase person leaves this page (or closes the tab). `auto`
     holds the order while it has quotations that have not gone out; the server sends any that slip through. */
  const auto = useRef<{ id: number; code: string } | null>(null);
  useEffect(() => {
    const send = () => {
      const a = auto.current;
      if (!a) return;
      auto.current = null;
      api.post(`/orders/${a.id}/submit`, {}).then(() => toast(a.code + ' sent for approval'), () => undefined);
    };
    window.addEventListener('pagehide', send);
    return () => { window.removeEventListener('pagehide', send); send(); };
  }, []);
  if (!o) return <Page title="Order" back><Loading state={st} /></Page>;

  const buyer = can('purchase');
  const quotes: any[] = o.quotations || [];
  const open = quotes.filter((q) => q.status === 'open');
  const live: any[] = o.lines.filter((l: any) => l.status !== 'cancelled');
  const editable = buyer && o.needs_approval && ['draft', 'sent_back', 'awaiting'].includes(o.status);
  const locked = ['approved', 'dispatched', 'received'].includes(o.status);
  /* The one who made the order does not approve it. */
  const own = o.created_by_id === s.me.id && !can('control');
  const deciding = can('approver') && o.status === 'awaiting';
  const canCancel = buyer && !['received', 'cancelled'].includes(o.status) && !o.lines.some((l: any) => l.received > 0);
  /* "Lowest total" only means something among quotations for the same items. */
  const cover = (q: any) => Object.keys(q.rates || {}).map(Number).sort((a, b) => a - b).join(',');
  const lowestOf = (q: any) => { const same = open.filter((x) => cover(x) === cover(q)); return same.length > 1 && q.total === Math.min(...same.map((x) => x.total)); };
  const covered = (q: any) => live.filter((l) => q.rates && q.rates[l.id] != null);
  const unsent = buyer && o.needs_approval && open.length > 0
    && (o.status === 'draft' || (o.status === 'sent_back' && open.some((q) => new Date(q.updated_at).getTime() > new Date(o.decided_at).getTime())));
  auto.current = unsent ? { id: o.id, code: o.code } : null;
  const approving = open.find((q) => q.id === approveId);
  const closable = (l: any) => buyer && o.status === 'dispatched' && l.status === 'open' && l.revised_qty - l.received > 0;
  const lineState = (l: any) => (l.status === 'received' ? 'Received' : l.status === 'cancelled' ? (l.received > 0 ? 'Balance closed' : 'Not coming') : '');
  const lastRates = o.lines.some((l: any) => l.last_rate != null);
  const itemCols: Col<any>[] = [
    { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
    { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
    { head: 'List', val: (l) => l.list_code, cell: (l) => l.list_code || none, nowrap: true },
    { head: 'Quantity', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => <><span className="fig">{num(l.qty)}</span> <span className="mute">{l.unit}</span></> },
    { head: 'Rate', num: true, hide: !o.lines.some((l: any) => l.rate != null), val: (l) => (l.rate != null ? Number(l.rate) : null),
      cell: (l) => (l.rate != null ? <><b>{money(l.rate)}</b>{l.last_rate != null && l.rate > l.last_rate ? <div className="small neg">above last rate</div> : null}</> : none) },
    { head: 'Amount', num: true, hide: !o.lines.some((l: any) => l.rate != null), val: (l) => (l.rate != null ? l.rate * (l.revised_qty != null ? l.revised_qty : l.qty) : null),
      cell: (l) => (l.rate != null ? money(l.rate * (l.revised_qty != null ? l.revised_qty : l.qty)) : none) },
    { head: 'Last rate', num: true, hide: !lastRates, val: (l) => (l.last_rate != null ? Number(l.last_rate) : null), cell: (l) => (l.last_rate != null ? money(l.last_rate) : none) },
    { head: 'Being sent', num: true, hide: !o.lines.some((l: any) => l.revised_qty != null), val: (l) => (l.revised_qty != null ? Number(l.revised_qty) : null),
      cell: (l) => (l.revised_qty != null ? <><b>{num(l.revised_qty)}</b> <span className="mute">{l.unit}</span></> : none) },
    { head: 'Received', num: true, hide: !o.lines.some((l: any) => l.revised_qty != null), val: (l) => (l.revised_qty != null ? Number(l.received) || 0 : null),
      cell: (l) => (l.revised_qty != null ? <b>{num(l.received)}</b> : none) },
    { head: 'Status', hide: !o.lines.some((l: any) => lineState(l)), val: lineState,
      cell: (l) => (l.status === 'received' ? <Badge tone="ok">Received</Badge> : l.status === 'cancelled' ? <><Badge tone="warn">{lineState(l)}</Badge><small>{l.cancel_reason}</small></> : none) },
    { head: '', num: true, hide: !o.lines.some(closable), cell: (l) => (closable(l) ? <Btn small kind="ghost" onClick={() => setClosing(l)}>Close the balance</Btn> : null) }
  ];
  /* A quotation's rates, item by item. */
  const rateCols = (q: any): Col<any>[] => {
    const rate = (l: any) => (q.rates ? q.rates[l.id] : undefined);
    return [
      { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
      { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
      { head: 'Quantity', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => <>{num(l.qty)} <span className="mute">{l.unit}</span></> },
      { head: 'Last rate', num: true, hide: !lastRates, val: (l) => (l.last_rate != null ? Number(l.last_rate) : null), cell: (l) => (l.last_rate != null ? money(l.last_rate) : none) },
      { head: 'Rate', num: true, val: (l) => (rate(l) != null ? Number(rate(l)) : null),
        cell: (l) => { const r = rate(l); return r == null ? <span className="neg">no rate</span> : <><span className="fig">{money(r)}</span>{l.last_rate != null && r > l.last_rate ? <div className="small neg">above last rate</div> : null}</>; } },
      { head: 'Amount', num: true, val: (l) => (rate(l) != null ? Number(rate(l)) * l.qty : null), cell: (l) => (rate(l) != null ? money(Number(rate(l)) * l.qty) : none) }
    ];
  };
  const submit = () => { auto.current = null; return act.run(() => api.post(`/orders/${o.id}/submit`, {}), 'Sent for approval').then(done); };
  const remove = (q: any) => act.run(() => api.post(`/orders/${o.id}/quotation`, { id: q.id, withdraw: true }), 'Quotation removed').then(() => { setRemoving(0); done(); });
  /* Someone else may have decided in the meantime: the message is shown, and the page shows how it stands. */
  const approve = () => act.run(async () => {
    const r = await api.post<{ line: string }>(`/orders/${o.id}/decide`, { action: 'approve', quotation_id: approveId });
    toast(r.line);
  }).then(() => { setApproveId(0); done(); });

  return (
    <Page title={o.code} sub={o.vendor ? place(o) : 'No vendor yet'} back>
      {o.status === 'sent_back' ? <div className="alert bad" role="alert"><b>Sent back{o.decided_by ? ' by ' + o.decided_by : ''}:</b> {o.sent_back_note}</div> : null}
      <Card>
        <div className="line-h">
          <Badge tone={statusTone(o.status)}>{statusWord(o.status)}</Badge>
          {o.needs_approval ? <Badge tone="warn">Needs quotation</Badge> : <Badge>No quotation needed</Badge>}
        </div>
        <KV k="Vendor">
          <span className="kvrow">
            <span>{o.vendor ? place(o) : 'No vendor yet'}</span>
            {/* A vendor who is not in the list yet is added from here; saving it comes back to this order. */}
            {buyer && !locked && !['cancelled', 'closed'].includes(o.status) ? <Btn small kind="dark" onClick={() => go('#/vendors/new')}>Add vendor</Btn> : null}
          </span>
        </KV>
        <KV k="Made by">{o.created_by}, {when(o.created_at)}</KV>
        {o.total > 0 ? <KV k="Total">{money(o.total)}</KV> : null}
        {o.parent ? <KV k="Part of"><button className="link" onClick={() => go('#/orders/' + o.parent.id)}>{o.parent.code}</button></KV> : null}
        {locked && o.decided_by ? <KV k="Approved by">{o.decided_by}, {when(o.decided_at)}</KV> : null}
        {o.expected_on ? (
          <>
            <KV k="Expected">{day(o.expected_on)}</KV>
            <KV k="Sent">{HUB[o.hub] || o.hub}</KV>
            <KV k="Vehicle">{o.vehicle_no}</KV>
          </>
        ) : null}
        {o.status === 'cancelled' ? <KV k="Cancelled because">{o.cancel_reason}</KV> : null}
      </Card>

      <Card title="Items">
        <Grid rows={o.lines} rowKey={(l) => l.id} cols={itemCols} tone={(l) => (l.status === 'cancelled' ? 'warn' : undefined)} phone={(l) => (
          <div className="line">
            <div className="line-h">
              <div>
                <div className="line-n">{l.name}</div>
                <div className="mute small">{l.item_no} · list {l.list_code}</div>
              </div>
              <div style={{ textAlign: 'right', flex: 'none' }}>
                <div className="fig" style={{ fontSize: 20 }}>{num(l.qty)} <small className="mute">{l.unit}</small></div>
                {l.status === 'received' ? <Badge tone="ok">Received</Badge> : null}
              </div>
            </div>
            {l.rate != null ? <div className="small">Rate <b>{money(l.rate)}</b> per {l.unit} · amount {money(l.rate * (l.revised_qty != null ? l.revised_qty : l.qty))}</div> : null}
            {l.last_rate != null ? (
              <div className="small mute">Last bought at {money(l.last_rate)}{l.rate != null && l.rate > l.last_rate ? <span className="neg"> · above last rate</span> : null}</div>
            ) : null}
            {l.revised_qty != null ? <div className="small">Being sent <b>{num(l.revised_qty)}</b> {l.unit}, received <b>{num(l.received)}</b></div> : null}
            {l.status === 'cancelled' ? <div className="alert warn small">{l.received > 0 ? 'Balance closed' : 'Not coming'}: {l.cancel_reason}</div> : null}
            {buyer && o.status === 'dispatched' && l.status === 'open' && l.revised_qty - l.received > 0
              ? <Btn small kind="ghost" onClick={() => setClosing(l)}>Close the balance</Btn> : null}
          </div>
        )} />
      </Card>

      {buyer && o.status === 'draft' && !o.needs_approval ? <PlaceForm order={o} lines={live} onDone={done} /> : null}

      {(o.parts || []).length ? (
        <Card title="Parts already approved" sub="Each approved quotation became an order of its own for its vendor">
          <Grid rows={o.parts} rowKey={(x: any) => x.id} onOpen={(x: any) => go('#/orders/' + x.id)}
            cols={[
              { head: 'Order', cell: (x: any) => <span className="code">{x.code}</span>, nowrap: true },
              { head: 'Vendor', cell: (x: any) => <b>{x.vendor || none}</b> },
              { head: 'Status', cell: (x: any) => <Badge tone={statusTone(x.status)}>{statusWord(x.status)}</Badge>, nowrap: true }
            ]}
            phone={(x: any) => <Row onClick={() => go('#/orders/' + x.id)} title={<><span className="code">{x.code}</span> {x.vendor}</>} right={<Badge tone={statusTone(x.status)}>{statusWord(x.status)}</Badge>} />} />
        </Card>
      ) : null}

      {o.needs_approval && o.quotations ? (
        <Card title="Quotations">
          {unsent ? <div className="alert">{o.status === 'sent_back' ? 'These quotations go for approval again' : 'These quotations go for approval'} by themselves when you leave this page. Add the others first if there are more.</div> : null}
          {o.status === 'awaiting' && (buyer || !deciding || own) ? <div className="alert warn">Waiting for approval.{buyer ? ' You can still add or change quotations until one is approved; each change sends all of them to the approvers again.' : ''}</div> : null}
          {deciding && !own && !buyer ? <div className="alert">Approve a quotation, or send the order back for revision. A quotation for only some of the items settles those items; the rest stays here for its own approval.</div> : null}
          {locked ? <div className="alert ok">{o.decided_by ? 'Approved by ' + o.decided_by + '. ' : ''}The quotations are locked.</div> : null}
          {deciding && own ? <div className="alert">You made this order, so someone else has to approve it.</div> : null}
          {quotes.map((q) => (
            <div className="line" key={q.id} style={q.status === 'selected' ? { border: '2px solid var(--ok)' } : undefined}>
              <div className="line-h">
                <div>
                  <div className="line-n">{q.vendor}</div>
                  <div className="mute small">{q.vendor_location ? q.vendor_location + ' · ' : ''}added by {q.created_by}</div>
                </div>
                <div style={{ textAlign: 'right', flex: 'none' }}>
                  <div className="fig" style={{ fontSize: 20 }}>{money(q.total)}</div>
                  <div className="mute small">{q.gst_mode === 'excl' ? money(q.amount) + ' + GST ' + num(q.gst_pct) + '% ' + money(q.gst) : 'GST included'}</div>
                  {q.status === 'selected' ? <Badge tone="ok">Approved</Badge> : q.status === 'passed' ? <Badge>Not chosen</Badge> : lowestOf(q) ? <Badge tone="info">Lowest total</Badge> : null}
                </div>
              </div>
              {q.status === 'open' && covered(q).length < live.length ? <div className="mute small">For {covered(q).length} of the order's {live.length} items. Approving it settles these; the rest stays for another quotation.</div> : null}
              <Grid rows={o.lines.filter((l: any) => q.rates && q.rates[l.id] != null)} rowKey={(l) => l.id} cols={rateCols(q)}
                phone={(l) => {
                const r = q.rates ? q.rates[l.id] : undefined;
                if (r == null) return <div className="small neg">{l.name}: no rate</div>;
                return (
                  <div className="small">
                    {l.name} <span className="mute">× {num(l.qty)} {l.unit}</span> at <b>{money(r)}</b>
                    {l.last_rate != null && r > l.last_rate ? <span className="neg"> · above last rate {money(l.last_rate)}</span> : null}
                  </div>
                );
              }} />
              {q.note ? <div className="small">Note: {q.note}</div> : null}
              <Files files={q.files || []} />
              {editable && q.status === 'open' ? (
                removing === q.id ? (
                  <div className="btnrow">
                    <Btn kind="bad" busy={act.busy} onClick={() => remove(q)}>Yes, remove it</Btn>
                    <Btn kind="ghost" onClick={() => setRemoving(0)}>Keep it</Btn>
                  </div>
                ) : (
                  <div className="btnrow">
                    <Btn kind="ghost" onClick={() => setQuote(q)}>Edit</Btn>
                    <Btn kind="ghost" onClick={() => setRemoving(q.id)}>Remove</Btn>
                  </div>
                )
              ) : null}
              {deciding && !own && q.status === 'open' ? <Btn big block kind="ok" onClick={() => setApproveId(q.id)}>Approve this quotation</Btn> : null}
            </div>
          ))}
          {!quotes.length ? <Empty>No quotation yet.</Empty> : null}
          {editable ? <Btn big kind="dark" onClick={() => setQuote({})}>Add a quotation</Btn> : null}
        </Card>
      ) : null}

      {buyer && o.needs_approval && (o.status === 'draft' || o.status === 'sent_back')
        ? <Btn big block kind="primary" busy={act.busy} disabled={!open.length} onClick={submit}>{o.status === 'sent_back' ? 'Send for approval again now' : 'Send for approval now'}</Btn> : null}
      {deciding && !own ? <Btn big block kind="ghost" onClick={() => setSheet('send_back')}>Send back for revision</Btn> : null}

      {buyer && o.status === 'approved' ? <DispatchForm order={o} lines={live} onDone={done} /> : null}
      {canCancel ? <Btn block kind="ghost" onClick={() => setSheet('cancel')}>Cancel the order</Btn> : null}

      {quote ? <QuoteSheet order={o} lines={live} q={quote} onClose={() => setQuote(null)} onDone={() => { setQuote(null); done(); }} /> : null}
      {approving ? (
        <Sheet title="Approve this quotation?" onClose={() => setApproveId(0)}
          foot={<Btn big block kind="ok" busy={act.busy} onClick={approve}>Yes, approve {approving.vendor}</Btn>}>
          <div className="alert">{o.code}: {approving.vendor} at {money(approving.total)}{approving.gst_mode === 'excl' ? ' (with GST ' + num(approving.gst_pct) + '%)' : ' (GST included)'}. Once approved, it cannot be changed.</div>
          {covered(approving).length < live.length ? (
            <div className="alert warn">This quotation is for {covered(approving).map((l) => l.name).join(', ')} only. These items become an order of their own for {approving.vendor}, with the next order number; the rest of {o.code} stays here, waiting for its own approval.</div>
          ) : null}
        </Sheet>
      ) : null}
      {sheet === 'send_back' && deciding ? (
        <ReasonSheet title="Send back for revision" label="What should be revised?" button="Send back"
          onClose={() => setSheet(null)}
          onSubmit={(note) => api.post(`/orders/${o.id}/decide`, { action: 'send_back', note }).then(done, (e) => { done(); throw e; })} />
      ) : null}
      {sheet === 'cancel' ? (
        <ReasonSheet title="Cancel the order" button="Cancel the order" kind="bad"
          onClose={() => setSheet(null)} onSubmit={(reason) => api.post(`/orders/${o.id}/cancel`, { reason }).then(done)}>
          <div className="alert">The items of {o.code} go back onto the purchase list, to be ordered again.</div>
        </ReasonSheet>
      ) : null}
      {closing ? (
        <ReasonSheet title="Close the balance" label="Why will the rest not come?" button="Close the balance"
          onClose={() => setClosing(null)} onSubmit={(reason) => api.post(`/order-lines/${closing.id}/close`, { reason }).then(done)}>
          <div className="alert">{closing.name}: {num(closing.received)} of {num(closing.revised_qty)} {closing.unit} received. The other {num(closing.revised_qty - closing.received)} will not be waited for.</div>
        </ReasonSheet>
      ) : null}
    </Page>
  );
}

function VendorSelect(p: { value: number; onChange: (id: number) => void }) {
  const vs = useLoad<{ vendors: any[] }>('/vendors');
  const list = vs.data?.vendors || [];
  return (
    <>
      <Field label="Vendor">
        <select className="inp" value={p.value || ''} onChange={(e) => p.onChange(Number(e.target.value) || 0)}>
          <option value="">{vs.loading && !vs.data ? 'Loading…' : 'Choose the vendor'}</option>
          {list.map((v) => <option key={v.id} value={v.id}>{v.name}{v.location ? ', ' + v.location : ''}</option>)}
        </select>
      </Field>
      {vs.error ? <div className="alert bad small">{vs.error}</div> : null}
      <button type="button" className="link" style={{ alignSelf: 'flex-start' }} onClick={() => go('#/vendors/new')}>Not in the list? Add a vendor</button>
    </>
  );
}

/** A rate for every item of the order. On a page (`grid`) the items are lines with the box at the right; in a pop-up they stay cards. */
function Rates(p: { lines: any[]; value: Record<number, string>; onChange: (v: Record<number, string>) => void; grid?: boolean; some?: boolean }) {
  const card = (l: any) => {
        const v = p.value[l.id] || '';
        return (
          <div className="line">
            <div className="line-h">
              <div className="line-n">{l.name}</div>
              <div className="fig" style={{ flex: 'none' }}>{num(l.qty)} <small className="mute">{l.unit}</small></div>
            </div>
            <Field label={'Rate per ' + l.unit + (p.some ? ' (leave empty if not quoted)' : '')}
              hint={l.last_rate != null ? <>Last bought at {money(l.last_rate)}{okRate(v) && Number(v) > l.last_rate ? <span className="neg"> · above last rate</span> : null}</> : undefined}>
              <Qty value={v} onChange={(x) => p.onChange({ ...p.value, [l.id]: x })} decimals unit="₹" placeholder="0.00" />
            </Field>
            {okRate(v) ? <div className="mute small">Amount {money(Number(v) * l.qty)}</div> : null}
          </div>
        );
  };
  if (!p.grid) return <>{p.lines.map((l) => <Fragment key={l.id}>{card(l)}</Fragment>)}</>;
  const typed = (l: any) => p.value[l.id] || '';
  return (
    <Grid rows={p.lines} rowKey={(l) => l.id} phone={card}
      cols={[
        { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
        { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
        { head: 'Quantity', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => <><span className="fig">{num(l.qty)}</span> <span className="mute">{l.unit}</span></> },
        { head: 'Last rate', num: true, hide: !p.lines.some((l) => l.last_rate != null), val: (l) => (l.last_rate != null ? Number(l.last_rate) : null), cell: (l) => (l.last_rate != null ? money(l.last_rate) : none) },
        { head: 'Amount', num: true, cell: (l) => (okRate(typed(l)) ? money(Number(typed(l)) * l.qty) : none) },
        { head: 'Rate per unit', num: true, cell: (l) => (
          <>
            <Qty value={typed(l)} onChange={(x) => p.onChange({ ...p.value, [l.id]: x })} decimals unit="₹" placeholder="0.00" />
            {l.last_rate != null && okRate(typed(l)) && Number(typed(l)) > l.last_rate ? <div className="small neg">above last rate</div> : null}
          </>
        ) }
      ]} />
  );
}
const sum = (lines: any[], rates: Record<number, string>) => lines.reduce((t, l) => t + (okRate(rates[l.id]) ? Number(rates[l.id]) * l.qty : 0), 0);

/** No quotation needed: the vendor and the rates are typed, and the order is placed. */
function PlaceForm(p: { order: any; lines: any[]; onDone: () => void }) {
  const [vendor, setVendor] = useState(0);
  const [rates, setRates] = useState<Record<number, string>>({});
  const act = useAct();
  const ready = vendor > 0 && p.lines.every((l) => okRate(rates[l.id]));
  const save = () => act.run(() => api.post(`/orders/${p.order.id}/place`, { vendor_id: vendor, rates }), 'Order placed. Enter the dispatch when it is sent.').then((ok) => { if (ok) p.onDone(); });
  return (
    <Card title="Vendor and rates">
      <VendorSelect value={vendor} onChange={setVendor} />
      <Rates grid lines={p.lines} value={rates} onChange={setRates} />
      <Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>Place the order{ready ? ' · ' + money(sum(p.lines, rates)) : ''}</Btn>
    </Card>
  );
}

const SLABS = [0, 5, 12, 18, 28];
/** What a quotation comes to: its rates times the quantities, GST on top when the rates are without it. */
const quoteSum = (lines: any[], rates: Record<number, string>, mode: string, pct: number) => {
  const amount = sum(lines, rates), gst = mode === 'excl' ? Math.round(amount * pct) / 100 : 0;
  return { amount, gst, total: amount + gst };
};

/**
 * One vendor's quotation: rates for all of the order's items or only for some
 * (an item whose rate is left empty is not part of it), with GST included in
 * the rates or added on top at a slab.
 */
function QuoteSheet(p: { order: any; lines: any[]; q: any; onClose: () => void; onDone: () => void }) {
  const q = p.q;
  const [vendor, setVendor] = useState<number>(q.vendor_id || 0);
  const [rates, setRates] = useState<Record<number, string>>(() => {
    const out: Record<number, string> = {};
    for (const l of p.lines) { const r = q.rates ? q.rates[l.id] : undefined; if (r != null) out[l.id] = String(r); }
    return out;
  });
  const [mode, setMode] = useState<'incl' | 'excl'>(q.gst_mode === 'excl' ? 'excl' : 'incl');
  const [pct, setPct] = useState<number>(q.gst_mode === 'excl' ? Number(q.gst_pct) : 18);
  const [note, setNote] = useState<string>(q.note || '');
  const [files, setFiles] = useState<Uploaded[]>([]);
  const act = useAct();
  const typed = p.lines.filter((l) => (rates[l.id] || '').trim() !== '');
  const ready = vendor > 0 && typed.length > 0 && typed.every((l) => okRate(rates[l.id]));
  const sums = quoteSum(typed, rates, mode, pct);
  const save = () => act.run(() => api.post(`/orders/${p.order.id}/quotation`, {
    id: q.id, vendor_id: vendor, rates: Object.fromEntries(typed.map((l) => [l.id, rates[l.id]])), gst_mode: mode, gst_pct: mode === 'excl' ? pct : 0, note, files: files.map((f) => f.id)
  }), 'Quotation saved').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet wide title={q.id ? 'Change the quotation' : 'Add a quotation'} onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>Save the quotation{ready ? ' · ' + money(sums.total) : ''}</Btn>}>
      <VendorSelect value={vendor} onChange={setVendor} />
      {p.lines.length > 1 ? <div className="mute small">Type a rate for each item this vendor quoted. An item left empty is not part of this quotation; another quotation can cover it.</div> : null}
      <Rates grid some={p.lines.length > 1} lines={p.lines} value={rates} onChange={setRates} />
      <div className="fld">
        <span>GST</span>
        <div className="secttiles">
          <button type="button" className={'sect' + (mode === 'incl' ? ' on' : '')} onClick={() => setMode('incl')}>Rates include GST</button>
          <button type="button" className={'sect' + (mode === 'excl' ? ' on' : '')} onClick={() => setMode('excl')}>Rates are without GST</button>
        </div>
      </div>
      {mode === 'excl' ? (
        <div className="fld">
          <span>GST slab</span>
          <div className="secttiles">
            {SLABS.map((x) => <button type="button" key={x} className={'sect' + (pct === x ? ' on' : '')} onClick={() => setPct(x)}>{x}%</button>)}
          </div>
        </div>
      ) : null}
      {typed.length ? (
        <div className="sumbox" role="status">
          {mode === 'excl' ? (
            <>
              <div><span>Amount without GST</span><b>{money(sums.amount)}</b></div>
              <div><span>GST {pct}%</span><b>{money(sums.gst)}</b></div>
            </>
          ) : <div><span>GST</span><b>included in the rates</b></div>}
          <div className="tot"><span>Total to pay{typed.length < p.lines.length ? ' for ' + typed.length + ' of ' + p.lines.length + ' items' : ''}</span><b>{money(sums.total)}</b></div>
        </div>
      ) : null}
      <Field label="Note (optional)"><input className="inp" value={note} maxLength={400} onChange={(e) => setNote(e.target.value)} placeholder="Delivery time, payment terms" /></Field>
      <div className="fld">
        <span className="fld-l">Photos of the quotation</span>
        {q.files && q.files.length ? <Files files={q.files} /> : null}
        <FilePick kind="quotation" files={files} onChange={setFiles} />
        <small className="hint">The first photo goes to the approvers with the quotation.</small>
      </div>
    </Sheet>
  );
}

/** The order is on its way: when, from where, on which vehicle, and how much of each item. */
function DispatchForm(p: { order: any; lines: any[]; onDone: () => void }) {
  const [on, setOn] = useState(isoDay());
  const [hub, setHub] = useState<'' | 'dealer' | 'jaipur'>('');
  const [vehicle, setVehicle] = useState('');
  const [sent, setSent] = useState<Record<number, string>>(() => {
    const out: Record<number, string> = {};
    for (const l of p.lines) out[l.id] = num(l.qty);
    return out;
  });
  const act = useAct();
  const ready = !!on && !!hub && !!vehicle.trim() && p.lines.every((l) => okRate(sent[l.id])) && p.lines.some((l) => Number(sent[l.id]) > 0);
  const save = () => act.run(() => api.post(`/orders/${p.order.id}/dispatch`, { expected_on: on, hub, vehicle_no: vehicle.trim(), revised: sent }), 'Dispatch saved. The store is told.')
    .then((ok) => { if (ok) p.onDone(); });
  return (
    <Card title="Dispatch">
      <Field label="Expected delivery date"><input className="inp" type="date" value={on} onChange={(e) => setOn(e.target.value)} /></Field>
      <div className="fld">
        <span className="fld-l">Sent from</span>
        <div className="secttiles">
          <button type="button" className={'sect' + (hub === 'dealer' ? ' on' : '')} onClick={() => setHub('dealer')}>{HUB.dealer}</button>
          <button type="button" className={'sect' + (hub === 'jaipur' ? ' on' : '')} onClick={() => setHub('jaipur')}>{HUB.jaipur}</button>
        </div>
      </div>
      <Field label="Vehicle number"><input className="inp" value={vehicle} maxLength={20} autoCapitalize="characters" onChange={(e) => setVehicle(e.target.value.toUpperCase())} placeholder="RJ14 GA 1234" /></Field>
      <Grid rows={p.lines} rowKey={(l) => l.id} tone={(l) => (Number(sent[l.id]) > l.qty ? 'warn' : undefined)}
        cols={[
          { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
          { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
          { head: 'Ordered', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => <><span className="fig">{num(l.qty)}</span> <span className="mute">{l.unit}</span></> },
          { head: 'Back onto the purchase list', num: true, cell: (l) => (okRate(sent[l.id]) && Number(sent[l.id]) < l.qty ? <>{num(l.qty - Number(sent[l.id]))} <span className="mute">{l.unit}</span></> : none) },
          { head: 'Quantity being sent', num: true, cell: (l) => (
            <>
              <Qty value={sent[l.id] || ''} onChange={(v) => setSent((x) => ({ ...x, [l.id]: v }))} unit={l.unit} decimals={l.decimals} />
              {Number(sent[l.id]) > l.qty ? <div className="small">That is more than the {num(l.qty)} {l.unit} ordered.</div> : null}
            </>
          ) }
        ]}
        phone={(l) => {
        const n = Number(sent[l.id]);
        return (
          <div className="line">
            <div className="line-h">
              <div className="line-n">{l.name}</div>
              <div className="mute small" style={{ flex: 'none' }}>Ordered {num(l.qty)} {l.unit}</div>
            </div>
            <Field label="Quantity being sent"><Qty value={sent[l.id] || ''} onChange={(v) => setSent((x) => ({ ...x, [l.id]: v }))} unit={l.unit} decimals={l.decimals} /></Field>
            {okRate(sent[l.id]) && n < l.qty ? <div className="mute small">The other {num(l.qty - n)} {l.unit} goes back onto the purchase list.</div> : null}
            {n > l.qty ? <div className="alert warn small">That is more than the {num(l.qty)} {l.unit} ordered.</div> : null}
          </div>
        );
      }} />
      <Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>Save the dispatch</Btn>
    </Card>
  );
}

/* ------------------------------------------------------------- vendors -- */
export function Vendors() {
  const can = useCan();
  const st = useLoad<{ vendors: any[] }>('/vendors?all=1');
  const list = [...(st.data?.vendors || [])].sort((a, b) => Number(b.active !== false) - Number(a.active !== false));
  const wide = useWide();
  const state = (v: any) => (v.active === false ? 'Not in use' : 'In use');
  const cols: Col<any>[] = [
    { head: 'Vendor', val: (v) => v.name, cell: (v) => <b>{v.name}</b>, w: 180 },
    { head: 'Location', val: (v) => v.location, cell: (v) => v.location || none },
    { head: 'Category', val: (v) => v.category, cell: (v) => v.category || none },
    { head: 'GST number', val: (v) => (v.gst ? v.gst_no : 'No GST'), cell: (v) => (v.gst ? <span className="code">{v.gst_no}</span> : <span className="mute">No GST</span>), nowrap: true },
    { head: 'Items supplied', num: true, val: (v) => Number(v.items) || 0, cell: (v) => num(v.items || 0) },
    { head: 'Status', val: state, cell: (v) => <Badge tone={v.active === false ? 'bad' : 'ok'}>{state(v)}</Badge>, nowrap: true }
  ];
  const grid = (
    <Grid rows={list} cols={cols} rowKey={(v) => v.id} noun="vendors" onOpen={(v) => go('#/vendors/' + v.id)}
      tone={(v) => (v.active === false ? 'dim' : undefined)}
      empty={wide ? 'No vendors yet.' : st.data ? <Empty>No vendors yet.</Empty> : null}
      phone={(v) => (
        <Row onClick={() => go('#/vendors/' + v.id)} title={v.name}
          sub={<>{[v.location, v.category].filter(Boolean).join(' · ')}<br />{v.gst ? 'GST ' + v.gst_no : 'No GST'}</>}
          right={<>{v.active === false ? <Badge tone="bad">Not in use</Badge> : null}<span className="mute small">{plural(v.items || 0, 'item')}</span></>} />
      )} />
  );
  return (
    <Page title="Vendors" back="#/" action={can('purchase') ? <Btn small kind="primary" onClick={() => go('#/vendors/new')}>Add a vendor</Btn> : undefined}>
      <Loading state={st} />
      {wide ? (st.data ? grid : null) : <Card>{grid}</Card>}
    </Page>
  );
}

interface VendorForm { name: string; location: string; gst: boolean | null; gst_no: string; category_id: number }
export function VendorEdit(p: { id: number }) {
  const can = useCan();
  const st = useLoad<{ vendor: any }>(p.id ? '/vendors/' + p.id : null);
  const cats = useLoad<{ categories: { id: number; name: string }[] }>('/vendor-categories');
  const act = useAct();
  const [f, setF] = useState<VendorForm>({ name: '', location: '', gst: null, gst_no: '', category_id: 0 });
  const [items, setItems] = useState<any[]>([]);
  const [addText, setAddText] = useState('');
  const [newCats, setNewCats] = useState<{ id: number; name: string }[]>([]);
  const [catName, setCatName] = useState<string | null>(null);
  const [retire, setRetire] = useState(false);
  const wide = useWide();
  const v = st.data?.vendor;
  const set = (patch: Partial<VendorForm>) => setF((x) => ({ ...x, ...patch }));

  useEffect(() => {
    const got = st.data?.vendor;
    if (!got) return;
    setF({ name: got.name, location: got.location || '', gst: !!got.gst, gst_no: got.gst_no || '', category_id: got.category_id || 0 });
    setItems(got.items || []);
  }, [st.data]);

  const categories = (cats.data?.categories || []).concat(newCats.filter((n) => !(cats.data?.categories || []).some((c) => c.id === n.id)));
  /* A vendor's name can be used once, whatever the place: said under the box as it is typed, and refused by the server too. */
  const everyone = useLoad<{ vendors: any[] }>(can('purchase') ? '/vendors?all=1' : null);
  const same = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const twin = f.name.trim() && (!v || same(f.name) !== same(v.name)) ? (everyone.data?.vendors || []).find((x) => x.id !== p.id && same(x.name) === same(f.name)) : null;
  const ready = !!f.name.trim() && !twin && f.gst !== null && (!f.gst || /^[0-9A-Z]{15}$/.test(f.gst_no)) && f.category_id > 0;
  const save = () => act.run(async () => {
    await api.post('/vendors', { id: p.id || undefined, name: f.name, location: f.location, gst: !!f.gst, gst_no: f.gst ? f.gst_no : '', category_id: f.category_id, items: items.map((i) => i.id) });
    toast('Vendor saved');
    back();
  });
  const addCategory = () => act.run(async () => {
    const r = await api.post<{ category: { id: number; name: string } }>('/vendor-categories', { name: catName });
    setNewCats((c) => c.concat(r.category));
    set({ category_id: r.category.id });
    setCatName(null);
  });

  if (p.id && !v) return <Page title="Vendor" back><Loading state={st} /></Page>;
  const editing = can('purchase') && (!v || v.active);
  const supplied: Col<any>[] = [
    { head: 'Item no.', val: (i) => i.item_no, cell: (i) => <span className="code">{i.item_no}</span>, nowrap: true },
    { head: 'Item', val: (i) => i.name, cell: (i) => <b>{i.name}</b>, w: 200 },
    { head: 'Unit', val: (i) => i.unit, cell: (i) => i.unit || none }
  ];
  return (
    <Page title={v ? v.name : 'New vendor'} sub={v && v.location ? v.location : undefined} back>
      {v && !v.active ? <div className="alert bad"><b>Not in use:</b> {v.cancel_reason}</div> : null}

      {editing ? (
        <>
          <Card>
            <div className="fld">
              <span>Name</span>
              <input className={'inp' + (twin ? ' err' : '')} value={f.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} />
              {twin ? (
                <small className="hint bad" role="alert">
                  There is already a vendor named {twin.name}{twin.location ? ' (' + twin.location + ')' : ''}{twin.active ? '' : ', taken out of use'}. A name can be used only once, even for another place.{' '}
                  <button type="button" className="link" onClick={() => go('#/vendors/' + twin.id)}>Open that vendor</button>
                </small>
              ) : null}
            </div>
            <Field label="Location"><input className="inp" value={f.location} maxLength={120} onChange={(e) => set({ location: e.target.value })} placeholder="Town or city" /></Field>
            <div className="fld">
              <span className="fld-l">GST available</span>
              <div className="secttiles">
                <button type="button" className={'sect' + (f.gst === true ? ' on' : '')} onClick={() => set({ gst: true })}>Yes</button>
                <button type="button" className={'sect' + (f.gst === false ? ' on' : '')} onClick={() => set({ gst: false })}>No</button>
              </div>
            </div>
            {f.gst ? (
              <Field label="GST number" hint={f.gst_no.length + ' of 15 letters and digits'}>
                <input className="inp" value={f.gst_no} maxLength={15} autoCapitalize="characters" autoComplete="off"
                  onChange={(e) => set({ gst_no: e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 15) })} placeholder="08ABCDE1234F1Z5" />
              </Field>
            ) : null}
            <Field label="Category">
              <select className="inp" value={f.category_id || ''} onChange={(e) => set({ category_id: Number(e.target.value) || 0 })}>
                <option value="">Choose a category</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            {catName === null ? <button type="button" className="link" style={{ alignSelf: 'flex-start' }} onClick={() => setCatName('')}>Add a category</button> : (
              <div style={{ display: 'flex', gap: 10 }}>
                <input className="inp" style={{ flex: 1, minWidth: 0 }} value={catName} maxLength={60} onChange={(e) => setCatName(e.target.value)} placeholder="New category" autoFocus />
                <Btn kind="dark" busy={act.busy} disabled={!catName.trim()} onClick={addCategory}>Add</Btn>
                <Btn kind="ghost" onClick={() => setCatName(null)}>Close</Btn>
              </div>
            )}
          </Card>

          <Card title="Items supplied">
            <Grid rows={items} rowKey={(i) => i.id} empty={wide ? 'No items chosen yet.' : <Empty>No items chosen yet.</Empty>}
              cols={supplied.concat({ head: '', num: true, cell: (i) => <button className="link" onClick={() => setItems((x) => x.filter((y) => y.id !== i.id))}>Remove</button> })}
              phone={(i) => (
                <Row title={i.name} sub={<>{i.item_no} · {i.unit}</>}
                  right={<button className="link" onClick={() => setItems((x) => x.filter((y) => y.id !== i.id))}>Remove</button>} />
              )} />
            <ItemSearch text={addText} onText={setAddText} exclude={items.map((i) => i.id)} placeholder="Add an item this vendor supplies: name or number"
              onPick={(it) => { setAddText(''); setItems((x) => (x.some((y) => y.id === it.id) ? x : x.concat({ id: it.id, item_no: it.item_no, name: it.name, unit: it.unit }))); toast(it.name + ' added'); }} />
            <div className="mute small">An item can be with many vendors.</div>
          </Card>

          <Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>{v ? 'Save the changes' : 'Save the vendor'}</Btn>
          {v ? <Btn block kind="ghost" onClick={() => setRetire(true)}>Take out of use</Btn> : null}
        </>
      ) : v ? (
        <>
          <Card>
            <KV k="Location">{v.location || 'Not given'}</KV>
            <KV k="GST">{v.gst ? v.gst_no : 'No GST'}</KV>
            <KV k="Category">{v.category || 'None'}</KV>
          </Card>
          <Card title="Items supplied">
            <Grid rows={v.items || []} rowKey={(i) => i.id} cols={supplied} empty={wide ? 'No items.' : <Empty>No items.</Empty>}
              phone={(i) => <Row title={i.name} sub={<>{i.item_no} · {i.unit}</>} />} />
          </Card>
          {can('purchase') && !v.active
            ? <Btn big block kind="primary" busy={act.busy} onClick={() => act.run(() => api.post('/vendors', { id: v.id, active: true }), 'Back in use').then((ok) => { if (ok) st.reload(); })}>Put back in use</Btn> : null}
        </>
      ) : <div className="alert">Only the purchase person adds vendors.</div>}

      {v && (v.prices || []).length ? (
        <Card title="Recent purchases">
          {wide ? (
            <Grid<any> rows={v.prices.map((x: any, i: number) => ({ ...x, n: i }))} rowKey={(x) => x.n}
              cols={[
                { head: 'Date', val: (x) => new Date(x.at).getTime(), cell: (x) => day(x.at), nowrap: true },
                { head: 'Item no.', val: (x) => x.item_no, cell: (x) => <span className="code">{x.item_no}</span>, nowrap: true },
                { head: 'Item', val: (x) => x.name, cell: (x) => <b>{x.name}</b>, w: 200 },
                { head: 'Qty', num: true, val: (x) => Number(x.qty) || 0, cell: (x) => num(x.qty) },
                { head: 'Rate', num: true, val: (x) => Number(x.rate) || 0, cell: (x) => <span className="fig">{money(x.rate)}</span> },
                { head: 'Order', val: (x) => x.code, cell: (x) => <span className="code">{x.code}</span>, nowrap: true }
              ]} />
          ) : (
          <div className="scrollx">
            <table className="tbl">
              <thead><tr><th>Date</th><th>Item</th><th className="n">Qty</th><th className="n">Rate</th><th>Order</th></tr></thead>
              <tbody>
                {v.prices.map((x: any, i: number) => (
                  <tr key={i}>
                    <td>{day(x.at)}</td>
                    <td>{x.name}<div className="mute small">{x.item_no}</div></td>
                    <td className="n">{num(x.qty)}</td>
                    <td className="n">{money(x.rate)}</td>
                    <td>{x.code}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </Card>
      ) : null}

      {retire && v ? (
        <ReasonSheet title={'Take ' + v.name + ' out of use'} label="Why is this vendor being taken out of use?" button="Take out of use" kind="bad"
          onClose={() => setRetire(false)} onSubmit={(cancel_reason) => api.post('/vendors', { id: v.id, active: false, cancel_reason }).then(() => { toast('Taken out of use'); st.reload(); })}>
          <div className="alert">No new order can go to this vendor. Past purchases stay on record.</div>
        </ReasonSheet>
      ) : null}
    </Page>
  );
}
