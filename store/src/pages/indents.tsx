/* Indents: raising a slip, the store's queue, issuing by scan, confirming
   what was received, and returns. */
import { useRef, useState } from 'react';
import { api, when, num, type Uploaded } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, SlipTag, Sheet, ReasonSheet, Qty, ItemSearch, FilePick, Files, Tabs, KV, Split,
  useLoad, useAct, useSession, useCan, go, query, toast, statusTone, statusWord, type ItemLite
} from '../ui';
import { Scanner, useScanner, useScanSwitch, ScanSwitch, say } from '../scan';
import { Grid, type Col } from '../grid';

/* One row of a new indent. A row is empty, or being typed in (text), or holds
   an item from the list, or (unknown) describes something the person cannot name. */
interface DraftLine { key: number; item?: ItemLite; text: string; unknown: boolean; desc: string; qty: string; files: Uploaded[] }
let nextKey = 1;
const blank = (): DraftLine => ({ key: nextKey++, text: '', unknown: false, desc: '', qty: '', files: [] });
const isEmpty = (l: DraftLine) => !l.item && !l.unknown && !l.text.trim();
const ROWS = 5;                                   // rows ready to fill when the screen opens
const padded = (ls: DraftLine[]) => (ls.length >= ROWS ? ls : ls.concat(Array.from({ length: ROWS - ls.length }, blank)));

/* ------------------------------------------------------------ raising -- */
export function NewIndent() {
  const q = query();
  const slip = (q.get('slip') || 'green') as 'green' | 'red' | 'yellow';
  const parentId = Number(q.get('breakdown') || q.get('maintenance')) || 0;
  const parent = useLoad<any>(slip === 'red' ? '/breakdowns/' + parentId : slip === 'yellow' ? '/maintenance/' + parentId : null);
  const sections = useLoad<{ sections: { id: number; name: string; active: boolean }[] }>(slip === 'green' ? '/sections' : null);
  const [section, setSection] = useState(0);
  const [purpose, setPurpose] = useState('');
  const [lines, setLinesState] = useState<DraftLine[]>(() => padded([]));
  /* The handheld scanner is switched on and off with one button; nothing covers the screen. */
  const [scanOn, setScanOn] = useScanSwitch(false);
  const [scanning, setScanning] = useState(false);          // the phone's camera, which needs its own box
  const [scanErr, setScanErr] = useState('');
  const scanAct = useAct();
  const [files, setFiles] = useState<Uploaded[]>([]);
  const act = useAct();
  const p = parent.data ? (parent.data.breakdown || parent.data.maintenance) : null;

  /* The rows as they are right now, for a scan that arrives between two paints. */
  const now = useRef(lines);
  now.current = lines;
  const setLines = (next: DraftLine[]) => { now.current = next; setLinesState(next); };
  const set = (key: number, patch: Partial<DraftLine>) => setLines(now.current.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const remove = (key: number) => setLines(padded(now.current.filter((l) => l.key !== key)));
  const box = useRef<HTMLDivElement>(null);
  const toQty = (key: number) => setTimeout(() => { const el = box.current?.querySelector<HTMLInputElement>('[data-row="' + key + '"] .qty input'); if (el) el.focus(); }, 40);
  /* Puts an item, or an item to be described, into the first empty row; a new row if none is empty. */
  const place = (patch: Partial<DraftLine>): number => {
    const ls = now.current;
    const i = ls.findIndex(isEmpty);
    if (i >= 0) { setLines(ls.map((l, n) => (n === i ? { ...l, ...patch } : l))); return ls[i].key; }
    const row = { ...blank(), ...patch };
    setLines(ls.concat(row));
    return row.key;
  };

  /* A scanned label puts its item into the next empty row. */
  const onScan = async (barcode: string) => {
    setScanErr('');
    let bad = '';
    await scanAct.run(async () => {
      try {
        const r = await api.post<{ item: ItemLite }>('/scan', { barcode });
        const had = now.current.find((l) => l.item && l.item.id === r.item.id);
        if (had) say('warn', r.item.name + ' is already on the list', 'Row ' + (now.current.indexOf(had) + 1) + '. It has not been added again.');
        else say('ok', 'Added: ' + r.item.name, r.item.item_no + ' · type its quantity');
        const key = had ? had.key : place({ item: r.item, text: '' });
        if (!scanning) toQty(key);
      } catch (e: any) { if (e && e.message === 'leaving') throw e; bad = String((e && e.message) || e); }
    });
    if (bad) { say('bad', 'Not added', bad); setScanErr(bad); }
  };
  /* While it is on, anything the scanner sends is a scan, a carton's own barcode included: it is refused with the reason, and never lands in a box as stray digits. */
  useScanner(scanOn && !scanning, (code) => { if (!scanAct.busy) onScan(code); });

  const filled = lines.filter((l) => l.item || l.unknown);
  const rowNo = (l: DraftLine) => lines.indexOf(l) + 1;
  const half = lines.find((l) => !l.item && !l.unknown && l.text.trim());
  const noDesc = filled.find((l) => l.unknown && !l.desc.trim());
  const noQty = filled.find((l) => !(Number(l.qty) > 0));
  const wrong =
    half ? 'Row ' + rowNo(half) + ': choose the item from the list under the box, or clear the row.'
    : !filled.length ? 'Fill in at least one item.'
    : noDesc ? 'Row ' + rowNo(noDesc) + ': describe what you need.'
    : noQty ? 'Type the quantity for ' + (noQty.item ? noQty.item.name : 'row ' + rowNo(noQty)) + '.'
    : slip === 'green' && !section ? 'Choose the plant section.'
    : !purpose.trim() ? 'Say what it is for.' : '';

  const send = () => act.run(async () => {
    const r = await api.post<{ indent: { id: number; code: string } }>('/indents', {
      slip, section_id: section, purpose, breakdown_id: slip === 'red' ? parentId : undefined, maintenance_id: slip === 'yellow' ? parentId : undefined,
      files: files.map((f) => f.id),
      lines: filled.map((l) => ({ item_id: l.item ? l.item.id : undefined, desc: l.item ? undefined : l.desc, qty: l.qty, files: l.files.map((f) => f.id) }))
    });
    toast(r.indent.code + ' sent to the store');
    go('#/indents/' + r.indent.id);
  });

  const chosen = lines.filter((l) => l.item).map((l) => l.item!.id);
  return (
    <Page title={slip === 'green' ? 'New indent' : slip === 'red' ? 'Red slip' : 'Yellow slip'}
      sub={p ? p.code + ' · ' + p.section : 'Ask the store for what you need. It goes to the store person at once.'} back>
      {slip !== 'green' ? <Loading state={parent} /> : null}
      <Split phone="last" side={
        <Card title="This indent" sub={filled.length ? filled.length + ' item' + (filled.length > 1 ? 's' : '') : 'No items yet'}>
          {slip === 'green' ? (
            <div className="fld">
              <span>Plant section <i>*</i></span>
              <div className="secttiles">
                {(sections.data?.sections || []).filter((s) => s.active).map((s) => (
                  <button key={s.id} type="button" className={'sect' + (section === s.id ? ' on' : '')} onClick={() => setSection(s.id)}>{s.name}</button>
                ))}
              </div>
            </div>
          ) : p ? <KV k={slip === 'red' ? 'Breakdown' : 'Maintenance'}>{p.code} · {p.section}</KV> : null}
          <label className="fld"><span>What is it for? <i>*</i></span>
            <textarea className="inp" rows={3} placeholder="Purpose" value={purpose} onChange={(e) => setPurpose(e.target.value)} />
          </label>
          <div className="fld"><span>Photo or video (optional)</span><FilePick kind="indent" video files={files} onChange={setFiles} max={4} label="Photo or video" /></div>
          <Btn block kind="primary" busy={act.busy} disabled={!!wrong} onClick={send}>Send to the store</Btn>
          {wrong ? <small className="hint">{wrong}</small> : null}
        </Card>
      }>
        <Card title="Items" sub="Type in a row, or scan a label">
          <div className="irows" ref={box}>
            <div className="irow irow-head"><span /><span>Item</span><span>Quantity</span><span /></div>
            {lines.map((l, n) => (
              <div className={'irow' + (l.item || l.unknown ? ' has' : '')} key={l.key} data-row={l.key}>
                <span className="irow-n">{n + 1}</span>
                <div className="irow-item">
                  {l.unknown ? (
                    <>
                      <textarea className="inp" rows={2} placeholder="Describe what you need" value={l.desc} onChange={(e) => set(l.key, { desc: e.target.value })} />
                      <FilePick kind="indent" video files={l.files} onChange={(f) => set(l.key, { files: f })} max={3} />
                      <small className="irow-sub">Not in the item list. The store person will find it from your words and photo.</small>
                    </>
                  ) : (
                    <>
                      <ItemSearch item={l.item} text={l.text} exclude={chosen}
                        onText={(t) => set(l.key, { item: undefined, text: t })}
                        onPick={(it) => { set(l.key, { item: it, text: '' }); toQty(l.key); }}
                        onUnknown={(t) => set(l.key, { unknown: true, desc: t, text: '' })} />
                      {l.item ? <small className="irow-sub">{l.item.item_no}{l.item.slang ? ' · ' + l.item.slang : ''}{l.item.available !== undefined ? ' · ' + num(l.item.available) + ' ' + l.item.unit + ' available' : ''}</small> : null}
                    </>
                  )}
                </div>
                <Qty value={l.qty} onChange={(v) => set(l.key, { qty: v })} unit={l.item?.unit} decimals={l.item ? l.item.decimals : true} />
                {isEmpty(l) && !l.qty && lines.length <= ROWS ? <span /> : <button type="button" className="irow-x" title="Clear this row" aria-label={'Clear row ' + (n + 1)} onClick={() => remove(l.key)}>×</button>}
              </div>
            ))}
          </div>
          <div className="btnrow">
            <Btn kind="ghost" onClick={() => setLines(now.current.concat(blank()))}>+ Add a row</Btn>
            <ScanSwitch on={scanOn} onChange={setScanOn} />
            <Btn kind="ghost" onClick={() => place({ unknown: true })}>I don't know its name</Btn>
            <button type="button" className="btn btn-ghost only-phone" onClick={() => { setScanErr(''); setScanning(true); }}>Scan with camera</button>
          </div>
          <small className="hint">{scanOn
            ? 'Scanner activated. Each label you scan fills the next empty row; type the quantity yourself. Press the button again to stop.'
            : 'Press Scan to fill the rows with the handheld scanner. Press it again to stop.'}</small>
        </Card>
      </Split>
      {scanning ? <Scanner title="Scan with the camera" hint="Scan each item's label, one after another. Each one fills the next empty row. Type the quantities afterwards." busy={scanAct.busy} error={scanErr}
        onClose={() => setScanning(false)} onCode={onScan} /> : null}
    </Page>
  );
}

/* -------------------------------------------------------------- lists -- */
function IndentRow(p: { i: any; store?: boolean }) {
  const i = p.i;
  return (
    <Row tone={i.slip === 'red' && i.status === 'open' ? 'red' : undefined} onClick={() => go('#/indents/' + i.id)}
      title={<><SlipTag slip={i.slip} /> {i.code}</>}
      sub={<>{p.store ? i.raised_by + ' · ' : ''}{i.section}{i.breakdown ? ' · ' + i.breakdown : ''}{i.maintenance ? ' · ' + i.maintenance : ''} · {i.purpose}</>}
      right={<>
        {i.unconfirmed && !p.store ? <Badge tone="warn">Confirm {i.unconfirmed}</Badge> : <Badge tone={statusTone(i.status)}>{i.status === 'open' ? i.pending + ' of ' + i.lines + ' to give' : statusWord(i.status)}</Badge>}
        <span className="mute small">{when(i.created_at)}</span>
      </>} />
  );
}
const SLIP_WORD: Record<string, string> = { green: 'Green slip', red: 'Red slip', yellow: 'Yellow slip' };
/** Indents, one to a line. `store`: the store's queue, which also says who raised each one. */
function IndentGrid(p: { list: any[]; store?: boolean; empty: string }) {
  const linked = p.list.some((i) => i.breakdown || i.maintenance);
  const cols: Col<any>[] = [
    { head: 'Slip', val: (i) => SLIP_WORD[i.slip], cell: (i) => <SlipTag slip={i.slip} />, nowrap: true },
    { head: 'Indent', val: (i) => i.code, cell: (i) => <span className="code">{i.code}</span>, nowrap: true },
    { head: 'Raised by', hide: !p.store, val: (i) => i.raised_by, cell: (i) => i.raised_by },
    { head: 'Section', val: (i) => i.section, cell: (i) => i.section },
    { head: 'For', hide: !linked, val: (i) => i.breakdown || i.maintenance, cell: (i) => (i.breakdown || i.maintenance ? <span className="code">{i.breakdown || i.maintenance}</span> : <span className="mute">-</span>), nowrap: true },
    { head: 'Purpose', cell: (i) => i.purpose, w: 180 },
    { head: 'Items', num: true, val: (i) => Number(i.lines), cell: (i) => i.lines },
    { head: 'To give', num: true, val: (i) => Number(i.pending), cell: (i) => (i.status === 'open' && i.pending ? <span className="fig">{i.pending}</span> : <span className="mute">-</span>) },
    { head: 'Raised', val: (i) => new Date(i.created_at).getTime(), cell: (i) => when(i.created_at), nowrap: true },
    { head: 'Status', val: (i) => (i.unconfirmed && !p.store ? 'To confirm' : statusWord(i.status)), nowrap: true,
      cell: (i) => (i.unconfirmed && !p.store ? <Badge tone="warn">Confirm {i.unconfirmed}</Badge> : <Badge tone={statusTone(i.status)}>{statusWord(i.status)}</Badge>) }
  ];
  return <Grid rows={p.list} cols={cols} rowKey={(i) => i.id} noun="indents" onOpen={(i) => go('#/indents/' + i.id)} empty={p.empty}
    tone={(i) => (i.slip === 'red' && i.status === 'open' ? 'red' : undefined)}
    phone={(i) => <IndentRow i={i} store={p.store} />} />;
}

export function MyIndents() {
  const s = useSession(), can = useCan();
  const st = useLoad<{ indents: any[] }>('/indents?mine=1', [s.unread, s.to_confirm]);
  return (
    <Page title="My indents" sub="What you asked the store for, and what has reached you" back="#/" action={can('indent') ? <Btn small kind="primary" onClick={() => go('#/new')}>New</Btn> : undefined}>
      <Loading state={st} />
      {st.data ? <IndentGrid list={st.data.indents} empty="You have not raised an indent yet." /> : null}
    </Page>
  );
}

export function Queue() {
  const s = useSession();
  const [tab, setTab] = useState<'open' | 'fulfilled' | 'closed'>('open');
  const st = useLoad<{ indents: any[] }>('/indents?status=' + tab, [s.unread]);
  const list = st.data?.indents || [];
  const red = tab === 'open' ? list.filter((i) => i.slip === 'red') : [];
  return (
    <Page title="Indents" sub="What people have asked the store for" back="#/">
      <Tabs value={tab} onChange={setTab} options={[['open', 'To issue'], ['fulfilled', 'Open for returns'], ['closed', 'Closed']]} />
      {red.length ? <div className="redbar" role="alert" onClick={() => go('#/indents/' + red[0].id)}><b>{red.length} red slip{red.length > 1 ? 's' : ''} first</b><span>Nothing else can be issued while a red slip has stock waiting.</span></div> : null}
      <Loading state={st} />
      {st.data ? <IndentGrid key={tab} list={list} store empty={tab === 'open' ? 'No indents are waiting.' : 'Nothing here.'} /> : null}
    </Page>
  );
}

/* ------------------------------------------------------------ one slip -- */
const HEART = <svg viewBox="0 0 24 24"><path d="M12 20s-7-4.500-7-10a4 4 0 0 1 7-2.500A4 4 0 0 1 19 10c0 5.500-7 10-7 10z" /></svg>;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function IndentView(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<{ indent: any }>('/indents/' + p.id, [s.unread]);
  const act = useAct();
  const scanAct = useAct();
  const [scanOn, setScanOn] = useScanSwitch(true);                         // giving is done by scanning, so it listens unless switched off
  const [camera, setCamera] = useState(false);
  const [scanErr, setScanErr] = useState('');
  /* Lines whose label has been scanned (line id -> the code scanned), and the quantity typed for each. */
  const [scanned, setScanned] = useState<Record<number, string>>({});
  const [giveQty, setGiveQty] = useState<Record<number, string>>({});
  const [edit, setEdit] = useState<any>(null);
  const [ret, setRet] = useState<any>(null);
  const [confirm, setConfirm] = useState<any>(null);
  const [wish, setWish] = useState<any>(null);
  const [sheet, setSheet] = useState<'finish' | 'cancel' | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const ind = st.data?.indent;
  const store = can('store');
  const giving = store && !!ind && ind.status === 'open';
  const done = () => { st.reload(); s.refresh(); };
  const toQty = (lineId: number) => setTimeout(() => { const el = box.current?.querySelector<HTMLInputElement>('[data-line="' + lineId + '"] input'); if (el) el.focus(); }, 60);

  /* A scanned label marks its line as found; the next label can be scanned straight away. Nothing is given yet. */
  const onCode = async (barcode: string) => {
    setScanErr('');
    let bad = '';
    await scanAct.run(async () => {
      try {
        const r = await api.post<{ line: any }>(`/indents/${p.id}/scan`, { barcode });
        const l = r.line;
        if (!(l.can_give > 0)) throw new Error('There is no stock of ' + l.name + ' to give right now.');
        if (scanned[l.line_id]) say('warn', l.name + ' was already scanned', 'Type the quantity given in its row.');
        else say('ok', 'Scanned: ' + l.name, 'Type the quantity given in its row.');
        setScanned((m) => ({ ...m, [l.line_id]: barcode }));
        if (!camera) toQty(l.line_id);
      } catch (e: any) { if (e && e.message === 'leaving') throw e; bad = String((e && e.message) || e); }
    });
    if (bad) { say('bad', 'Not accepted', bad); setScanErr(bad); }
  };
  useScanner(giving && scanOn && !camera && !edit && !ret && !wish && !sheet, (code) => { if (!scanAct.busy && !act.busy) onCode(code); });

  const ready = ind ? ind.lines.filter((l: any) => scanned[l.id] && Number(giveQty[l.id]) > 0) : [];
  const waitingQty = ind ? ind.lines.filter((l: any) => scanned[l.id] && !(Number(giveQty[l.id]) > 0)).length : 0;
  /* Gives every scanned line its typed quantity, one after another. A line that is refused stays as it is, with the reason shown. */
  const giveAll = () => act.run(async () => {
    let given = 0, complete = false;
    try {
      for (const l of ready) {
        const r = await api.post<{ fulfilled: boolean }>(`/indents/${p.id}/issue`, { barcode: scanned[l.id], qty: giveQty[l.id] });
        given++; complete = r.fulfilled;
        setScanned((m) => { const next = { ...m }; delete next[l.id]; return next; });
        setGiveQty((m) => { const next = { ...m }; delete next[l.id]; return next; });
      }
    } finally {
      if (given) { toast(complete ? 'Given. The indent is complete.' : 'Given ' + given + (given > 1 ? ' items' : ' item') + '. Stock reduced.'); done(); }
    }
  });

  if (!ind) return <Page title="Indent" back><Loading state={st} /></Page>;
  const waiting = ind.issues.filter((x: any) => !x.confirmed_at);
  const canReturn = store && (ind.status === 'open' || ind.status === 'fulfilled') && ind.lines.some((l: any) => l.issued - l.returned > 0);
  const left = (l: any) => round3(l.qty - l.issued);
  const open = (l: any) => giving && l.status === 'open';
  const toScan = ind.lines.filter((l: any) => open(l) && l.item_id && !scanned[l.id]).length;
  const filesOf = (l: any) => ind.files.filter((f: any) => f.entity === 'indent_line' && Number(f.entity_id) === l.id);

  /* The parts of a line, shared by the grid (computer) and the card (phone). */
  const notes = (l: any) => (
    <>
      {l.changed ? (
        <div className="alert warn small">
          Asked {l.asked_name ? (l.asked_name !== l.name ? l.asked_name + ' × ' : '') : '“' + l.asked_desc + '” × '}{num(l.asked_qty)}, given {l.name ? (l.asked_name && l.asked_name !== l.name ? l.name + ' × ' : '') : ''}{num(l.qty)}.
          Changed by {l.changed_by}, {when(l.changed_at)}.{l.remark ? ' ' + l.remark : ''}
        </div>
      ) : l.remark ? <div className="mute small">{l.remark}</div> : null}
      <Files files={filesOf(l)} />
      {l.short > 0 ? <div className="alert bad small">Short by {num(l.short)} {l.unit}. It will be held for this slip as soon as stock arrives.</div> : null}
    </>
  );
  const heart = (l: any) => (store && l.item_id ? (
    <button className={'heart' + (l.in_cart ? ' on has' : '')} aria-label="Add to the purchase list" title={l.in_cart ? 'On your purchase list. Press to change the quantity.' : 'Add to the purchase list'} onClick={() => setWish(l)}>
      {HEART}{l.in_cart ? <span>{l.cart_qty ? num(l.cart_qty) : '?'}</span> : null}
    </button>
  ) : null);
  const giveBox = (l: any, all = false) => (
    !open(l) ? (l.status === 'done' && l.issued > 0 ? <Badge tone="ok">Given</Badge> : <span className="mute">-</span>)
    : !l.item_id ? <Btn small kind="dark" onClick={() => setEdit(l)}>Choose the item</Btn>
    : scanned[l.id] ? (
      <div data-line={l.id}>
        <Qty value={giveQty[l.id] || ''} onChange={(v) => setGiveQty((m) => ({ ...m, [l.id]: v }))} unit={l.unit} decimals={l.decimals} max={all ? l.can_give : undefined} />
      </div>
    ) : <span className="scanme">Scan its label</span>
  );
  const tone = (l: any) => (!open(l) || !l.item_id ? (l.status === 'done' ? 'dim' : undefined) : scanned[l.id] ? 'green' : 'red');

  const cols: Col<any>[] = [
    { head: 'Item', w: 150, cell: (l) => (
      <>
        <b>{l.name || 'Item not known'}</b>
        <small>{l.item_no || l.asked_desc}{l.slang ? ' · ' + l.slang : ''}{open(l) && l.item_id ? <> · <button className="link" onClick={() => setEdit(l)}>Change</button></> : null}</small>
        {notes(l)}
      </>
    ) },
    { head: 'Asked', num: true, cell: (l) => <>{num(l.qty)} <span className="mute">{l.unit}</span></> },
    { head: 'Given', num: true, cell: (l) => <>{num(l.issued)}{l.returned ? <small>returned {num(l.returned)}</small> : null}</> },
    { head: 'To give', num: true, cell: (l) => (l.status === 'open' ? <span className="fig">{num(left(l))}</span> : <span className="mute">-</span>) },
    { head: 'In stock', num: true, hide: !giving, cell: (l) => (l.item_id && l.status === 'open' ? <>{num(l.on_hand)}{ind.slip === 'red' ? <small>held here {num(l.reserved_here)}</small> : null}</> : <span className="mute">-</span>) },
    { head: 'Give now', num: true, hide: !giving, cell: (l) => giveBox(l) },
    { head: 'Buy', num: true, hide: !store, cell: (l) => heart(l) }
  ];
  const phoneLine = (l: any) => (
    <div className={'line' + (tone(l) === 'green' ? ' t-green' : tone(l) === 'red' ? ' t-red' : '')}>
      <div className="line-h">
        <div>
          <div className="line-n">{l.name || 'Item not known'}</div>
          <div className="mute small">{l.item_no || l.asked_desc}{l.slang ? ' · ' + l.slang : ''}</div>
        </div>
        {heart(l)}
        <div className="fig" style={{ fontSize: 20 }}>{num(l.qty)} <small className="mute">{l.unit}</small></div>
      </div>
      {notes(l)}
      <div className="small">
        Given <b>{num(l.issued)}</b>{l.returned ? <>, returned <b>{num(l.returned)}</b></> : null}{l.status === 'open' ? <>, <b>{num(left(l))}</b> to give</> : null}
        {store && l.item_id && l.status === 'open' ? <span className="mute"> · in stock {num(l.on_hand)}{ind.slip === 'red' ? ', held for this slip ' + num(l.reserved_here) : ''}</span> : null}
      </div>
      {open(l) ? (
        <div className="btnrow" style={{ alignItems: 'center' }}>
          {giveBox(l, true)}
          {l.item_id ? <Btn small kind="ghost" onClick={() => setEdit(l)}>Change</Btn> : null}
        </div>
      ) : null}
    </div>
  );

  return (
    <Page title={ind.code} sub={ind.raised_by + ' · ' + ind.section + ' · ' + ind.purpose} back>
      <Split side={<>
        <Card tone={ind.slip === 'red' && ind.status === 'open' ? 'red' : undefined}>
          <div className="line-h"><SlipTag slip={ind.slip} /><Badge tone={statusTone(ind.status)}>{statusWord(ind.status)}</Badge></div>
          <KV k="Raised by">{ind.raised_by}, {when(ind.created_at)}</KV>
          <KV k="Section">{ind.section}</KV>
          {ind.breakdown ? <KV k="Breakdown">{ind.breakdown}</KV> : null}
          {ind.maintenance ? <KV k="Maintenance">{ind.maintenance}</KV> : null}
          <KV k="Purpose">{ind.purpose}</KV>
          {ind.returns_until ? <KV k="Returns until">{when(ind.returns_until)}</KV> : null}
          <Files files={ind.files.filter((f: any) => f.entity === 'indent')} />
        </Card>
        {ind.mine && waiting.length ? (
          <Card tone="warn" title="Confirm what you received">
            {waiting.map((x: any) => (
              <div className="line" key={x.id}>
                <div className="line-n">{num(x.qty)} {x.unit} {x.name}</div>
                <div className="mute small">Given by {x.issued_by}, {when(x.issued_at)}</div>
                <div className="btnrow">
                  <Btn big kind="ok" busy={act.busy} onClick={() => act.run(() => api.post(`/issues/${x.id}/confirm`, {}), 'Confirmed').then(done)}>I received it</Btn>
                  <Btn big kind="ghost" onClick={() => setConfirm(x)}>I got less</Btn>
                </div>
              </div>
            ))}
          </Card>
        ) : null}
        {giving || canReturn || (ind.mine && ind.status === 'open' && !ind.issues.length) ? (
          <Card title="What to do">
            {giving ? (
              <>
                <ScanSwitch on={scanOn} onChange={setScanOn} block />
                <small className="hint">{scanOn
                  ? (toScan ? 'Scan the labels one after another. A line turns green once its label is scanned; ' + toScan + ' still red.' : 'Every line is scanned. Type the quantities and give them.')
                  : 'Press Scan, then scan the label of each item. An item cannot be picked by hand.'}</small>
                <Btn block kind="primary" busy={act.busy} disabled={!ready.length || waitingQty > 0} onClick={giveAll}>{ready.length > 1 ? 'Give ' + ready.length + ' scanned items' : 'Give the scanned item' + (ready.length ? '' : 's')}</Btn>
                {waitingQty ? <small className="hint">Type the quantity given for {waitingQty > 1 ? waitingQty + ' scanned lines' : 'the scanned line'}.</small> : null}
                <button type="button" className="btn btn-ghost blk only-phone" onClick={() => { setScanErr(''); setCamera(true); }}>Scan with camera</button>
              </>
            ) : null}
            {canReturn ? <Btn block kind="dark" onClick={() => setRet({})}>Take a return</Btn> : null}
            {giving ? <Btn block kind="ghost" onClick={() => setSheet('finish')}>Nothing more to give</Btn> : null}
            {ind.mine && ind.status === 'open' && !ind.issues.length ? <Btn block kind="ghost" onClick={() => setSheet('cancel')}>Cancel this indent</Btn> : null}
          </Card>
        ) : null}
      </>}>
        <Card title="Items" sub={giving ? 'Red: not scanned yet. Green: scanned, type the quantity given.' : undefined}>
          <div className="gridhost" ref={box}>
            <Grid rows={ind.lines} cols={cols} rowKey={(l: any) => l.id} tone={tone} phone={phoneLine} />
          </div>
        </Card>
        {ind.issues.length ? (
          <Card title="Given">
            <Grid rows={ind.issues} rowKey={(x: any) => x.id}
              cols={[
                { head: 'Item', cell: (x: any) => <b>{x.name}</b>, w: 170 },
                { head: 'Quantity', num: true, cell: (x: any) => <>{num(x.qty)} <span className="mute">{x.unit}</span></> },
                { head: 'Given by', cell: (x: any) => x.issued_by },
                { head: 'When', cell: (x: any) => when(x.issued_at), nowrap: true },
                { head: 'Note', cell: (x: any) => x.got_note || <span className="mute">-</span> },
                { head: 'Received', nowrap: true, cell: (x: any) => (x.confirmed_at ? <Badge tone={x.got_qty < x.qty ? 'bad' : 'ok'}>{x.got_qty < x.qty ? 'Got ' + num(x.got_qty) : 'Confirmed'}</Badge> : <Badge tone="warn">Not confirmed</Badge>) }
              ]}
              phone={(x: any) => (
                <Row title={<>{num(x.qty)} {x.unit} {x.name}</>} sub={<>By {x.issued_by}, {when(x.issued_at)}{x.got_note ? ' · ' + x.got_note : ''}</>}
                  right={x.confirmed_at ? <Badge tone={x.got_qty < x.qty ? 'bad' : 'ok'}>{x.got_qty < x.qty ? 'Got ' + num(x.got_qty) : 'Confirmed'}</Badge> : <Badge tone="warn">Not confirmed</Badge>} />
              )} />
          </Card>
        ) : null}
        {ind.returns.length ? (
          <Card title="Returned">
            <Grid rows={ind.returns} rowKey={(x: any) => x.id}
              cols={[
                { head: 'Item', cell: (x: any) => <b>{x.name}</b>, w: 170 },
                { head: 'Quantity', num: true, cell: (x: any) => <>{num(x.qty)} <span className="mute">{x.unit}</span></> },
                { head: 'Reason', cell: (x: any) => x.reason },
                { head: 'Taken by', cell: (x: any) => x.taken_by },
                { head: 'When', cell: (x: any) => when(x.at), nowrap: true }
              ]}
              phone={(x: any) => <Row title={<>{num(x.qty)} {x.unit} {x.name}</>} sub={<>{x.reason} · taken by {x.taken_by}, {when(x.at)}</>} />} />
          </Card>
        ) : null}
      </Split>

      {camera ? <Scanner title={'Give on ' + ind.code} hint="Scan each item's label, one after another. Close this to type the quantities." onClose={() => setCamera(false)} onCode={onCode} busy={scanAct.busy} error={scanErr} /> : null}
      {wish ? <WishSheet line={wish} onClose={() => setWish(null)} onDone={() => { setWish(null); done(); }} /> : null}
      {edit ? <EditLine line={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); done(); }} /> : null}
      {ret ? <ReturnSheet ind={ind} onClose={() => setRet(null)} onDone={() => { setRet(null); done(); }} /> : null}
      {confirm ? <GotLess issue={confirm} onClose={() => setConfirm(null)} onDone={() => { setConfirm(null); done(); }} /> : null}
      {sheet === 'finish' ? <ReasonSheet title="Nothing more to give" label="Why is the rest not being given?" button="Close the indent with what was given"
        onClose={() => setSheet(null)} onSubmit={(remark) => api.post(`/indents/${p.id}/finish`, { remark }).then(done)} /> : null}
      {sheet === 'cancel' ? <ReasonSheet title="Cancel this indent" button="Cancel the indent" kind="bad"
        onClose={() => setSheet(null)} onSubmit={(reason) => api.post(`/indents/${p.id}/cancel`, { reason }).then(done)} /> : null}
    </Page>
  );
}

/** The heart: how many to buy is asked first, starting from what the indent still has to give. An item already on
    the purchase list says how many it holds, and what is typed is added to that, with the new total shown as it is typed. */
function WishSheet(p: { line: any; onClose: () => void; onDone: () => void }) {
  const l = p.line;
  const toGive = Math.max(0, round3(l.qty - l.issued));
  const [qty, setQty] = useState(toGive > 0 ? num(toGive) : '');
  const act = useAct();
  const have = Number(l.cart_qty) || 0;
  const total = round3(have + (Number(qty) || 0));
  const save = () => act.run(() => api.post('/cart', { item_id: l.item_id, qty, source: 'heart', add: !!l.in_cart }),
    l.in_cart ? 'Purchase list: ' + num(total) + ' ' + l.unit + ' ' + l.name + ' in all' : 'Added to the purchase list: ' + qty + ' ' + l.unit).then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title={l.in_cart ? 'Already on your purchase list' : 'Add to the purchase list'} onClose={p.onClose}
      foot={<Btn big block kind="primary" busy={act.busy} disabled={!(Number(qty) > 0)} onClick={save}>{l.in_cart ? 'Add ' + (qty || '0') + ' more' : 'Add to purchase list'}</Btn>}>
      <div className="line">
        <div className="line-n">{l.name}</div>
        <div className="mute small">{l.item_no}{l.slang ? ' · ' + l.slang : ''}{l.on_hand !== undefined ? ' · in stock ' + num(l.on_hand) + ' ' + l.unit : ''}{toGive > 0 ? ' · ' + num(toGive) + ' ' + l.unit + ' to give on this indent' : ''}</div>
      </div>
      {l.in_cart ? (
        <div className="alert warn" role="status">
          {have > 0 ? <>This item is already on your purchase list: <b>{num(have)} {l.unit}</b>. What you type here is added to it.</> : <>This item is already on your purchase list, with no quantity yet.</>}
        </div>
      ) : null}
      {/* the starting figure is selected when the box opens, so typing replaces it */}
      <div onFocus={(e) => { if (e.target instanceof HTMLInputElement) e.target.select(); }} onKeyDown={(e) => { if (e.key === 'Enter' && Number(qty) > 0) { e.preventDefault(); save(); } }}>
        <Field label={l.in_cart ? 'How many more to buy?' : 'How many to buy?'} hint={l.in_cart ? undefined : 'It goes on your purchase list with this quantity. You can still change it there before sending.'}>
          <Qty value={qty} onChange={setQty} unit={l.unit} decimals={l.decimals} autoFocus />
        </Field>
      </div>
      {l.in_cart ? (
        <div className="sumline" role="status">
          <span>Final quantity on the purchase list</span>
          <b>{have > 0 ? num(have) + ' + ' + (num(Number(qty) || 0)) + ' = ' : ''}{num(total)} <small>{l.unit}</small></b>
        </div>
      ) : null}
    </Sheet>
  );
}

function EditLine(p: { line: any; onClose: () => void; onDone: () => void }) {
  const l = p.line;
  /* The item is changed by typing in its box; until another is chosen from the list, the line keeps the item it has. */
  const [item, setItem] = useState<ItemLite | undefined>(undefined);
  const [text, setText] = useState('');
  const [qty, setQty] = useState(num(l.qty));
  const [remark, setRemark] = useState(l.remark || '');
  const act = useAct();
  const half = !item && !!text.trim();
  const save = () => act.run(() => api.post('/indent-lines/' + l.id, { item_id: item ? item.id : undefined, qty, remark }), 'Saved. The original request stays on record.').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title="Change what is given" onClose={p.onClose} foot={<Btn big block kind="primary" busy={act.busy} disabled={half || (!l.item_id && !item)} onClick={save}>Save</Btn>}>
      <div className="alert small">Asked: {l.asked_name || '“' + l.asked_desc + '”'} × {num(l.asked_qty)}. This stays on record beside your change.</div>
      {l.issued === 0 ? (
        <div className="fld">
          <span>{l.item_id ? 'Item (now ' + l.name + '). Type to give another instead.' : 'Which item is it?'}</span>
          <ItemSearch item={item} text={text} onText={(t) => { setItem(undefined); setText(t); }} onPick={(it) => { setItem(it); setText(''); }} autoFocus={!l.item_id}
            placeholder={l.item_id ? 'Leave empty to keep ' + l.name : 'Item name or number'} />
          {half ? <small className="hint">Choose the item from the list under the box, or clear the box.</small> : null}
        </div>
      ) : <div className="line"><div className="line-n">{l.name}</div><div className="mute small">Some was already given, so the item cannot be changed.</div></div>}
      <Field label="Quantity to give" hint={l.issued ? 'Already given: ' + num(l.issued) : undefined}><Qty value={qty} onChange={setQty} unit={item ? item.unit : l.unit} decimals={item ? item.decimals : l.decimals !== false} /></Field>
      <Field label="Remark"><input className="inp" value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="Why it was changed" /></Field>
    </Sheet>
  );
}

function ReturnSheet(p: { ind: any; onClose: () => void; onDone: () => void }) {
  const out = p.ind.lines.filter((l: any) => l.issued - l.returned > 0);
  const [line, setLine] = useState<any>(out.length === 1 ? out[0] : null);
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState('');
  const act = useAct();
  const save = () => act.run(() => api.post(`/indents/${p.ind.id}/return`, { line_id: line.id, qty, reason }), 'Returned to stock').then((ok) => { if (ok) p.onDone(); });
  return (
    <Sheet title="Take a return" onClose={p.onClose} foot={line ? <Btn big block kind="primary" busy={act.busy} disabled={!(Number(qty) > 0) || !reason.trim()} onClick={save}>Take back {qty || '0'} {line.unit}</Btn> : undefined}>
      <div className="list">
        {out.map((l: any) => (
          <label className="check" key={l.id}>
            <input type="radio" name="retline" checked={!!line && line.id === l.id} onChange={() => { setLine(l); setQty(''); }} />
            <span>{l.name} <span className="mute">· {num(l.issued - l.returned)} {l.unit} out</span></span>
          </label>
        ))}
      </div>
      {line ? (
        <>
          <Field label="Quantity returned"><Qty value={qty} onChange={setQty} unit={line.unit} decimals={line.decimals} max={Math.round((line.issued - line.returned) * 1000) / 1000} /></Field>
          <Field label="Reason"><input className="inp" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is it coming back?" /></Field>
        </>
      ) : null}
    </Sheet>
  );
}

function GotLess(p: { issue: any; onClose: () => void; onDone: () => void }) {
  const [qty, setQty] = useState('');
  const [note, setNote] = useState('');
  const act = useAct();
  return (
    <Sheet title="I got less" onClose={p.onClose}
      foot={<Btn big block kind="bad" busy={act.busy} disabled={qty === '' || !note.trim()} onClick={() => act.run(() => api.post(`/issues/${p.issue.id}/confirm`, { got_qty: qty, note }), 'Recorded').then((ok) => { if (ok) p.onDone(); })}>Record what I received</Btn>}>
      <div className="alert">The store recorded {num(p.issue.qty)} {p.issue.unit} {p.issue.name}.</div>
      <Field label="How much reached you?"><Qty value={qty} onChange={setQty} unit={p.issue.unit} decimals /></Field>
      <Field label="What happened?"><textarea className="inp" rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Sheet>
  );
}
