/* Buying: the lists waiting to be ordered, orders with their quotations,
   approval and dispatch, and the vendors. */
import { useEffect, useState } from 'react';
import { api, when, day, num, money, isoDay, type Uploaded } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, ReasonSheet, Qty, ItemPicker, FilePick, Files, Tabs, KV,
  useLoad, useAct, useSession, useCan, go, back, toast, statusTone, statusWord
} from '../ui';

const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's');
const okRate = (v: string | undefined) => v !== undefined && v !== '' && isFinite(Number(v));
const place = (v: { vendor?: string; vendor_location?: string }) => (v.vendor || '') + (v.vendor_location ? ', ' + v.vendor_location : '');
const HUB: Record<string, string> = { dealer: 'Direct from dealer', jaipur: 'From Jaipur' };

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

  return (
    <Page title="Lists to order" back="#/" action={<Btn small kind="ghost" onClick={() => go('#/orders')}>Orders</Btn>}>
      <div className="alert">Tick the items you will buy from one vendor. One list can become several orders.</div>
      <Loading state={st} />
      {groups.map((g) => (
        <Card key={g.code} title={'List ' + g.code}>
          {g.lines.map((l) => {
            const on = picked[l.id] !== undefined;
            const sellers = (l.vendors || []).map((id: number) => names.get(id)).filter(Boolean);
            return (
              <div className="line" key={l.id}>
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
          })}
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
  const st = useLoad<{ orders: any[] }>('/orders?status=' + GROUPS[tab], [s.unread]);
  const list = st.data?.orders || [];
  return (
    <Page title={approving ? 'Quotations to approve' : 'Orders'} back="#/">
      <Tabs value={tab} onChange={setTab} options={options} />
      <Loading state={st} />
      <Card><div className="list">
        {list.map((o) => (
          <Row key={o.id} onClick={() => go('#/orders/' + o.id)} title={o.code}
            sub={<>{o.vendor || 'No vendor yet'}<br />{o.created_by} · {plural(o.lines, 'item')}{priced && o.total > 0 ? ' · ' + money(o.total) : ''}</>}
            right={<><Badge tone={statusTone(o.status)}>{statusWord(o.status)}</Badge><span className="mute small">{when(o.created_at)}</span></>} />
        ))}
        {st.data && !list.length ? <Empty>{tab === 'approve' ? 'Nothing is waiting for your approval.' : tab === 'hand' ? 'No orders in hand.' : 'Nothing here.'}</Empty> : null}
      </div></Card>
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
  const lowest = open.length > 1 ? Math.min(...open.map((q) => q.total)) : -1;
  const approving = open.find((q) => q.id === approveId);

  const submit = () => act.run(() => api.post(`/orders/${o.id}/submit`, {}), 'Sent for approval').then(done);
  const remove = (q: any) => act.run(() => api.post(`/orders/${o.id}/quotation`, { id: q.id, withdraw: true }), 'Quotation removed').then(() => { setRemoving(0); done(); });
  /* Someone else may have decided in the meantime: the message is shown, and the page shows how it stands. */
  const approve = () => act.run(() => api.post(`/orders/${o.id}/decide`, { action: 'approve', quotation_id: approveId }), o.code + ' approved').then(() => { setApproveId(0); done(); });

  return (
    <Page title={o.code} sub={o.vendor ? place(o) : 'No vendor yet'} back>
      {o.status === 'sent_back' ? <div className="alert bad" role="alert"><b>Sent back{o.decided_by ? ' by ' + o.decided_by : ''}:</b> {o.sent_back_note}</div> : null}
      <Card>
        <div className="line-h">
          <Badge tone={statusTone(o.status)}>{statusWord(o.status)}</Badge>
          {o.needs_approval ? <Badge tone="warn">Needs quotation</Badge> : <Badge>No quotation needed</Badge>}
        </div>
        <KV k="Vendor">{o.vendor ? place(o) : 'No vendor yet'}</KV>
        <KV k="Made by">{o.created_by}, {when(o.created_at)}</KV>
        {o.total > 0 ? <KV k="Total">{money(o.total)}</KV> : null}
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
        {o.lines.map((l: any) => (
          <div className="line" key={l.id}>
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
        ))}
      </Card>

      {buyer && o.status === 'draft' && !o.needs_approval ? <PlaceForm order={o} lines={live} onDone={done} /> : null}

      {o.needs_approval && o.quotations ? (
        <Card title="Quotations">
          {o.status === 'awaiting' && (buyer || !deciding || own) ? <div className="alert warn">Waiting for approval.{buyer ? ' You can still change the quotations; the approvers are shown the new figures.' : ''}</div> : null}
          {deciding && !own && !buyer ? <div className="alert">Approve one quotation, or send the order back for revision.</div> : null}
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
                  {q.status === 'selected' ? <Badge tone="ok">Approved</Badge> : q.status === 'passed' ? <Badge>Not chosen</Badge> : q.total === lowest ? <Badge tone="info">Lowest total</Badge> : null}
                </div>
              </div>
              {o.lines.map((l: any) => {
                const r = q.rates ? q.rates[l.id] : undefined;
                if (r == null) return l.status === 'cancelled' ? null : <div className="small neg" key={l.id}>{l.name}: no rate</div>;
                return (
                  <div className="small" key={l.id}>
                    {l.name} <span className="mute">× {num(l.qty)} {l.unit}</span> at <b>{money(r)}</b>
                    {l.last_rate != null && r > l.last_rate ? <span className="neg"> · above last rate {money(l.last_rate)}</span> : null}
                  </div>
                );
              })}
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
        ? <Btn big block kind="primary" busy={act.busy} disabled={!open.length} onClick={submit}>{o.status === 'sent_back' ? 'Send for approval again' : 'Send for approval'}</Btn> : null}
      {deciding && !own ? <Btn big block kind="ghost" onClick={() => setSheet('send_back')}>Send back for revision</Btn> : null}

      {buyer && o.status === 'approved' ? <DispatchForm order={o} lines={live} onDone={done} /> : null}
      {canCancel ? <Btn block kind="ghost" onClick={() => setSheet('cancel')}>Cancel the order</Btn> : null}

      {quote ? <QuoteSheet order={o} lines={live} q={quote} onClose={() => setQuote(null)} onDone={() => { setQuote(null); done(); }} /> : null}
      {approving ? (
        <Sheet title="Approve this quotation?" onClose={() => setApproveId(0)}
          foot={<Btn big block kind="ok" busy={act.busy} onClick={approve}>Yes, approve {approving.vendor}</Btn>}>
          <div className="alert">{o.code}: {approving.vendor} at {money(approving.total)}. Once approved, it cannot be changed.</div>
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

/** A rate for every item of the order. */
function Rates(p: { lines: any[]; value: Record<number, string>; onChange: (v: Record<number, string>) => void }) {
  return (
    <>
      {p.lines.map((l) => {
        const v = p.value[l.id] || '';
        return (
          <div className="line" key={l.id}>
            <div className="line-h">
              <div className="line-n">{l.name}</div>
              <div className="fig" style={{ flex: 'none' }}>{num(l.qty)} <small className="mute">{l.unit}</small></div>
            </div>
            <Field label={'Rate per ' + l.unit}
              hint={l.last_rate != null ? <>Last bought at {money(l.last_rate)}{okRate(v) && Number(v) > l.last_rate ? <span className="neg"> · above last rate</span> : null}</> : undefined}>
              <Qty value={v} onChange={(x) => p.onChange({ ...p.value, [l.id]: x })} decimals unit="₹" placeholder="0.00" />
            </Field>
            {okRate(v) ? <div className="mute small">Amount {money(Number(v) * l.qty)}</div> : null}
          </div>
        );
      })}
    </>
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
      <Rates lines={p.lines} value={rates} onChange={setRates} />
      <Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>Place the order{ready ? ' · ' + money(sum(p.lines, rates)) : ''}</Btn>
    </Card>
  );
}

function QuoteSheet(p: { order: any; lines: any[]; q: any; onClose: () => void; onDone: () => void }) {
  const q = p.q;
  const [vendor, setVendor] = useState<number>(q.vendor_id || 0);
  const [rates, setRates] = useState<Record<number, string>>(() => {
    const out: Record<number, string> = {};
    for (const l of p.lines) { const r = q.rates ? q.rates[l.id] : undefined; if (r != null) out[l.id] = String(r); }
    return out;
  });
  const [note, setNote] = useState<string>(q.note || '');
  const [files, setFiles] = useState<Uploaded[]>([]);
  const act = useAct();
  const ready = vendor > 0 && p.lines.every((l) => okRate(rates[l.id]));
  const save = () => act.run(() => api.post(`/orders/${p.order.id}/quotation`, { id: q.id, vendor_id: vendor, rates, note, files: files.map((f) => f.id) }), 'Quotation saved')
    .then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title={q.id ? 'Change the quotation' : 'Add a quotation'} onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>Save the quotation{ready ? ' · ' + money(sum(p.lines, rates)) : ''}</Btn>}>
      <VendorSelect value={vendor} onChange={setVendor} />
      <Rates lines={p.lines} value={rates} onChange={setRates} />
      <Field label="Note (optional)"><input className="inp" value={note} maxLength={400} onChange={(e) => setNote(e.target.value)} placeholder="Delivery time, payment terms" /></Field>
      <div className="fld">
        <span className="fld-l">Photos of the quotation</span>
        {q.files && q.files.length ? <Files files={q.files} /> : null}
        <FilePick kind="quotation" files={files} onChange={setFiles} />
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
      {p.lines.map((l) => {
        const n = Number(sent[l.id]);
        return (
          <div className="line" key={l.id}>
            <div className="line-h">
              <div className="line-n">{l.name}</div>
              <div className="mute small" style={{ flex: 'none' }}>Ordered {num(l.qty)} {l.unit}</div>
            </div>
            <Field label="Quantity being sent"><Qty value={sent[l.id] || ''} onChange={(v) => setSent((x) => ({ ...x, [l.id]: v }))} unit={l.unit} decimals={l.decimals} /></Field>
            {okRate(sent[l.id]) && n < l.qty ? <div className="mute small">The other {num(l.qty - n)} {l.unit} goes back onto the purchase list.</div> : null}
            {n > l.qty ? <div className="alert warn small">That is more than the {num(l.qty)} {l.unit} ordered.</div> : null}
          </div>
        );
      })}
      <Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>Save the dispatch</Btn>
    </Card>
  );
}

/* ------------------------------------------------------------- vendors -- */
export function Vendors() {
  const can = useCan();
  const st = useLoad<{ vendors: any[] }>('/vendors?all=1');
  const list = [...(st.data?.vendors || [])].sort((a, b) => Number(b.active !== false) - Number(a.active !== false));
  return (
    <Page title="Vendors" back="#/" action={can('purchase') ? <Btn small kind="primary" onClick={() => go('#/vendors/new')}>Add a vendor</Btn> : undefined}>
      <Loading state={st} />
      <Card><div className="list">
        {list.map((v) => (
          <Row key={v.id} onClick={() => go('#/vendors/' + v.id)} title={v.name}
            sub={<>{[v.location, v.category].filter(Boolean).join(' · ')}<br />{v.gst ? 'GST ' + v.gst_no : 'No GST'}</>}
            right={<>{v.active === false ? <Badge tone="bad">Not in use</Badge> : null}<span className="mute small">{plural(v.items || 0, 'item')}</span></>} />
        ))}
        {st.data && !list.length ? <Empty>No vendors yet.</Empty> : null}
      </div></Card>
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
  const [picking, setPicking] = useState(false);
  const [newCats, setNewCats] = useState<{ id: number; name: string }[]>([]);
  const [catName, setCatName] = useState<string | null>(null);
  const [retire, setRetire] = useState(false);
  const v = st.data?.vendor;
  const set = (patch: Partial<VendorForm>) => setF((x) => ({ ...x, ...patch }));

  useEffect(() => {
    const got = st.data?.vendor;
    if (!got) return;
    setF({ name: got.name, location: got.location || '', gst: !!got.gst, gst_no: got.gst_no || '', category_id: got.category_id || 0 });
    setItems(got.items || []);
  }, [st.data]);

  const categories = (cats.data?.categories || []).concat(newCats.filter((n) => !(cats.data?.categories || []).some((c) => c.id === n.id)));
  const ready = !!f.name.trim() && f.gst !== null && (!f.gst || /^[0-9A-Z]{15}$/.test(f.gst_no)) && f.category_id > 0;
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
  return (
    <Page title={v ? v.name : 'New vendor'} sub={v && v.location ? v.location : undefined} back>
      {v && !v.active ? <div className="alert bad"><b>Not in use:</b> {v.cancel_reason}</div> : null}

      {editing ? (
        <>
          <Card>
            <Field label="Name"><input className="inp" value={f.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} /></Field>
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
            <div className="list">
              {items.map((i) => (
                <Row key={i.id} title={i.name} sub={<>{i.item_no} · {i.unit}</>}
                  right={<button className="link" onClick={() => setItems((x) => x.filter((y) => y.id !== i.id))}>Remove</button>} />
              ))}
              {!items.length ? <Empty>No items chosen yet.</Empty> : null}
            </div>
            <Btn big kind="dark" onClick={() => setPicking(true)}>Add items</Btn>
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
            <div className="list">
              {(v.items || []).map((i: any) => <Row key={i.id} title={i.name} sub={<>{i.item_no} · {i.unit}</>} />)}
              {!(v.items || []).length ? <Empty>No items.</Empty> : null}
            </div>
          </Card>
          {can('purchase') && !v.active
            ? <Btn big block kind="primary" busy={act.busy} onClick={() => act.run(() => api.post('/vendors', { id: v.id, active: true }), 'Back in use').then((ok) => { if (ok) st.reload(); })}>Put back in use</Btn> : null}
        </>
      ) : <div className="alert">Only the purchase person adds vendors.</div>}

      {v && (v.prices || []).length ? (
        <Card title="Recent purchases">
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
        </Card>
      ) : null}

      {picking ? (
        <ItemPicker title="Items this vendor supplies" exclude={items.map((i) => i.id)} onClose={() => setPicking(false)}
          onPick={(it) => { setItems((x) => (x.some((y) => y.id === it.id) ? x : x.concat({ id: it.id, item_no: it.item_no, name: it.name, unit: it.unit }))); toast(it.name + ' added'); }} />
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
