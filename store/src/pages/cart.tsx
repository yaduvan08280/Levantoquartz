/* The store person's purchase list: what to buy, sent to purchase with one
   button, and what became of every list that was sent. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, when, num } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, ReasonSheet, Qty, ItemSearch, KV,
  useLoad, useAct, useSession, useCan, go, toast, statusTone, statusWord
} from '../ui';
import { Scanner, useScanner, useScanSwitch, ScanSwitch, say as scanSaid } from '../scan';
import { Grid, useWide, type Col } from '../grid';

const say = (e: any) => { if (e && e.message !== 'leaving') toast(String(e.message || e), true); };
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's');

/* ------------------------------------------------------------ the list -- */
export function Cart() {
  const st = useLoad<{ cart: any[] }>('/cart');
  const act = useAct();
  const [qtys, setQtys] = useState<Record<number, string>>({});
  const [sheet, setSheet] = useState<'recommended' | 'scan' | null>(null);
  const [addText, setAddText] = useState('');
  const [scanOn, setScanOn] = useScanSwitch(false);
  const [note, setNote] = useState('');
  const [scanBusy, setScanBusy] = useState(false);
  const [scanErr, setScanErr] = useState('');
  /* What the server holds for each line, the saves on their way (one after another), and the saves still waiting. */
  const saved = useRef<Record<number, string>>({});
  const queue = useRef<Promise<void>>(Promise.resolve());
  const timers = useRef<Record<number, number>>({});
  const latest = useRef(qtys);
  latest.current = qtys;
  const lines = st.data?.cart || [];

  /* A line seen for the first time shows the quantity the server has; after that, what was typed here stands. */
  useEffect(() => {
    if (!st.data) return;
    const fresh: Record<number, string> = {};
    for (const l of st.data.cart) if (saved.current[l.item_id] === undefined) { fresh[l.item_id] = num(l.qty); saved.current[l.item_id] = fresh[l.item_id]; }
    if (Object.keys(fresh).length) setQtys((q) => ({ ...fresh, ...q }));
  }, [st.data]);

  const save = (itemId: number, v: string): Promise<void> => {
    window.clearTimeout(timers.current[itemId]);
    delete timers.current[itemId];
    const before = saved.current[itemId];
    if (before === undefined || v === before || !(Number(v) > 0)) return queue.current.catch(() => undefined);
    saved.current[itemId] = v;
    const job = queue.current.catch(() => undefined).then(() => api.post('/cart', { item_id: itemId, qty: v })).then(
      () => undefined,
      (e) => { if (saved.current[itemId] === v) saved.current[itemId] = before; throw e; });
    queue.current = job;
    return job;
  };
  const setQty = (itemId: number, v: string) => {
    setQtys((q) => ({ ...q, [itemId]: v }));
    window.clearTimeout(timers.current[itemId]);
    timers.current[itemId] = window.setTimeout(() => { save(itemId, v).catch(say); }, 700);
  };
  /* Leaving the page with a quantity just typed: it is still saved. */
  useEffect(() => () => {
    for (const id of Object.keys(timers.current)) save(Number(id), latest.current[Number(id)] || '').catch(() => undefined);
  }, []);                                          // eslint-disable-line react-hooks/exhaustive-deps

  const add = (itemId: number) => act.run(async () => {
    await api.post('/cart', { item_id: itemId, source: 'manual' });
    setSheet(null); st.reload();
  }, 'Added. Type the quantity.');
  const remove = (itemId: number) => act.run(async () => {
    window.clearTimeout(timers.current[itemId]);
    delete timers.current[itemId];
    await queue.current.catch(() => undefined);
    await api.post('/cart/remove', { item_id: itemId });
    delete saved.current[itemId];
    setQtys((q) => { const next = { ...q }; delete next[itemId]; return next; });
    st.reload();
  });
  const onCode = async (barcode: string) => {
    if (scanBusy) return;
    setScanErr(''); setScanBusy(true);
    try {
      const r = await api.post<{ added: string[] }>('/cart/scan', { barcode });
      if (r.added.length) scanSaid('ok', 'Added to the purchase list', r.added.slice(0, 4).join(', ') + (r.added.length > 4 ? ' and ' + (r.added.length - 4) + ' more' : ''));
      else scanSaid('warn', 'Nothing added', 'Nothing on that label is in use.');
      st.reload();
    } catch (e: any) { if (e && e.message !== 'leaving') { scanSaid('bad', 'Not added', String(e.message || e)); setScanErr(String(e.message || e)); } }
    setScanBusy(false);
  };
  useScanner(scanOn && sheet !== 'scan', onCode);
  const send = () => act.run(async () => {
    for (const l of lines) await save(l.item_id, qtys[l.item_id] || '');
    const r = await api.post<{ list: { id: number; code: string } }>('/cart/send', { note });
    toast(r.list.code + ' sent to purchase');
    go('#/lists/' + r.list.id);
  });

  const blank = lines.filter((l) => !(Number(qtys[l.item_id]) > 0)).length;
  return (
    <Page title="Purchase list" sub="What the store needs bought" back="#/">
      <Loading state={st} />
      <Card title="Items to buy">
        {lines.length ? (
          <Grid rows={lines} rowKey={(l) => l.item_id}
            cols={[
              { head: 'Item', val: (l) => l.name, cell: (l) => <><b>{l.name}</b>{l.min_qty > 0 && l.available < l.min_qty ? <> <Badge tone="bad">Low</Badge></> : null}</>, w: 180 },
              { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
              { head: 'Called', val: (l) => l.slang, cell: (l) => l.slang || <span className="mute">-</span> },
              { head: 'In stock', num: true, val: (l) => Number(l.on_hand) || 0, cell: (l) => <>{num(l.on_hand)} <span className="mute">{l.unit}</span></> },
              { head: 'On order', num: true, val: (l) => Number(l.on_order) || 0, cell: (l) => (l.on_order > 0 ? num(l.on_order) : <span className="mute">-</span>) },
              { head: 'Keep between', num: true, cell: (l) => (l.max_qty > 0 ? num(l.min_qty) + ' and ' + num(l.max_qty) : l.min_qty > 0 ? 'at least ' + num(l.min_qty) : <span className="mute">-</span>), nowrap: true },
              { head: 'Quantity to buy', num: true, cell: (l) => (
                <div onBlur={() => { save(l.item_id, latest.current[l.item_id] || '').catch(say); }}>
                  <Qty value={qtys[l.item_id] || ''} onChange={(v) => setQty(l.item_id, v)} unit={l.unit} decimals={l.decimals} />
                </div>
              ) },
              { head: '', num: true, cell: (l) => <button className="link" onClick={() => remove(l.item_id)}>Remove</button> }
            ]}
            phone={(l) => (
          <div className="line">
              <div className="line-h">
                <div>
                  <div className="line-n">{l.name}</div>
                  <div className="mute small">{l.item_no}{l.slang ? ' · ' + l.slang : ''}</div>
                  <div className="mute small">
                    In stock {num(l.on_hand)} {l.unit} · on order {num(l.on_order)}
                    {l.min_qty > 0 && l.available < l.min_qty ? <> <Badge tone="bad">Low</Badge></> : null}
                  </div>
                </div>
                <button className="link" onClick={() => remove(l.item_id)}>Remove</button>
              </div>
              <div onBlur={() => { save(l.item_id, latest.current[l.item_id] || '').catch(say); }}>
                <Field label="Quantity to buy" hint={l.max_qty > 0 ? 'Keep between ' + num(l.min_qty) + ' and ' + num(l.max_qty) + ' ' + l.unit : l.min_qty > 0 ? 'Keep at least ' + num(l.min_qty) + ' ' + l.unit : undefined}>
                  <Qty value={qtys[l.item_id] || ''} onChange={(v) => setQty(l.item_id, v)} unit={l.unit} decimals={l.decimals} />
                </Field>
              </div>
            </div>
              )} />
        ) : null}
        {st.data && !lines.length ? <Empty>Nothing on the list yet. Add what needs buying.</Empty> : null}
        <div className="topline">
          <ItemSearch text={addText} onText={setAddText} exclude={lines.map((l) => l.item_id)} placeholder="Add an item: type its name or number"
            onPick={(it) => { setAddText(''); add(it.id); }} />
          <Btn kind="ghost" onClick={() => setSheet('recommended')}>Recommended</Btn>
          <ScanSwitch on={scanOn} onChange={setScanOn} />
          <button type="button" className="btn btn-ghost only-phone" onClick={() => { setScanErr(''); setSheet('scan'); }}>Scan with camera</button>
        </div>
        <div className="mute small">{scanOn
          ? 'Scanner activated: scan a shelf label or an item label and it is added here. Every quantity is typed by hand.'
          : 'Type in the box to add an item, or press Scan and scan shelf or item labels. Every quantity is typed by hand.'}</div>
      </Card>

      {lines.length ? (
        <>
          <Card>
            <Field label="Note for purchase (optional)"><input className="inp" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Anything they should know" /></Field>
          </Card>
          {blank ? <div className="alert warn">Type the quantity for {plural(blank, 'more item')} before sending.</div> : null}
          <Btn big block kind="primary" busy={act.busy} disabled={blank > 0} onClick={send}>Send to purchase · {plural(lines.length, 'item')}</Btn>
        </>
      ) : null}
      <Btn block kind="ghost" onClick={() => go('#/lists')}>Lists I sent</Btn>

      {sheet === 'recommended' ? <Recommended onClose={() => setSheet(null)} onAdded={st.reload} /> : null}
      {sheet === 'scan' ? <Scanner title="Scan shelves" hint="Scan a shelf label or an item label" onClose={() => setSheet(null)} onCode={onCode} busy={scanBusy} error={scanErr} /> : null}
    </Page>
  );
}

/** Items below their minimum, and those given out most often. */
function Recommended(p: { onClose: () => void; onAdded: () => void }) {
  const st = useLoad<{ items: any[] }>('/cart/recommended');
  const act = useAct();
  const [gone, setGone] = useState<number[]>([]);
  const items = (st.data?.items || []).filter((i) => !gone.includes(i.item_id));
  const add = (i: any) => act.run(async () => {
    await api.post('/cart', { item_id: i.item_id, source: 'recommended', qty: i.suggest > 0 ? i.suggest : undefined });
    setGone((g) => g.concat(i.item_id));
    p.onAdded();
  });
  return (
    <Sheet title="Recommended" onClose={p.onClose}>
      <div className="mute small">Items below their minimum, and items given out often this month. Check the quantity after adding.</div>
      <Loading state={st} />
      <div className="list">
        {items.map((i) => (
          <Row key={i.item_id} title={i.name}
            sub={<>
              {i.item_no} · in stock {num(i.on_hand)} {i.unit} · on order {num(i.on_order)}<br />
              {i.low ? <Badge tone="bad">Low</Badge> : <>Used {plural(i.times, 'time')} this month</>}
              {i.suggest > 0 ? <> · suggested {num(i.suggest)} {i.unit}</> : null}
            </>}
            right={<Btn small kind="primary" disabled={act.busy} onClick={() => add(i)}>Add</Btn>} />
        ))}
        {st.data && !items.length ? <Empty>Nothing to recommend right now.</Empty> : null}
      </div>
    </Sheet>
  );
}

/* ------------------------------------------------------- lists I sent -- */
const DASH = <span className="mute">-</span>;
/* A screen's main list stands on its own on a computer, as the item list does; on a phone it stays in its card. */
function Listing(p: { children: ReactNode }) {
  const wide = useWide();
  return wide ? <>{p.children}</> : <Card>{p.children}</Card>;
}

export function Lists() {
  const s = useSession(), can = useCan();
  const st = useLoad<{ lists: any[] }>('/lists', [s.unread]);
  const lists = st.data?.lists || [];
  const all = can('purchase', 'store_manager');
  const cols: Col<any>[] = [
    { head: 'List', val: (l) => l.code, cell: (l) => <span className="code">{l.code}</span>, nowrap: true },
    { head: 'Sent by', val: (l) => l.sent_by, cell: (l) => <b>{l.sent_by}</b> },
    { head: 'Sent', val: (l) => new Date(l.sent_at).getTime(), cell: (l) => when(l.sent_at), nowrap: true },
    { head: 'Items', num: true, val: (l) => Number(l.lines) || 0, cell: (l) => <span className="fig">{num(l.lines)}</span> },
    { head: 'To order', num: true, val: (l) => Number(l.pending) || 0, cell: (l) => num(l.pending) },
    { head: 'Received', num: true, val: (l) => Number(l.received) || 0, cell: (l) => num(l.received) }
  ];
  return (
    <Page title={all ? 'Purchase lists' : 'Lists I sent'} back>
      <Loading state={st} />
      {st.data ? (
        <Listing>
          <Grid rows={lists} cols={cols} rowKey={(l) => l.id} noun="lists" onOpen={(l) => go('#/lists/' + l.id)}
            empty={<Empty>{all ? 'No purchase list has been sent yet.' : 'You have not sent a purchase list yet.'}</Empty>}
            phone={(l) => (
              <Row onClick={() => go('#/lists/' + l.id)} title={l.code}
                sub={<>Sent by {l.sent_by}<br />{plural(l.lines, 'item')} · {l.pending} to order · {l.received} received</>}
                right={<span className="mute small">{when(l.sent_at)}</span>} />
            )} />
        </Listing>
      ) : null}
    </Page>
  );
}

/* ------------------------------------------------------------ one list -- */
export function ListView(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<{ list: any }>('/lists/' + p.id, [s.unread]);
  const [drop, setDrop] = useState<any>(null);
  const wide = useWide();
  const list = st.data?.list;
  const buyer = can('purchase');
  /* On a computer: one item to a line. Its orders stand one under the other, the same in each of their three columns. */
  const orders = (l: any): any[] => l.orders || [];
  const cols: Col<any>[] = [
    { head: 'Item', val: (l) => l.name, cell: (l) => <b>{l.name}</b>, w: 170 },
    { head: 'Item no.', val: (l) => l.item_no, cell: (l) => <span className="code">{l.item_no}</span>, nowrap: true },
    { head: 'Asked', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => <><span className="fig">{num(l.qty)}</span> <span className="mute">{l.unit}</span></> },
    {
      head: 'Order', nowrap: true, cell: (l) => (orders(l).length
        ? orders(l).map((o) => <div key={o.order_id}>{buyer ? <button className="link" onClick={() => go('#/orders/' + o.order_id)}>{o.code}</button> : <b>{o.code}</b>}</div>)
        : l.status === 'pending' ? <span className="mute">Not ordered yet.</span> : DASH)
    },
    { head: 'Order status', nowrap: true, cell: (l) => (orders(l).length ? orders(l).map((o) => <div key={o.order_id}>{statusWord(o.status)}</div>) : DASH) },
    {
      head: 'Received', nowrap: true, cell: (l) => (orders(l).length
        ? orders(l).map((o) => <div key={o.order_id}>{num(o.received)} of {num(o.qty)} {l.unit}{o.line_status === 'cancelled' ? <span className="mute"> · the rest is not coming</span> : null}</div>)
        : DASH)
    },
    {
      head: 'Still to order', num: true, val: (l) => (orders(l).length > 0 && l.open_qty > 0 ? Number(l.open_qty) : null),
      cell: (l) => (orders(l).length > 0 && l.open_qty > 0 ? <>{num(l.open_qty)} <span className="mute">{l.unit}</span></> : DASH)
    },
    {
      head: 'Will not be bought', w: 150,
      cell: (l) => (l.dropped > 0 ? <>{num(l.dropped)} {l.unit}<small style={{ overflowWrap: 'anywhere' }}>{l.cancel_reason}</small></> : DASH)
    },
    { head: 'Status', val: (l) => statusWord(l.status), cell: (l) => <Badge tone={statusTone(l.status)}>{statusWord(l.status)}</Badge>, nowrap: true },
    { head: '', num: true, hide: !buyer, cell: (l) => (l.open_qty > 0 ? <Btn small kind="ghost" onClick={() => setDrop(l)}>Will not buy the rest</Btn> : null) }
  ];
  if (!list) return <Page title="Purchase list" back><Loading state={st} /></Page>;
  return (
    <Page title={list.code} sub={'Sent by ' + list.sent_by} back>
      <Card>
        <KV k="Sent by">{list.sent_by}</KV>
        <KV k="Sent">{when(list.sent_at)}</KV>
        {list.note ? <KV k="Note">{list.note}</KV> : null}
      </Card>
      <Card title="Items">
        {/* On a phone the lines stay the cards they were: the grid's own phone list would set the cards edge to edge. */}
        {wide ? <Grid rows={list.lines} cols={cols} rowKey={(l) => l.id} tone={(l) => (l.dropped > 0 ? 'warn' : undefined)} /> : list.lines.map((l: any) => {
          const orders: any[] = l.orders || [];
          return (
            <div className="line" key={l.id}>
              <div className="line-h">
                <div>
                  <div className="line-n">{l.name}</div>
                  <div className="mute small">{l.item_no}</div>
                </div>
                <div style={{ textAlign: 'right', flex: 'none' }}>
                  <div className="fig" style={{ fontSize: 20 }}>{num(l.qty)} <small className="mute">{l.unit}</small></div>
                  <Badge tone={statusTone(l.status)}>{statusWord(l.status)}</Badge>
                </div>
              </div>
              {orders.map((o) => (
                <div className="small" key={o.order_id}>
                  {buyer ? <button className="link" onClick={() => go('#/orders/' + o.order_id)}>{o.code}</button> : <b>{o.code}</b>}
                  {' '}· {statusWord(o.status)} · received {num(o.received)} of {num(o.qty)} {l.unit}{o.line_status === 'cancelled' ? ' · the rest is not coming' : ''}
                </div>
              ))}
              {!orders.length && l.status === 'pending' ? <div className="mute small">Not ordered yet.</div> : null}
              {orders.length > 0 && l.open_qty > 0 ?<div className="mute small">{num(l.open_qty)} {l.unit} still to order.</div> : null}
              {l.dropped > 0 ? <div className="alert warn small">{num(l.dropped)} {l.unit} will not be bought: {l.cancel_reason}</div> : null}
              {buyer && l.open_qty > 0 ? <Btn small kind="ghost" onClick={() => setDrop(l)}>Will not buy the rest</Btn> : null}
            </div>
          );
        })}
      </Card>
      {drop ? (
        <ReasonSheet title={'Will not buy ' + num(drop.open_qty) + ' ' + drop.unit} label="Why will it not be bought?" button="Will not buy the rest" kind="bad"
          onClose={() => setDrop(null)} onSubmit={(reason) => api.post(`/list-lines/${drop.id}/drop`, { reason }).then(() => { toast('Recorded'); st.reload(); })}>
          <div className="alert">{drop.name}: {num(drop.open_qty)} {drop.unit} of {num(drop.qty)} asked is not on an order.</div>
        </ReasonSheet>
      ) : null}
    </Page>
  );
}
