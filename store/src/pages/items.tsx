/* The item master: finding items and their stock, one item's record and
   ledger, adding and importing items, labels to print, and shelves. */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, when, day, num, money } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, Sheet, ReasonSheet, Qty, Tabs, KV,
  useLoad, useAct, useCan, go, query, toast
} from '../ui';
import { QR } from '../scan';
import { Grid, useWide, type Col } from '../grid';

const UNITS = ['pcs', 'kg', 'litre', 'metre', 'box', 'set', 'pair', 'roll', 'bag', 'can'];
const MOVE: Record<string, string> = { opening: 'Opening', issue: 'Issue', return: 'Return', receipt: 'Receipt', manual: 'Manual adjustment', audit: 'Audit adjustment' };
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const digits = (v: string, decimals = false) => v.replace(decimals ? /[^0-9.]/g : /[^0-9]/g, '');

/* --------------------------------------------------------------- list -- */
export function Items() {
  const can = useCan();
  const manager = can('store_manager');
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [low, setLow] = useState(false);
  const [all, setAll] = useState(false);
  useEffect(() => { const id = setTimeout(() => setDebounced(q.trim()), 250); return () => clearTimeout(id); }, [q]);
  const st = useLoad<{ items: any[] }>('/items?limit=2000&q=' + encodeURIComponent(debounced) + (low ? '&low=1' : '') + (all ? '&all=1' : ''));
  const items = st.data?.items || [];
  const opens = can('store', 'store_manager', 'purchase', 'approver');
  const stock = items.some((i) => i.available !== undefined);          // people who only raise indents are not shown stock
  const isLow = (i: any) => i.min_qty > 0 && i.available < i.min_qty;
  const state = (i: any) => (i.active === false ? 'Out of use' : isLow(i) ? 'Low' : 'In stock');
  const cols: Col<any>[] = [
    { head: 'Item no.', val: (i) => i.item_no, cell: (i) => <span className="code">{i.item_no}</span>, nowrap: true },
    { head: 'Item name', val: (i) => i.name, cell: (i) => <b>{i.name}</b>, w: 170 },
    { head: 'Called', val: (i) => i.slang, cell: (i) => i.slang || <span className="mute">-</span>, w: 110 },
    { head: 'Unit', val: (i) => i.unit, cell: (i) => i.unit },
    { head: 'Shelf', val: (i) => i.shelf, cell: (i) => i.shelf || <span className="mute">-</span>, nowrap: true },
    { head: 'Minimum', num: true, hide: !stock, val: (i) => Number(i.min_qty) || 0, cell: (i) => num(i.min_qty) },
    { head: 'Maximum', num: true, hide: !stock, val: (i) => Number(i.max_qty) || 0, cell: (i) => num(i.max_qty) },
    { head: 'In stock', num: true, hide: !stock, val: (i) => Number(i.on_hand) || 0, cell: (i) => <>{num(i.on_hand)}{i.reserved > 0 ? <small>{num(i.reserved)} held</small> : null}</> },
    { head: 'Available', num: true, hide: !stock, val: (i) => Number(i.available) || 0, cell: (i) => <span className="fig">{num(i.available)}</span> },
    { head: 'Leaves scrap', hide: !stock, val: (i) => i.scrap_name,
      cell: (i) => (i.scrap_name ? <>{i.scrap_name}<small>{num(i.scrap_out)} {i.scrap_unit} per {num(i.scrap_per)} {i.unit}</small></> : <span className="mute">-</span>) },
    { head: 'Status', hide: !stock, val: state, cell: (i) => <Badge tone={i.active === false ? undefined : isLow(i) ? 'warn' : 'ok'}>{state(i)}</Badge>, nowrap: true }
  ];
  return (
    <Page title="Items and stock" sub="Every item the store keeps, and how much of it there is" back="#/"
      action={manager ? (
        <>
          <Btn kind="ghost" onClick={() => go('#/shelves')}>Shelves</Btn>
          <Btn kind="ghost" onClick={() => go('#/labels')}>Labels</Btn>
          <Btn kind="dark" onClick={() => go('#/items/import')}>Import</Btn>
          <Btn kind="primary" onClick={() => go('#/items/new')}>New item</Btn>
        </>
      ) : undefined}>
      <div className="toolbar noprint">
        <div className="search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.500-3.500" /></svg>
          <input className="search-in" placeholder="Number, name or what you call it" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" spellCheck={false} />
        </div>
        <label className="check"><input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} /><span>Low stock only</span></label>
        {manager ? <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /><span>Also show items taken out of use</span></label> : null}
      </div>
      <Loading state={st} />
      {st.data ? (
        <Grid rows={items} cols={cols} rowKey={(i) => i.id} noun="items" onOpen={opens ? (i) => go('#/items/' + i.id) : undefined}
          tone={(i) => (i.active === false ? 'dim' : undefined)}
          empty={low ? 'Nothing is low on stock.' : debounced ? 'Nothing matches “' + debounced + '”.' : 'There are no items yet.'}
          phone={(i) => (
            <Row onClick={opens ? () => go('#/items/' + i.id) : undefined}
              title={<>{i.name}{isLow(i) ? <> <Badge tone="warn">Low</Badge></> : null}{i.active === false ? <> <Badge>Out of use</Badge></> : null}</>}
              sub={[i.item_no, i.slang, i.shelf ? 'Shelf ' + i.shelf : ''].filter(Boolean).join(' · ')}
              right={i.available !== undefined ? (
                <>
                  <span className="stockfig">{num(i.available)} <small>{i.unit}</small></span>
                  {i.reserved > 0 ? <span className="mute small">of {num(i.on_hand)}, {num(i.reserved)} held</span> : null}
                </>
              ) : undefined} />
          )} />
      ) : null}
    </Page>
  );
}

/* ----------------------------------------------------------- one item -- */
/** A date as a number, for a column to be sorted by. */
const stamp = (v: unknown): number | null => (v ? new Date(String(v)).getTime() : null);
const DASH = <span className="mute">-</span>;
const Figure = (p: { label: string; value: unknown; unit: string; strong?: boolean }) => (
  <div style={{ textAlign: 'center', minWidth: 0 }}>
    <div className="fig" style={{ fontSize: p.strong ? 28 : 22 }}>{num(p.value)}</div>
    <div className="mute small">{p.label}</div>
    <div className="mute small">{p.unit}</div>
  </div>
);

export function ItemView(p: { id: number }) {
  const can = useCan();
  const manager = can('store_manager'), control = can('control');
  const st = useLoad<{ item: any; ledger: any[]; rule?: { factor: number; min_above: number } | null }>('/items/' + p.id);
  const prices = useLoad<{ prices: any[] }>(can('purchase', 'approver', 'store_manager') ? '/items/' + p.id + '/prices' : null);
  const usage = useLoad<{ usage: any[] }>(control ? '/items/' + p.id + '/usage' : null);
  const [sheet, setSheet] = useState<'edit' | 'adjust' | 'opening' | 'cancel' | null>(null);
  const act = useAct();
  const it = st.data?.item;

  if (!it) return <Page title="Item" back><Loading state={st} /></Page>;
  const ledger = st.data!.ledger || [];
  const isLow = it.min_qty > 0 && it.available < it.min_qty;
  const saved = () => { setSheet(null); st.reload(); };
  return (
    <Page title={it.name} sub={it.item_no + (it.slang ? ' · ' + it.slang : '')} back>
      <Card tone={isLow ? 'warn' : undefined}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, alignItems: 'end' }}>
          <Figure label="Total" value={it.on_hand} unit={it.unit} />
          <Figure label="Held for breakdowns" value={it.reserved} unit={it.unit} />
          <Figure label="Available" value={it.available} unit={it.unit} strong />
        </div>
        {isLow ? <div className="small">Low: below the minimum of {num(it.min_qty)} {it.unit}.</div> : null}
        {!it.active ? <div className="alert bad small">Taken out of use{it.cancel_reason ? ': ' + it.cancel_reason : ''}</div> : null}
      </Card>

      {manager ? (
        <div className="btnrow noprint">
          <Btn big kind="primary" onClick={() => setSheet('adjust')}>Adjust stock</Btn>
          {!ledger.length ? <Btn big kind="dark" onClick={() => setSheet('opening')}>Set opening stock</Btn> : null}
          <Btn big kind="ghost" onClick={() => setSheet('edit')}>Edit</Btn>
          {it.active ? <Btn big kind="ghost" onClick={() => go('#/labels?ids=' + p.id)}>Print label</Btn> : null}
          {it.active
            ? <Btn big kind="ghost" onClick={() => setSheet('cancel')}>Take out of use</Btn>
            : <Btn big kind="ok" busy={act.busy} onClick={() => act.run(() => api.post(`/items/${p.id}/cancel`, { restore: true }), it.name + ' is back in use').then((ok) => { if (ok) st.reload(); })}>Put back in use</Btn>}
        </div>
      ) : null}

      <Card title="Details">
        <KV k="Item number">{it.item_no}</KV>
        <KV k="What people call it">{it.slang || 'Not given'}</KV>
        <KV k="Unit">{it.unit}{it.decimals ? ' (can be issued in parts)' : ''}</KV>
        <KV k="Minimum">{it.min_qty > 0 ? num(it.min_qty) + ' ' + it.unit : 'Not set'}</KV>
        <KV k="Maximum">{it.max_qty > 0 ? num(it.max_qty) + ' ' + it.unit : 'Not set'}</KV>
        <KV k="Lead time">{it.lead_days ? it.lead_days + (it.lead_days === 1 ? ' day' : ' days') : 'Not set'}</KV>
        <KV k="Shelf">{it.shelf || 'Not set'}</KV>
        <KV k="Quotation needed">{it.needs_quotation ? 'Yes' : 'No'}</KV>
        <KV k="Linked scrap item">{it.scrap_name ? it.scrap_name + ': every ' + num(it.scrap_per) + ' ' + it.unit + ' given out leaves ' + num(it.scrap_out) + ' ' + (it.scrap_unit || '') : 'None'}</KV>
        <KV k="Status">{it.active ? 'In use' : 'Taken out of use' + (it.cancel_reason ? ': ' + it.cancel_reason : '')}</KV>
      </Card>

      <Card title="Stock movements">
        {ledger.length ? (
          <Grid rows={ledger} rowKey={(l) => l.id} cols={[
            { head: 'When', val: (l) => stamp(l.at), cell: (l) => when(l.at), nowrap: true },
            { head: 'What', val: (l) => MOVE[l.kind] || l.kind, cell: (l) => <b>{MOVE[l.kind] || l.kind}</b>, nowrap: true },
            { head: 'Ref', val: (l) => l.ref, cell: (l) => (l.ref ? <span className="code">{l.ref}</span> : DASH), nowrap: true },
            { head: 'By', val: (l) => l.by, cell: (l) => l.by || DASH },
            { head: 'Section', val: (l) => l.section, cell: (l) => l.section || DASH },
            { head: 'Reason', val: (l) => l.reason, cell: (l) => l.reason || DASH, w: 160 },
            { head: 'Qty', num: true, val: (l) => Number(l.qty) || 0, cell: (l) => <span className={'fig ' + (l.qty < 0 ? 'neg' : 'pos')}>{(l.qty > 0 ? '+' : '') + num(l.qty)}</span> },
            { head: 'Balance', num: true, val: (l) => Number(l.balance) || 0, cell: (l) => <span className="fig">{num(l.balance)}</span> }
          ]} />
        ) : <Empty>Nothing has moved this item yet.</Empty>}
        {ledger.length >= 200 ? <span className="mute small">Showing the latest 200 movements.</span> : null}
      </Card>

      {prices.data ? (
        <Card title="Price history">
          {prices.data.prices.length ? (
            <Grid rows={prices.data.prices} rowKey={(x) => prices.data!.prices.indexOf(x)} cols={[
              { head: 'Date', val: (x) => stamp(x.at), cell: (x) => day(x.at), nowrap: true },
              { head: 'Vendor', val: (x) => x.vendor, cell: (x) => <b>{x.vendor}</b> },
              { head: 'Order', val: (x) => x.code, cell: (x) => (x.code ? <span className="code">{x.code}</span> : DASH), nowrap: true },
              { head: 'Rate', num: true, val: (x) => Number(x.rate) || 0, cell: (x) => <span className="fig">{money(x.rate)}</span> },
              { head: 'Qty', num: true, val: (x) => Number(x.qty) || 0, cell: (x) => num(x.qty) }
            ]} />
          ) : <Empty>This item has not been bought through the app yet.</Empty>}
        </Card>
      ) : null}

      {control && usage.data ? (
        <Card title="Use by section, week by week">
          {usage.data.usage.length ? (
            <Grid rows={usage.data.usage} rowKey={(u) => usage.data!.usage.indexOf(u)} cols={[
              { head: 'Week of', val: (u) => stamp(u.week), cell: (u) => day(u.week), nowrap: true },
              { head: 'Section', val: (u) => u.section, cell: (u) => <b>{u.section}</b> },
              { head: 'Used', num: true, val: (u) => Number(u.used) || 0, cell: (u) => <><span className="fig">{num(u.used)}</span> <span className="mute">{it.unit}</span></> }
            ]} />
          ) : <Empty>No section has used this item in the last three months.</Empty>}
        </Card>
      ) : null}
      {control ? <AlertLevel key={st.data!.rule ? st.data!.rule.factor + ':' + st.data!.rule.min_above : 'none'} id={p.id} unit={it.unit} rule={st.data!.rule || null} onSaved={st.reload} /> : null}

      {sheet === 'edit' ? <Sheet title="Edit item" onClose={() => setSheet(null)}><ItemForm item={it} onSaved={saved} /></Sheet> : null}
      {sheet === 'adjust' ? <AdjustSheet item={it} onClose={() => setSheet(null)} onDone={saved} /> : null}
      {sheet === 'opening' ? <OpeningSheet item={it} onClose={() => setSheet(null)} onDone={saved} /> : null}
      {sheet === 'cancel' ? (
        <ReasonSheet title="Take out of use" label="Why is it no longer used?" button="Take out of use" kind="bad" onClose={() => setSheet(null)}
          onSubmit={(reason) => api.post(`/items/${p.id}/cancel`, { reason }).then(() => { toast(it.name + ' taken out of use'); st.reload(); })}>
          {it.on_hand > 0
            ? <div className="alert bad small">This item still has {num(it.on_hand)} {it.unit} in stock. Bring it to zero first.</div>
            : <div className="alert small">The item stays on every old record. It can be put back in use later.</div>}
        </ReasonSheet>
      ) : null}
    </Page>
  );
}

function AdjustSheet(p: { item: any; onClose: () => void; onDone: () => void }) {
  const it = p.item;
  const [dir, setDir] = useState<1 | -1 | 0>(0);
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState('');
  const act = useAct();
  const n = Number(qty) || 0;
  const after = r3(it.on_hand + dir * n);
  const ready = dir !== 0 && n > 0 && after >= 0 && reason.trim().length >= 3;
  const save = () => act.run(() => api.post(`/items/${it.id}/adjust`, { qty: dir * n, reason: reason.trim() }), 'Stock adjusted').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title="Adjust stock" onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!ready} onClick={save}>{dir === 1 ? 'Add ' + (qty || '0') + ' ' + it.unit : dir === -1 ? 'Take away ' + (qty || '0') + ' ' + it.unit : 'Adjust stock'}</Btn>}>
      <div className="alert small">{it.name} has {num(it.on_hand)} {it.unit} now. Every adjustment is recorded with your name.</div>
      <div className="secttiles">
        <button type="button" className={'sect' + (dir === 1 ? ' on' : '')} onClick={() => setDir(1)}>Add</button>
        <button type="button" className={'sect' + (dir === -1 ? ' on' : '')} onClick={() => setDir(-1)}>Take away</button>
      </div>
      <Field label="How much?"><Qty value={qty} onChange={setQty} unit={it.unit} decimals={it.decimals} /></Field>
      {dir !== 0 && n > 0 ? (after < 0
        ? <div className="alert bad small">That is more than the {num(it.on_hand)} {it.unit} in stock.</div>
        : <div className="small">Stock will go from <b>{num(it.on_hand)}</b> to <b>{num(after)}</b> {it.unit}.</div>) : null}
      <Field label="Reason (required)"><textarea className="inp" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is the stock being changed?" /></Field>
    </Sheet>
  );
}

function OpeningSheet(p: { item: any; onClose: () => void; onDone: () => void }) {
  const it = p.item;
  const [qty, setQty] = useState('');
  const act = useAct();
  const save = () => act.run(() => api.post(`/items/${it.id}/opening`, { qty }), 'Opening stock set').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title="Set opening stock" onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!(Number(qty) > 0)} onClick={save}>Set opening stock</Btn>}>
      <div className="alert small">Count what is on the shelf now. This is done once, before anything else moves this item.</div>
      <Field label={'How much ' + it.name + ' is there?'}><Qty value={qty} onChange={setQty} unit={it.unit} decimals={it.decimals} autoFocus /></Field>
    </Sheet>
  );
}

/** When this item's use by a section counts as unusual. */
function AlertLevel(p: { id: number; unit: string; rule: { factor: number; min_above: number } | null; onSaved: () => void }) {
  const [factor, setFactor] = useState(p.rule ? num(p.rule.factor) : '');
  const [above, setAbove] = useState(p.rule && p.rule.min_above ? num(p.rule.min_above) : '');
  const act = useAct();
  const n = Number(factor);
  const save = () => act.run(() => api.post(`/items/${p.id}/usage-rule`, { factor: n, min_above: Number(above) || 0 }), 'Alert level saved').then((ok) => { if (ok) p.onSaved(); });
  const clear = () => act.run(() => api.post(`/items/${p.id}/usage-rule`, { clear: true }), 'Back to the usual alert level').then((ok) => { if (ok) p.onSaved(); });
  return (
    <Card title="Alert level">
      <div className="small">
        {p.rule
          ? <>Now: alert when a section uses more than <b>{num(p.rule.factor)} times</b> its normal week{p.rule.min_above > 0 ? <>, and at least {num(p.rule.min_above)} {p.unit} more than normal</> : null}.</>
          : 'This item follows the usual alert level. Set its own level here if it needs one.'}
      </div>
      <div className="two">
        <Field label="Times the normal week"><Qty value={factor} onChange={setFactor} decimals placeholder="2" /></Field>
        <Field label="And at least this much more"><Qty value={above} onChange={setAbove} decimals unit={p.unit} /></Field>
      </div>
      <div className="mute small">
        {n > 1
          ? <>Alert when a section uses more than {num(n)} times its normal week{Number(above) > 0 ? ', and at least ' + num(above) + ' ' + p.unit + ' more than normal' : ''}.</>
          : 'Type a number above 1, such as 2 for twice the normal week.'}
      </div>
      <div className="btnrow">
        <Btn kind="primary" busy={act.busy} disabled={!(n > 1 && n <= 100)} onClick={save}>Save alert level</Btn>
        {p.rule ? <Btn kind="ghost" busy={act.busy} onClick={clear}>Use the usual level</Btn> : null}
      </div>
    </Card>
  );
}

/* ----------------------------------------------------- new and edit -- */
/** The item form: a new item, or (with `item`) changes to one. */
export function ItemForm(p: { item?: any; onSaved: (item: any) => void }) {
  const can = useCan();
  const control = can('control');
  const it = p.item;
  const shelves = useLoad<{ shelves: { id: number; code: string; name: string; active: boolean }[] }>('/shelves');
  const scrap = useLoad<{ scrap: { id: number; name: string; unit?: string; active: boolean }[] }>(control ? '/scrap' : null);
  const [f, setF] = useState({
    item_no: it ? String(it.item_no) : '', name: it ? String(it.name) : '', slang: it ? String(it.slang || '') : '',
    unit: it ? String(it.unit) : 'pcs', decimals: it ? !!it.decimals : false,
    min_qty: it && it.min_qty ? num(it.min_qty) : '', max_qty: it && it.max_qty ? num(it.max_qty) : '', lead_days: it && it.lead_days ? String(it.lead_days) : '',
    shelf_id: it && it.shelf_id ? String(it.shelf_id) : '',
    needs_quotation: it ? !!it.needs_quotation : true, scrap_item_id: it && it.scrap_item_id ? String(it.scrap_item_id) : '',
    scrap_per: it && it.scrap_per ? num(it.scrap_per) : '1', scrap_out: it && it.scrap_out ? num(it.scrap_out) : '1'
  });
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const act = useAct();
  const units = UNITS.includes(f.unit) ? UNITS : UNITS.concat(f.unit);
  const maxBelowMin = Number(f.max_qty) > 0 && Number(f.max_qty) < Number(f.min_qty);

  const save = () => act.run(async () => {
    const body: Record<string, unknown> = {
      item_no: f.item_no.trim(), name: f.name.trim(), slang: f.slang.trim(), unit: f.unit, decimals: f.decimals,
      min_qty: f.min_qty || 0, max_qty: f.max_qty || 0, lead_days: Number(f.lead_days) || 0, shelf_id: f.shelf_id ? Number(f.shelf_id) : null
    };
    if (control) {
      body.needs_quotation = f.needs_quotation; body.scrap_item_id = f.scrap_item_id ? Number(f.scrap_item_id) : null;
      if (f.scrap_item_id) { body.scrap_per = f.scrap_per; body.scrap_out = f.scrap_out; }
    }
    const r = await api.post<{ item: any }>(it ? '/items/' + it.id : '/items', body);
    toast(it ? 'Saved' : r.item.item_no + ' added');
    p.onSaved(r.item);
  });

  return (
    <>
      <Field label="Item number"><input className="inp" maxLength={40} value={f.item_no} onChange={(e) => set({ item_no: e.target.value })} placeholder="Such as GLV-01" autoCapitalize="characters" /></Field>
      <Field label="Item name"><input className="inp" maxLength={120} value={f.name} onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label="What people call it" hint="The name used on the shop floor. People can search by it."><input className="inp" maxLength={120} value={f.slang} onChange={(e) => set({ slang: e.target.value })} /></Field>
      <Field label="Unit">
        <select className="inp" value={f.unit} onChange={(e) => set({ unit: e.target.value })}>{units.map((u) => <option key={u} value={u}>{u}</option>)}</select>
      </Field>
      <label className="check"><input type="checkbox" checked={f.decimals} onChange={(e) => set({ decimals: e.target.checked })} /><span>Can be issued in parts (decimals)</span></label>
      <div className="two">
        <Field label="Minimum quantity"><input className="inp" inputMode="decimal" value={f.min_qty} onChange={(e) => set({ min_qty: digits(e.target.value, true) })} placeholder="0" /></Field>
        <Field label="Maximum quantity"><input className="inp" inputMode="decimal" value={f.max_qty} onChange={(e) => set({ max_qty: digits(e.target.value, true) })} placeholder="0" /></Field>
      </div>
      {maxBelowMin ? <div className="alert bad small">The maximum cannot be below the minimum.</div> : <span className="mute small">Below the minimum, the item shows as low.</span>}
      <Field label="Lead time in days" hint="How long it takes to arrive after ordering."><input className="inp" inputMode="numeric" value={f.lead_days} onChange={(e) => set({ lead_days: digits(e.target.value) })} placeholder="0" /></Field>
      <Field label="Shelf (optional)">
        <select className="inp" value={f.shelf_id} onChange={(e) => set({ shelf_id: e.target.value })}>
          <option value="">No shelf</option>
          {(shelves.data?.shelves || []).filter((s) => s.active || String(s.id) === f.shelf_id).map((s) => <option key={s.id} value={s.id}>{s.code}{s.name ? ' · ' + s.name : ''}</option>)}
        </select>
      </Field>
      {control ? (
        <>
          <label className="check"><input type="checkbox" checked={f.needs_quotation} onChange={(e) => set({ needs_quotation: e.target.checked })} /><span>Quotation approval required</span></label>
          <Field label="Linked scrap item (optional)" hint="What is left over when this item is used up, such as an empty can.">
            <select className="inp" value={f.scrap_item_id} onChange={(e) => set({ scrap_item_id: e.target.value })}>
              <option value="">None</option>
              {(scrap.data?.scrap || []).filter((s) => s.active || String(s.id) === f.scrap_item_id).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          {f.scrap_item_id ? (
            <div className="fld">
              <span>How much scrap it leaves</span>
              <span className="measure-f">
                every <Qty value={f.scrap_per} onChange={(v) => set({ scrap_per: v })} unit={f.unit} decimals />
                given out leaves <Qty value={f.scrap_out} onChange={(v) => set({ scrap_out: v })} unit={(scrap.data?.scrap || []).find((s) => String(s.id) === f.scrap_item_id)?.unit} decimals />
              </span>
              <small className="hint">For example: every 200 litre leaves 1 drum. It counts from now on; scrap already counted stays as it is.</small>
            </div>
          ) : null}
        </>
      ) : null}
      {!it ? <span className="mute small">After saving, set its opening stock and print its label.</span> : null}
      <Btn big block kind="primary" busy={act.busy} disabled={!f.item_no.trim() || !f.name.trim() || maxBelowMin || (!!f.scrap_item_id && !(Number(f.scrap_per) > 0 && Number(f.scrap_out) > 0))} onClick={save}>{it ? 'Save' : 'Add item'}</Btn>
    </>
  );
}

export function ItemEdit() {
  const can = useCan();
  return (
    <Page title="New item" back="#/items">
      {can('store_manager') ? <Card><ItemForm onSaved={(it) => go('#/items/' + it.id)} /></Card> : <Empty>Only the store manager can add items.</Empty>}
    </Page>
  );
}

/* ------------------------------------------------------------- import -- */
interface ImportRow { item_no: string; name: string; slang: string; unit: string; min_qty: string; max_qty: string; lead_days: string; opening: string }

/** Rows pasted from a spreadsheet: tabs between cells (commas also work), one item per line. */
function parseRows(pasted: string): { rows: ImportRow[]; header: boolean } {
  const rows: ImportRow[] = [];
  let header = false;
  pasted.split(/\r?\n/).filter((l) => l.trim()).forEach((line, i) => {
    const tabs = line.includes('\t');
    const c = line.split(tabs ? '\t' : ',').map((x) => x.trim().replace(/^"(.*)"$/, '$1').trim());
    if (i === 0 && /item/i.test(c[0] || '')) { header = true; return; }
    /* "1,200" from a spreadsheet is the number 1200 (only safe to read that way when tabs separate the cells). */
    const n = (v: string | undefined) => (v || '').replace(tabs ? /[,\s]/g : /\s/g, '');
    rows.push({ item_no: c[0] || '', name: c[1] || '', slang: c[2] || '', unit: c[3] || '', min_qty: n(c[4]), max_qty: n(c[5]), lead_days: n(c[6]), opening: n(c[7]) });
  });
  return { rows, header };
}

/* A few made-up items, to see how an import works before the real list is ready. */
const EXAMPLE = [
  ['TEST-GLV', 'Safety gloves', 'dastane', 'pair', 20, 100, 3, 60],
  ['TEST-MSK', 'Dust mask', 'mask', 'pcs', 50, 300, 3, 180],
  ['TEST-BLT', 'V-belt A40', 'patta', 'pcs', 4, 16, 5, 10],
  ['TEST-FUS', '10A fuse', 'fuse', 'pcs', 10, 50, 2, 6],
  ['TEST-BRG', 'Bearing 6204', 'chakri bearing', 'pcs', 4, 20, 5, 8],
  ['TEST-TAP', 'Teflon tape', 'safed tape', 'roll', 10, 50, 2, 25],
  ['TEST-CAN', 'Polishing chemical can', 'chemical dabba', 'can', 10, 60, 7, 12],
  ['TEST-OIL', 'Hydraulic oil 68', 'tel', 'litre', 40, 200, 4, 120]
].map((r) => r.join('\t')).join('\n');

export function ItemImport() {
  const can = useCan();
  const [pasted, setPasted] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { rows, header } = useMemo(() => parseRows(pasted), [pasted]);
  const missing = rows.findIndex((r) => !r.item_no || !r.name);

  const send = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const r = await api.post<{ created: number; opening: number }>('/items/import', { rows });
      toast(r.created + (r.created === 1 ? ' item added' : ' items added'));
      go('#/items');
    } catch (e: any) {
      if (e && e.message !== 'leaving') setError(String((e && e.message) || e));
    } finally { setBusy(false); }
  };

  if (!can('store_manager')) return <Page title="Import items" back="#/items"><Empty>Only the store manager can import items.</Empty></Page>;
  return (
    <Page title="Import items" back="#/items">
      <Card title="Paste from Excel">
        <div className="small">Copy the rows in Excel and paste them here. The columns must be in this order:</div>
        <div className="alert small">Item number, Item name, Slang name, Unit, Minimum, Maximum, Lead days, Opening stock</div>
        <textarea className="inp" rows={7} value={pasted} onChange={(e) => { setPasted(e.target.value); setError(''); }} placeholder="Paste the rows here"
          style={{ fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 13, whiteSpace: 'pre', overflowX: 'auto' }} />
        <span className="mute small">Only the item number and name are needed. A heading row is skipped. If one row is wrong, nothing is saved.</span>
        {!pasted.trim() ? <button type="button" className="link" style={{ alignSelf: 'flex-start', flex: '0 0 auto' }} onClick={() => setPasted(EXAMPLE)}>Fill in example rows to try it</button> : null}
      </Card>

      {rows.length ? (
        <Card title={rows.length + (rows.length === 1 ? ' item' : ' items') + ' to import'}>
          {header ? <span className="mute small">The first row was read as a heading and left out.</span> : null}
          <div className="scrollx">
            <table className="tbl">
              <thead><tr><th>Row</th><th>Item number</th><th>Item name</th><th>Slang name</th><th>Unit</th><th className="n">Min</th><th className="n">Max</th><th className="n">Lead days</th><th className="n">Opening</th></tr></thead>
              <tbody>
                {rows.slice(0, 200).map((r, i) => (
                  <tr key={i} style={!r.item_no || !r.name ? { background: 'var(--bad-wash)' } : undefined}>
                    <td>{i + 1}</td><td>{r.item_no}</td><td>{r.name}</td><td>{r.slang}</td><td>{r.unit || 'pcs'}</td>
                    <td className="n">{r.min_qty}</td><td className="n">{r.max_qty}</td><td className="n">{r.lead_days}</td><td className="n">{r.opening}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > 200 ? <span className="mute small">Showing the first 200 rows of {rows.length}.</span> : null}
        </Card>
      ) : null}

      {missing >= 0 ? <div className="alert bad" role="alert">Row {missing + 1} has no item number or no item name.</div> : null}
      {error ? <div className="alert bad" role="alert">{error}</div> : null}
      <Btn big block kind="primary" busy={busy} disabled={!rows.length || missing >= 0} onClick={send}>Import {rows.length || ''} {rows.length === 1 ? 'item' : 'items'}</Btn>
    </Page>
  );
}

/* ------------------------------------------------------------- labels -- */
type LabelKind = 'items' | 'shelves';

export function Labels() {
  const can = useCan();
  const [kind, setKind] = useState<LabelKind>(() => (query().get('kind') === 'shelves' ? 'shelves' : 'items'));
  const [ids, setIds] = useState(() => (query().get('ids') || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).join(','));
  if (!can('store_manager')) return <Page title="Labels" back><Empty>Labels are printed by the store manager.</Empty></Page>;
  return (
    <Page title="Labels" back>
      <div className="noprint"><Tabs value={kind} onChange={(v) => { setKind(v); setIds(''); }} options={[['items', 'Items'], ['shelves', 'Shelves']]} /></div>
      <LabelSet key={kind + ':' + ids} kind={kind} ids={ids} onAll={() => setIds('')} />
    </Page>
  );
}

function LabelSet(p: { kind: LabelKind; ids: string; onAll: () => void }) {
  const wide = useWide();
  const st = useLoad<{ labels: { id: number; no: string; name: string; slang?: string; barcode: string }[] }>('/labels?kind=' + p.kind + (p.ids ? '&ids=' + p.ids : ''));
  const [q, setQ] = useState('');
  const [off, setOff] = useState<number[]>([]);
  const all = st.data?.labels;
  const words = q.trim().toLowerCase();
  const shown = useMemo(() => (all || []).filter((l) => !words || (l.no + ' ' + l.name + ' ' + (l.slang || '')).toLowerCase().includes(words)), [all, words]);
  const offSet = useMemo(() => new Set(off), [off]);
  const printing = useMemo(() => shown.filter((l) => !offSet.has(l.id)), [shown, offSet]);
  const sheet = useMemo(() => (
    <div className="labels">
      {printing.map((l) => <div className="label" key={l.id}><QR text={l.barcode} size={110} /><b>{l.no}</b><span>{l.name}</span></div>)}
    </div>
  ), [printing]);
  const what = p.kind === 'shelves' ? 'shelf' : 'item';
  const tick = (id: number, on: boolean) => setOff((o) => (on ? o.filter((x) => x !== id) : o.concat(id)));
  return (
    <>
      <Card className="noprint">
        <div className="small">Stick each label on its item or shelf. The store person scans it to issue.</div>
        {p.ids ? <div className="alert small">Showing only the chosen {what}{p.ids.includes(',') ? 's' : ''}. <button className="link" onClick={p.onAll}>Show all</button></div> : null}
        <input className="inp" placeholder={p.kind === 'shelves' ? 'Find a shelf' : 'Find an item by number or name'} value={q} onChange={(e) => setQ(e.target.value)} />
        <Loading state={st} />
        {shown.length ? (
          <>
            <div className="line-h">
              <span className="small"><b>{printing.length}</b> of {shown.length} ticked</span>
              <span>
                <button className="link" onClick={() => setOff((o) => o.filter((id) => !shown.some((l) => l.id === id)))}>Tick all</button>
                {' · '}
                <button className="link" onClick={() => setOff((o) => Array.from(new Set(o.concat(shown.map((l) => l.id)))))}>Untick all</button>
              </span>
            </div>
            {/* No sorting or tick lists on these headings: what is printed follows the search box and the ticks, not the grid. */}
            <div style={{ maxHeight: wide ? 420 : 300, overflowY: 'auto' }}>
              <Grid rows={shown} rowKey={(l) => l.id} onOpen={(l) => tick(l.id, offSet.has(l.id))}
                tone={(l) => (offSet.has(l.id) ? 'dim' : undefined)}
                cols={[
                  { head: p.kind === 'shelves' ? 'Shelf' : 'Item no.', cell: (l) => <span className="code">{l.no}</span>, nowrap: true },
                  { head: 'Name', cell: (l) => (l.name ? <b>{l.name}</b> : DASH) },
                  { head: 'Print', num: true, cell: (l) => <input type="checkbox" aria-label={'Print the label of ' + l.no} checked={!offSet.has(l.id)} onChange={(e) => tick(l.id, e.target.checked)} /> }
                ]}
                phone={(l) => (
                  <label className="check">
                    <input type="checkbox" checked={!offSet.has(l.id)} onChange={(e) => setOff((o) => (e.target.checked ? o.filter((id) => id !== l.id) : o.concat(l.id)))} />
                    <span>{l.no} <span className="mute">· {l.name}</span></span>
                  </label>
                )} />
            </div>
          </>
        ) : null}
        {all && !shown.length ? <Empty>{words ? 'Nothing matches “' + q.trim() + '”.' : p.kind === 'shelves' ? 'There are no shelves yet.' : 'There are no items yet.'}</Empty> : null}
        <Btn big block kind="primary" disabled={!printing.length} onClick={() => window.print()}>Print {printing.length || ''} {printing.length === 1 ? 'label' : 'labels'}</Btn>
      </Card>
      {sheet}
    </>
  );
}

/* ------------------------------------------------------------ shelves -- */
/* A screen's main list stands on its own on a computer, as the item list does; on a phone it stays in its card. */
function Listing(p: { children: ReactNode }) {
  const wide = useWide();
  return wide ? <>{p.children}</> : <Card>{p.children}</Card>;
}

export function Shelves() {
  const can = useCan();
  const manager = can('store_manager');
  const st = useLoad<{ shelves: any[] }>('/shelves');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [edit, setEdit] = useState<any>(null);
  const act = useAct();
  const list = st.data?.shelves || [];
  const add = () => act.run(async () => {
    const c = code.trim();
    if (list.some((s) => String(s.code).toLowerCase() === c.toLowerCase())) throw new Error('Shelf ' + c + ' already exists.');
    const r = await api.post<{ shelf: { id: number; code: string } }>('/shelves', { code: c, name: name.trim() });
    toast('Shelf ' + r.shelf.code + ' added');
    setCode(''); setName(''); st.reload();
  });
  return (
    <Page title="Shelves" back="#/items">
      {manager ? (
        <Card title="Add a shelf">
          <div className="two">
            <Field label="Code"><input className="inp" maxLength={30} value={code} onChange={(e) => setCode(e.target.value)} placeholder="A-01" autoCapitalize="characters" /></Field>
            <Field label="Name"><input className="inp" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="Rack A, row 1" /></Field>
          </div>
          <Btn big block kind="primary" busy={act.busy} disabled={!code.trim()} onClick={add}>Add shelf</Btn>
        </Card>
      ) : null}
      <Loading state={st} />
      {st.data ? (
        <Listing>
          <Grid rows={list} rowKey={(s) => s.id} noun="shelves" onOpen={manager ? (s) => setEdit(s) : undefined}
            tone={(s) => (s.active ? undefined : 'dim')}
            empty={<Empty>No shelves yet.</Empty>}
            cols={[
              { head: 'Shelf', val: (s) => s.code, cell: (s) => <span className="code">{s.code}</span>, nowrap: true },
              { head: 'Name', val: (s) => s.name, cell: (s) => (s.name ? <b>{s.name}</b> : DASH), w: 200 },
              { head: 'Items', num: true, val: (s) => Number(s.items) || 0, cell: (s) => <span className="fig">{num(s.items)}</span> },
              { head: 'Status', val: (s) => (s.active ? 'In use' : 'Switched off'), cell: (s) => <Badge tone={s.active ? 'ok' : 'mute'}>{s.active ? 'In use' : 'Switched off'}</Badge>, nowrap: true }
            ]}
            phone={(s) => (
              <Row onClick={manager ? () => setEdit(s) : undefined}
                title={<>{s.code}{s.name ? <span className="mute"> · {s.name}</span> : null}</>}
                sub={s.items + (s.items === 1 ? ' item' : ' items')}
                right={<Badge tone={s.active ? 'ok' : 'mute'}>{s.active ? 'In use' : 'Switched off'}</Badge>} />
            )} />
        </Listing>
      ) : null}
      {manager && list.length ? <Btn block kind="dark" onClick={() => go('#/labels?kind=shelves')}>Print shelf labels</Btn> : null}
      {edit ? <ShelfSheet shelf={edit} others={list.filter((s) => s.id !== edit.id)} onClose={() => setEdit(null)} onDone={() => { setEdit(null); st.reload(); }} /> : null}
    </Page>
  );
}

function ShelfSheet(p: { shelf: any; others: any[]; onClose: () => void; onDone: () => void }) {
  const s = p.shelf;
  const [code, setCode] = useState(String(s.code));
  const [name, setName] = useState(String(s.name || ''));
  const [active, setActive] = useState(!!s.active);
  const act = useAct();
  const save = () => act.run(async () => {
    const c = code.trim();
    if (p.others.some((o) => String(o.code).toLowerCase() === c.toLowerCase())) throw new Error('Shelf ' + c + ' already exists.');
    await api.post('/shelves', { id: s.id, code: c, name: name.trim(), active });
  }, 'Saved').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title={'Shelf ' + s.code} onClose={p.onClose} foot={<Btn big block kind="primary" busy={act.busy} disabled={!code.trim()} onClick={save}>Save</Btn>}>
      <Field label="Code"><input className="inp" maxLength={30} value={code} onChange={(e) => setCode(e.target.value)} /></Field>
      <Field label="Name"><input className="inp" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <label className="check"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /><span>In use</span></label>
      {!active && s.items ? <div className="alert warn small">{s.items} {s.items === 1 ? 'item is' : 'items are'} kept on this shelf. Its label will stop working for scanning.</div> : null}
      <span className="mute small">The label on the shelf stays the same when the code or name changes.</span>
    </Sheet>
  );
}
