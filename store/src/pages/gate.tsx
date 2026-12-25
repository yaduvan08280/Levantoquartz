/* The gate and receiving: the guard writes down what comes in, the store
   receives it against the gate pass number without seeing what the guard
   wrote, invoices that are still to come, and the guard's scrap sales. */
import { useState } from 'react';
import { api, when, day, num, money, isoDay, type Uploaded } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, Qty, ItemPicker, FilePick, Tabs,
  useLoad, useAct, useSession, useCan, go, toast, type ItemLite
} from '../ui';

interface Dealer { id: number; name: string; location?: string }
interface GateLine { key: number; item?: ItemLite; material: string; qty: string }
let nextKey = 1;

/* --------------------------------------------------------------- guard -- */
export function Gate() {
  const can = useCan();
  const [tab, setTab] = useState<'new' | 'mine'>('new');
  const [saved, setSaved] = useState<{ code: string; kind: string } | null>(null);
  const [form, setForm] = useState(1);
  const mine = useLoad<{ entries: any[] }>('/gate');
  return (
    <Page title="Gate entry" back="#/">
      <Tabs value={tab} onChange={setTab} options={[['new', 'New delivery'], ['mine', 'My entries']]} />
      {tab === 'new' ? (
        <>
          {saved ? (
            <Card tone="ok">
              <span className="small">Saved. Gate pass</span>
              <div className="fig" role="status" style={{ fontSize: 44, lineHeight: 1.1 }}>{saved.code}</div>
              <span>{saved.kind === 'store' ? 'Tell the driver to take the delivery to the store.' : 'This entry is kept in your register.'}</span>
            </Card>
          ) : null}
          {can('guard', 'control')
            ? <GateForm key={form} onSaved={(e) => { setSaved(e); setForm((n) => n + 1); mine.reload(); window.scrollTo(0, 0); }} />
            : <Empty>Gate entries are made by the guard.</Empty>}
        </>
      ) : (
        <>
          <Loading state={mine} />
          {(mine.data?.entries || []).map((e) => <GateEntry key={e.id} e={e} onDone={mine.reload} />)}
          {mine.data && !mine.data.entries.length ? <Empty>You have not made a gate entry yet.</Empty> : null}
        </>
      )}
    </Page>
  );
}

function GateForm(p: { onSaved: (e: { code: string; kind: string }) => void }) {
  const vendors = useLoad<{ vendors: Dealer[] }>('/vendors');
  const [kind, setKind] = useState<'store' | 'other'>('store');
  const [note, setNote] = useState('');
  const [vendor, setVendor] = useState<Dealer | null>(null);
  const [typed, setTyped] = useState(false);
  const [dealer, setDealer] = useState('');
  const [invoice, setInvoice] = useState('');
  const [noInvoice, setNoInvoice] = useState(false);
  const [vehicle, setVehicle] = useState('');
  const [lines, setLines] = useState<GateLine[]>([]);
  const [choosing, setChoosing] = useState(false);
  const [picking, setPicking] = useState(false);
  const act = useAct();
  const set = (key: number, patch: Partial<GateLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const missing = kind === 'other' && !note.trim() ? 'Say what came in.'
    : !(vendor || (typed && dealer.trim())) ? 'Choose the dealer.'
    : !lines.length ? 'Add the material that came in.'
    : lines.some((l) => !l.item && !l.material.trim()) ? 'Type what the material is.'
    : lines.some((l) => !(Number(l.qty) > 0)) ? 'Type the quantity of each material.' : '';

  const save = () => act.run(async () => {
    const r = await api.post<{ entry: { id: number; code: string } }>('/gate', {
      kind, note: kind === 'other' ? note.trim() : '',
      vendor_id: vendor ? vendor.id : undefined, dealer: vendor ? undefined : dealer.trim(),
      invoice_no: noInvoice ? '' : invoice.trim(), no_invoice: noInvoice, vehicle_no: vehicle.trim(),
      lines: lines.map((l) => (l.item ? { item_id: l.item.id, qty: l.qty } : { material: l.material.trim(), qty: l.qty }))
    });
    p.onSaved({ code: r.entry.code, kind });
  });

  return (
    <>
      <Card title="What is it for?">
        <div className="secttiles">
          <button className={'sect' + (kind === 'store' ? ' on' : '')} onClick={() => setKind('store')}>For the store</button>
          <button className={'sect' + (kind === 'other' ? ' on' : '')} onClick={() => setKind('other')}>Something else</button>
        </div>
        {kind === 'other' ? <Field label="What came in?"><textarea className="inp" rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field> : null}
      </Card>

      <Card title="Dealer">
        {vendor ? (
          <div className="line">
            <div className="line-h">
              <div><div className="line-n">{vendor.name}</div>{vendor.location ? <div className="mute small">{vendor.location}</div> : null}</div>
              <button className="link" onClick={() => setChoosing(true)}>Change</button>
            </div>
          </div>
        ) : typed ? (
          <>
            <Field label="Dealer's name"><input className="inp" value={dealer} onChange={(e) => setDealer(e.target.value)} autoFocus /></Field>
            <button className="link" style={{ alignSelf: 'flex-start' }} onClick={() => { setTyped(false); setDealer(''); setChoosing(true); }}>Choose from the list instead</button>
          </>
        ) : (
          <div className="btnrow">
            <Btn big kind="dark" onClick={() => setChoosing(true)}>Choose the dealer</Btn>
            <Btn big kind="ghost" onClick={() => setTyped(true)}>Dealer not in the list</Btn>
          </div>
        )}
      </Card>

      <Card title="Material">
        {lines.map((l) => (
          <div className="line" key={l.key}>
            <div className="line-h">
              <div>{l.item ? <><div className="line-n">{l.item.name}</div><div className="mute small">{l.item.item_no}{l.item.slang ? ' · ' + l.item.slang : ''}</div></> : <div className="line-n">Material not in the list</div>}</div>
              <button className="link" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove</button>
            </div>
            {!l.item ? <Field label="What is it?"><input className="inp" value={l.material} onChange={(e) => set(l.key, { material: e.target.value })} /></Field> : null}
            <Field label="Quantity"><Qty value={l.qty} onChange={(v) => set(l.key, { qty: v })} unit={l.item?.unit} decimals={l.item ? l.item.decimals : true} /></Field>
          </div>
        ))}
        <div className="btnrow">
          <Btn big kind="dark" onClick={() => setPicking(true)}>Add material</Btn>
          <Btn big kind="ghost" onClick={() => setLines((ls) => ls.concat({ key: nextKey++, material: '', qty: '' }))}>Material not in the list</Btn>
        </div>
      </Card>

      <Card title="Invoice">
        <Field label="Invoice number" hint="You can leave it empty and add it later.">
          <input className="inp" value={invoice} onChange={(e) => { setInvoice(e.target.value); if (e.target.value) setNoInvoice(false); }} />
        </Field>
        <label className="check">
          <input type="checkbox" checked={noInvoice} onChange={(e) => { setNoInvoice(e.target.checked); if (e.target.checked) setInvoice(''); }} />
          <span>Came without invoice</span>
        </label>
      </Card>

      <Card title="Vehicle">
        <Field label="Vehicle number (if any)">
          <input className="inp" value={vehicle} autoCapitalize="characters" onChange={(e) => setVehicle(e.target.value.toUpperCase())} />
        </Field>
      </Card>

      <Btn big block kind="primary" busy={act.busy} disabled={!!missing} onClick={save}>Save gate entry</Btn>
      {missing ? <div className="mute small" style={{ textAlign: 'center' }}>{missing}</div> : null}

      {choosing ? <DealerSheet st={vendors} onClose={() => setChoosing(false)}
        onPick={(v) => { setVendor(v); setTyped(false); setDealer(''); setChoosing(false); }}
        onTyped={() => { setVendor(null); setTyped(true); setChoosing(false); }} /> : null}
      {picking ? <ItemPicker title="Which material?" exclude={lines.filter((l) => l.item).map((l) => l.item!.id)} onClose={() => setPicking(false)}
        onPick={(it) => { setLines((ls) => ls.concat({ key: nextKey++, item: it, material: '', qty: '' })); setPicking(false); }} /> : null}
    </>
  );
}

function DealerSheet(p: { st: { data: { vendors: Dealer[] } | null; loading: boolean; error: string; reload: () => void }; onPick: (v: Dealer) => void; onTyped: () => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = (p.st.data?.vendors || []).filter((v) => words.every((w) => (v.name + ' ' + (v.location || '')).toLowerCase().includes(w)));
  return (
    <Sheet title="Who is the dealer?" onClose={p.onClose} foot={<Btn big block kind="ghost" onClick={p.onTyped}>Dealer not in the list</Btn>}>
      <input className="inp search" placeholder="Search by name or place" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <Loading state={p.st} />
      <div className="list">
        {list.slice(0, 80).map((v) => <Row key={v.id} onClick={() => p.onPick(v)} title={v.name} sub={v.location || undefined} />)}
        {p.st.data && !list.length ? <Empty>No dealer matches “{q.trim()}”.</Empty> : null}
      </div>
    </Sheet>
  );
}

function GateEntry(p: { e: any; onDone: () => void }) {
  const e = p.e;
  const [adding, setAdding] = useState(false);
  const [invoice, setInvoice] = useState('');
  const act = useAct();
  const save = () => act.run(() => api.post(`/gate/${e.id}/invoice`, { invoice_no: invoice.trim() }), 'Invoice number saved').then((ok) => { if (ok) p.onDone(); });
  return (
    <Card>
      <div className="line-h">
        <div>
          <div className="fig" style={{ fontSize: 20 }}>{e.code}</div>
          <div className="mute small">{when(e.at)}</div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {e.kind === 'store'
            ? <>{e.received ? <Badge tone="ok">Received by store</Badge> : <Badge tone="warn">Waiting for store</Badge>}{e.closed_at ? <Badge>Closed</Badge> : <Badge tone="info">Open</Badge>}</>
            : <Badge>Not for the store</Badge>}
          {!e.invoice_no ? <Badge tone="bad">No invoice yet</Badge> : null}
        </div>
      </div>
      <div>
        <b>{e.vendor || e.dealer_text}</b>
        <div className="mute small">
          {e.invoice_no ? 'Invoice ' + e.invoice_no : e.no_invoice ? 'Came without invoice' : 'Invoice number not written'}{e.vehicle_no ? ' · ' + e.vehicle_no : ''}
        </div>
        {e.note ? <div className="small">{e.note}</div> : null}
      </div>
      <div className="small">
        {(e.lines || []).map((l: any, i: number) => <div key={i}><b>{num(l.qty)}</b> {l.unit || ''} {l.name || l.material_text}</div>)}
      </div>
      {!e.invoice_no ? (
        adding ? (
          <>
            <Field label="Invoice number"><input className="inp" value={invoice} onChange={(ev) => setInvoice(ev.target.value)} autoFocus /></Field>
            <div className="btnrow">
              <Btn big kind="primary" busy={act.busy} disabled={!invoice.trim()} onClick={save}>Save invoice number</Btn>
              <Btn big kind="ghost" onClick={() => setAdding(false)}>Not now</Btn>
            </div>
          </>
        ) : <Btn kind="dark" onClick={() => setAdding(true)}>Add invoice number</Btn>
      ) : null}
    </Card>
  );
}

/* --------------------------------------------------------------- store -- */
/* The store person sees gate pass numbers and times only. What the guard
   wrote down is never asked for here and never shown. */
interface Receivable { orders: any[]; gate: { id: number; code: string; at: string; no_invoice: boolean }[] }

export function Receive() {
  const s = useSession();
  const st = useLoad<Receivable>('/receivable', [s.unread]);
  const orders = st.data?.orders || [], gate = st.data?.gate || [];
  return (
    <Page title="Receive delivery" back="#/">
      <Loading state={st} />
      <Card title="Deliveries at the gate">
        <div className="list">
          {gate.map((g) => (
            <Row key={g.id} title={g.code} sub={'Came in ' + when(g.at)}
              right={g.no_invoice ? <Badge tone="warn">Came without invoice: collect it</Badge> : undefined} />
          ))}
          {st.data && !gate.length ? <Empty>No delivery is waiting at the gate.</Empty> : null}
        </div>
      </Card>
      <Card title="Orders on the way">
        <div className="list">
          {orders.map((o) => (
            <Row key={o.id} onClick={() => go('#/receive/' + o.id)} title={o.code}
              sub={<>{o.vendor}{o.expected_on ? ' · expected ' + day(o.expected_on) : ''}{o.vehicle_no ? ' · ' + o.vehicle_no : ''}{o.hub ? ' · ' + o.hub : ''}</>}
              right={<Badge tone="info">{o.lines.length} item{o.lines.length === 1 ? '' : 's'} still to come</Badge>} />
          ))}
          {st.data && !orders.length ? <Empty>No order is on its way.</Empty> : null}
        </div>
        {orders.length ? <span className="mute small">Tap the order that has arrived.</span> : null}
      </Card>
      <Btn big block kind="ghost" onClick={() => go('#/invoices')}>Invoices still to attach</Btn>
    </Page>
  );
}

export function ReceiveOrder(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<Receivable>('/receivable');
  const [gate, setGate] = useState<number | 'none' | null>(null);
  const [got, setGot] = useState<Record<number, { on: boolean; qty: string }>>({});
  const [mode, setMode] = useState<'have' | 'later'>('have');
  const [files, setFiles] = useState<Uploaded[]>([]);
  const [expected, setExpected] = useState('');
  const act = useAct();

  if (!st.data) return <Page title="Receive" back="#/receive"><Loading state={st} /></Page>;
  const o = st.data.orders.find((x) => x.id === p.id);
  if (!o) return <Page title="Receive" back="#/receive"><Empty>This order is not on its way.</Empty></Page>;

  const picks = o.lines.filter((l: any) => got[l.id]?.on && Number(got[l.id].qty) > 0);
  const tooMany = o.lines.find((l: any) => got[l.id]?.on && Number(got[l.id].qty) > l.balance);
  const missing = gate === null ? 'Choose the gate pass it came in on.'
    : !picks.length ? 'Tick what came, and type how much.'
    : tooMany ? 'Only ' + num(tooMany.balance) + ' ' + tooMany.unit + ' of ' + tooMany.name + ' is still to come.'
    : mode === 'have' && !files.length ? 'Take a photo of the invoice.'
    : mode === 'later' && !expected ? 'Give the date the invoice is expected.' : '';

  const save = () => act.run(async () => {
    const r = await api.post<{ receipt: { id: number; code: string; order_received: boolean } }>('/receive', {
      order_id: o.id,
      ...(gate === 'none' ? { no_gate: true } : { gate_id: gate }),
      lines: picks.map((l: any) => ({ order_line_id: l.id, qty: got[l.id].qty })),
      ...(mode === 'have' ? { invoice_file: files[0].id } : { invoice_expected: expected })
    });
    toast(r.receipt.code + ': received into stock. ' + (r.receipt.order_received ? 'The order is complete.' : 'Part of the order is still to come.'));
    s.refresh();
    go('#/receive');
  });

  return (
    <Page title={'Receive ' + o.code} sub={o.vendor} back="#/receive">
      <Card title="1. Which gate pass did it come in on?">
        <div className="secttiles">
          {st.data.gate.map((g) => (
            <button key={g.id} className={'sect' + (gate === g.id ? ' on' : '')} style={{ padding: '8px 6px' }} onClick={() => setGate(g.id)}>
              {g.code}<br /><span className="small" style={{ fontWeight: 600 }}>{when(g.at)}</span>
            </button>
          ))}
          <button className={'sect' + (gate === 'none' ? ' on' : '')} onClick={() => setGate('none')}>No gate pass</button>
        </div>
        {gate === 'none' ? <div className="alert warn">Receiving without a gate pass is recorded and will be looked into.</div> : null}
      </Card>

      <Card title="2. What came?">
        {o.lines.map((l: any) => {
          const g = got[l.id] || { on: false, qty: '' };
          return (
            <div className="line" key={l.id}>
              <label className="check">
                <input type="checkbox" checked={g.on} onChange={(e) => setGot((m) => ({ ...m, [l.id]: e.target.checked ? { on: true, qty: g.qty } : { on: false, qty: '' } }))} />
                <span>{l.name}<span className="mute small" style={{ display: 'block', fontWeight: 400 }}>{l.item_no}{l.slang ? ' · ' + l.slang : ''}</span></span>
              </label>
              <Field label="Quantity received" hint={'Sent: ' + num(l.revised_qty) + (l.received ? ', already received: ' + num(l.received) : '') + ', still to come: ' + num(l.balance) + ' ' + l.unit}>
                <Qty value={g.qty} onChange={(v) => setGot((m) => ({ ...m, [l.id]: { on: v !== '', qty: v } }))} unit={l.unit} decimals={l.decimals} max={l.balance} />
              </Field>
              {g.on && Number(g.qty) > l.balance ? <div className="alert bad small">Only {num(l.balance)} {l.unit} is still to come.</div> : null}
            </div>
          );
        })}
        {!o.lines.length ? <Empty>Nothing is still to come on this order.</Empty> : null}
        <span className="mute small">Leave an item unticked if it did not come.</span>
      </Card>

      <Card title="3. Invoice">
        <Tabs value={mode} onChange={setMode} options={[['have', 'I have the invoice'], ['later', 'Invoice will come later']]} />
        {mode === 'have'
          ? <FilePick kind="invoice" files={files} onChange={setFiles} max={1} label="Invoice photo" />
          : <Field label="Invoice expected on" hint="You will be reminded on that day."><input className="inp" type="date" min={isoDay()} value={expected} onChange={(e) => setExpected(e.target.value)} /></Field>}
      </Card>

      {can('store') ? (
        <>
          <Btn big block kind="primary" busy={act.busy} disabled={!!missing} onClick={save}>Receive into stock</Btn>
          {missing ? <div className="mute small" style={{ textAlign: 'center' }}>{missing}</div> : null}
        </>
      ) : null}
    </Page>
  );
}

/* ------------------------------------------------------------ invoices -- */
export function Invoices() {
  const s = useSession(), can = useCan();
  const st = useLoad<{ receipts: any[] }>('/invoices', [s.unread]);
  const list = st.data?.receipts || [];
  return (
    <Page title="Invoices due" back="#/">
      <Loading state={st} />
      {list.map((r) => <InvoiceDue key={r.id} r={r} attach={can('store')} onDone={() => { st.reload(); s.refresh(); }} />)}
      {st.data && !list.length ? <Empty>Every receipt has its invoice.</Empty> : null}
    </Page>
  );
}

function InvoiceDue(p: { r: any; attach: boolean; onDone: () => void }) {
  const r = p.r;
  const [files, setFiles] = useState<Uploaded[]>([]);
  const act = useAct();
  const late = !!r.invoice_expected && isoDay(new Date(r.invoice_expected)) < isoDay();
  const save = () => act.run(() => api.post(`/receipts/${r.id}/invoice`, { file: files[0].id }), 'Invoice attached to ' + r.code).then((ok) => { if (ok) p.onDone(); });
  return (
    <Card tone={late ? 'warn' : undefined}>
      <div className="line-h">
        <div>
          <div className="line-n">{r.code}</div>
          <div className="mute small">{r.order_code} · {r.vendor}</div>
        </div>
        {late ? <Badge tone="bad">Late</Badge> : null}
      </div>
      <div className="small">
        <b>Expected {day(r.invoice_expected)}</b>
        <span className="mute"> · received {when(r.at)} by {r.received_by}{r.gate_pass ? ' · gate pass ' + r.gate_pass : ''}</span>
      </div>
      {p.attach ? (
        <>
          <FilePick kind="invoice" files={files} onChange={setFiles} max={1} label="Attach invoice photo" />
          {files.length ? <Btn big block kind="primary" busy={act.busy} onClick={save}>Save this invoice</Btn> : null}
        </>
      ) : null}
    </Card>
  );
}

/* ---------------------------------------------------------- scrap sale -- */
export function ScrapSale() {
  const can = useCan();
  const items = useLoad<{ scrap: { id: number; name: string; unit: string }[] }>('/scrap');
  const sales = useLoad<{ sales: any[] }>('/scrap/sales');
  const [item, setItem] = useState(0);
  const [buyer, setBuyer] = useState('');
  const [qty, setQty] = useState('');
  const [rate, setRate] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState('');
  const [done, setDone] = useState<{ code: string; total: number } | null>(null);
  const chosen = (items.data?.scrap || []).find((x) => x.id === item);
  const total = Math.round(Number(qty || 0) * Number(rate || 0) * 100) / 100;
  const ready = !!chosen && !!buyer.trim() && Number(qty) > 0 && rate !== '' && isFinite(Number(rate));

  /* A refused sale has to stay on the page for the guard to read, so this one save is handled here. */
  const save = async () => {
    if (busy) return;
    setBusy(true); setRefused(''); setDone(null);
    try {
      const r = await api.post<{ sale: { id: number; code: string; total: number } }>('/scrap/sale', { scrap_item_id: item, buyer: buyer.trim(), qty, rate });
      setDone({ code: r.sale.code, total: r.sale.total });
      setItem(0); setBuyer(''); setQty(''); setRate('');
      sales.reload();
      window.scrollTo(0, 0);
    } catch (e: any) {
      if (e && e.message !== 'leaving') { setRefused(String(e.message || e)); toast(String(e.message || e), true); }
    } finally { setBusy(false); }
  };

  return (
    <Page title="Scrap sale" back="#/">
      {done ? (
        <Card tone="ok">
          <span className="small">Sale saved</span>
          <div className="fig" role="status" style={{ fontSize: 32, lineHeight: 1.1 }}>{done.code}</div>
          <span>Collect <b>{money(done.total)}</b> from the buyer.</span>
        </Card>
      ) : null}
      <Loading state={items} />
      {can('guard', 'control') ? (
        <>
          <Card title="What is being sold?">
            <div className="secttiles">
              {(items.data?.scrap || []).map((x) => (
                <button key={x.id} className={'sect' + (item === x.id ? ' on' : '')} onClick={() => { setItem(x.id); setRefused(''); }}>{x.name}</button>
              ))}
            </div>
            {items.data && !items.data.scrap.length ? <Empty>No scrap item has been set up yet.</Empty> : null}
          </Card>
          <Card title="The sale">
            <Field label="Buyer's name"><input className="inp" value={buyer} onChange={(e) => setBuyer(e.target.value)} /></Field>
            <Field label="Quantity"><Qty value={qty} onChange={(v) => { setQty(v); setRefused(''); }} unit={chosen?.unit} decimals /></Field>
            <Field label={'Rate for one ' + (chosen?.unit || 'unit') + ' (₹)'}>
              <input className="inp" inputMode="decimal" placeholder="0" value={rate} onChange={(e) => setRate(e.target.value.replace(/[^0-9.]/g, ''))} />
            </Field>
            <div className="alert">
              <div className="fig" style={{ fontSize: 26 }}>Total {money(total)}</div>
              <div className="small">Worked out for you: quantity × rate. You do not type it.</div>
            </div>
          </Card>
          {refused ? <div className="alert bad" role="alert"><b>Not saved.</b> {refused}</div> : null}
          <Btn big block kind="primary" busy={busy} disabled={!ready} onClick={save}>Save the sale</Btn>
        </>
      ) : <Empty>Scrap is sold by the guard.</Empty>}

      <Card title="My sales">
        <Loading state={sales} />
        <div className="list">
          {(sales.data?.sales || []).map((x) => (
            <Row key={x.code} title={<>{x.code} · {x.name}</>}
              sub={<>{x.buyer} · {num(x.qty)} {x.unit} × {money(x.rate)} · {when(x.at)}</>}
              right={<span className="stockfig">{money(x.total)}</span>} />
          ))}
          {sales.data && !sales.data.sales.length ? <Empty>No sale yet.</Empty> : null}
        </div>
      </Card>
    </Page>
  );
}
