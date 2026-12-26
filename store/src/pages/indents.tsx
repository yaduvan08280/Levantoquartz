/* Indents: raising a slip, the store's queue, issuing by scan, confirming
   what was received, and returns. */
import { useState } from 'react';
import { api, when, num, type Uploaded } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, SlipTag, Sheet, ReasonSheet, Qty, ItemPicker, FilePick, Files, Tabs, KV, Split,
  useLoad, useAct, useSession, useCan, go, query, toast, statusTone, statusWord, type ItemLite
} from '../ui';
import { Scanner } from '../scan';

interface DraftLine { key: number; item?: ItemLite; desc: string; qty: string; files: Uploaded[] }
let nextKey = 1;

/* ------------------------------------------------------------ raising -- */
export function NewIndent() {
  const q = query();
  const slip = (q.get('slip') || 'green') as 'green' | 'red' | 'yellow';
  const parentId = Number(q.get('breakdown') || q.get('maintenance')) || 0;
  const parent = useLoad<any>(slip === 'red' ? '/breakdowns/' + parentId : slip === 'yellow' ? '/maintenance/' + parentId : null);
  const sections = useLoad<{ sections: { id: number; name: string; active: boolean }[] }>(slip === 'green' ? '/sections' : null);
  const [section, setSection] = useState(0);
  const [purpose, setPurpose] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [picking, setPicking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanErr, setScanErr] = useState('');
  const scanAct = useAct();
  const [files, setFiles] = useState<Uploaded[]>([]);
  const act = useAct();
  const p = parent.data ? (parent.data.breakdown || parent.data.maintenance) : null;
  const set = (key: number, patch: Partial<DraftLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  /* A scanned label adds its item to the list. The scan box stays open for the next one. */
  const onScan = async (barcode: string) => {
    setScanErr('');
    const ok = await scanAct.run(async () => {
      const r = await api.post<{ item: ItemLite }>('/scan', { barcode });
      const same = (l: DraftLine) => !!l.item && l.item.id === r.item.id;
      const dup = lines.some(same);
      if (!dup) setLines((ls) => (ls.some(same) ? ls : ls.concat({ key: nextKey++, item: r.item, desc: '', qty: '', files: [] })));
      toast(dup ? r.item.name + ' is already on the list' : 'Added: ' + r.item.name);
    });
    if (!ok) setScanErr('That label was not accepted. See the message, then scan again.');
  };
  const send = () => act.run(async () => {
    const r = await api.post<{ indent: { id: number; code: string } }>('/indents', {
      slip, section_id: section, purpose, breakdown_id: slip === 'red' ? parentId : undefined, maintenance_id: slip === 'yellow' ? parentId : undefined,
      files: files.map((f) => f.id),
      lines: lines.map((l) => ({ item_id: l.item ? l.item.id : undefined, desc: l.item ? undefined : l.desc, qty: l.qty, files: l.files.map((f) => f.id) }))
    });
    toast(r.indent.code + ' sent to the store');
    go('#/indents/' + r.indent.id);
  });

  return (
    <Page title={slip === 'green' ? 'New indent' : slip === 'red' ? 'Red slip' : 'Yellow slip'}
      sub={p ? p.code + ' · ' + p.section : 'Ask the store for what you need. It goes to the store person at once.'} back>
      {slip !== 'green' ? <Loading state={parent} /> : null}
      <Split phone="last" side={
        <Card title="This indent" sub={lines.length ? lines.length + ' item' + (lines.length > 1 ? 's' : '') : 'No items yet'}>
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
          <Btn block kind="primary" busy={act.busy} disabled={!lines.length || !purpose.trim() || (slip === 'green' && !section)} onClick={send}>Send to the store</Btn>
          {!lines.length ? <small className="hint">Add at least one item.</small> : slip === 'green' && !section ? <small className="hint">Choose the plant section.</small> : !purpose.trim() ? <small className="hint">Say what it is for.</small> : null}
        </Card>
      }>
        <Card title="Items" sub="Search by number, name or what you call it">
          {lines.map((l) => (
            <div className="line" key={l.key}>
              <div className="line-h">
                <div>
                  {l.item ? <><div className="line-n">{l.item.name}</div><div className="mute small">{l.item.item_no}{l.item.available !== undefined ? ' · ' + num(l.item.available) + ' ' + l.item.unit + ' available' : ''}</div></> : <div className="line-n">Item not known</div>}
                </div>
                <button className="link" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove</button>
              </div>
              {!l.item ? (
                <>
                  <Field label="Describe what you need"><textarea className="inp" rows={2} value={l.desc} onChange={(e) => set(l.key, { desc: e.target.value })} /></Field>
                  <FilePick kind="indent" video files={l.files} onChange={(f) => set(l.key, { files: f })} max={3} />
                </>
              ) : null}
              <Field label="Quantity"><Qty value={l.qty} onChange={(v) => set(l.key, { qty: v })} unit={l.item?.unit} decimals={l.item ? l.item.decimals : true} /></Field>
            </div>
          ))}
          {!lines.length ? <Empty><b>Nothing added yet</b>Add each item you need, with its quantity.</Empty> : null}
          <div className="btnrow">
            <Btn kind="dark" onClick={() => setPicking(true)}>+ Add an item</Btn>
            <Btn kind="ghost" onClick={() => { setScanErr(''); setScanning(true); }}>Scan a label</Btn>
            <Btn kind="ghost" onClick={() => setLines((ls) => ls.concat({ key: nextKey++, desc: '', qty: '', files: [] }))}>I don't know its name</Btn>
          </div>
        </Card>
      </Split>
      {scanning ? <Scanner title="Scan the items you need" hint="Scan each item's label, one after another. Type the quantities afterwards." busy={scanAct.busy} error={scanErr}
        onClose={() => setScanning(false)} onCode={onScan} /> : null}
      {picking ? <ItemPicker exclude={lines.filter((l) => l.item).map((l) => l.item!.id)} onClose={() => setPicking(false)}
        onPick={(it) => { setLines((ls) => ls.concat({ key: nextKey++, item: it, desc: '', qty: '', files: [] })); setPicking(false); }} /> : null}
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

export function MyIndents() {
  const s = useSession(), can = useCan();
  const st = useLoad<{ indents: any[] }>('/indents?mine=1', [s.unread, s.to_confirm]);
  return (
    <Page title="My indents" back="#/" action={can('indent') ? <Btn small kind="primary" onClick={() => go('#/new')}>New</Btn> : undefined}>
      <Loading state={st} />
      <Card><div className="list">
        {(st.data?.indents || []).map((i) => <IndentRow key={i.id} i={i} />)}
        {st.data && !st.data.indents.length ? <Empty>You have not raised an indent yet.</Empty> : null}
      </div></Card>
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
    <Page title="Indents" back="#/">
      <Tabs value={tab} onChange={setTab} options={[['open', 'To issue'], ['fulfilled', 'Open for returns'], ['closed', 'Closed']]} />
      {red.length ? <div className="redbar" role="alert" onClick={() => go('#/indents/' + red[0].id)}><b>{red.length} red slip{red.length > 1 ? 's' : ''} first</b><span>Nothing else can be issued while a red slip has stock waiting.</span></div> : null}
      <Loading state={st} />
      <Card><div className="list">
        {list.map((i) => <IndentRow key={i.id} i={i} store />)}
        {st.data && !list.length ? <Empty>{tab === 'open' ? 'No indents are waiting.' : 'Nothing here.'}</Empty> : null}
      </div></Card>
    </Page>
  );
}

/* ------------------------------------------------------------ one slip -- */
export function IndentView(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<{ indent: any }>('/indents/' + p.id, [s.unread]);
  const act = useAct();
  const [scan, setScan] = useState(false);
  const [scanErr, setScanErr] = useState('');
  const [give, setGive] = useState<{ barcode: string; line: any } | null>(null);
  const [giveQty, setGiveQty] = useState('');
  const [edit, setEdit] = useState<any>(null);
  const [ret, setRet] = useState<any>(null);
  const [confirm, setConfirm] = useState<any>(null);
  const [sheet, setSheet] = useState<'finish' | 'cancel' | null>(null);
  const [hearts, setHearts] = useState<number[]>([]);
  const ind = st.data?.indent;
  const store = can('store');
  const done = () => { st.reload(); s.refresh(); };

  const onCode = async (barcode: string) => {
    setScanErr('');
    const ok = await act.run(async () => {
      const r = await api.post<{ line: any }>(`/indents/${p.id}/scan`, { barcode });
      setGive({ barcode, line: r.line }); setGiveQty(''); setScan(false);
    }).catch(() => false);
    if (!ok) setScanErr('That label was not accepted. See the message, then scan the right item.');
  };
  const issue = () => act.run(async () => {
    const r = await api.post<{ fulfilled: boolean }>(`/indents/${p.id}/issue`, { barcode: give!.barcode, qty: giveQty });
    toast(r.fulfilled ? 'Given. The indent is complete.' : 'Given. Stock reduced.');
    setGive(null); done();
  });
  const heart = (itemId: number) => act.run(async () => {
    await api.post('/cart', { item_id: itemId, source: 'heart' });
    setHearts((h) => h.concat(itemId));
  }, 'Added to the purchase list');

  if (!ind) return <Page title="Indent" back><Loading state={st} /></Page>;
  const waiting = ind.issues.filter((x: any) => !x.confirmed_at);
  const canReturn = store && (ind.status === 'open' || ind.status === 'fulfilled') && ind.lines.some((l: any) => l.issued - l.returned > 0);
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
        {(store && ind.status === 'open') || canReturn || (ind.mine && ind.status === 'open' && !ind.issues.length) ? (
          <Card title="What to do">
            {store && ind.status === 'open' ? <Btn block kind="primary" onClick={() => { setScanErr(''); setScan(true); }}>Scan an item to give</Btn> : null}
            {store && ind.status === 'open' ? <small className="hint">Scan the 2D label on the item. An item cannot be picked by hand.</small> : null}
            {canReturn ? <Btn block kind="dark" onClick={() => setRet({})}>Take a return</Btn> : null}
            {store && ind.status === 'open' ? <Btn block kind="ghost" onClick={() => setSheet('finish')}>Nothing more to give</Btn> : null}
            {ind.mine && ind.status === 'open' && !ind.issues.length ? <Btn block kind="ghost" onClick={() => setSheet('cancel')}>Cancel this indent</Btn> : null}
          </Card>
        ) : null}
      </>}>
      <Card title="Items">
        {ind.lines.map((l: any) => {
          const left = Math.round((l.qty - l.issued) * 1000) / 1000;
          return (
            <div className="line" key={l.id}>
              <div className="line-h">
                <div>
                  <div className="line-n">{l.name || 'Item not known'}</div>
                  <div className="mute small">{l.item_no || l.asked_desc}{l.slang ? ' · ' + l.slang : ''}</div>
                </div>
                {store && l.item_id ? (
                  <button className={'heart' + (hearts.includes(l.item_id) ? ' on' : '')} aria-label="Add to the purchase list" title="Add to the purchase list" onClick={() => heart(l.item_id)}>
                    <svg viewBox="0 0 24 24"><path d="M12 20s-7-4.500-7-10a4 4 0 0 1 7-2.500A4 4 0 0 1 19 10c0 5.500-7 10-7 10z" /></svg>
                  </button>
                ) : null}
                <div className="fig" style={{ fontSize: 20 }}>{num(l.qty)} <small className="mute">{l.unit}</small></div>
              </div>
              {l.changed ? (
                <div className="alert warn small">
                  Asked {l.asked_name ? (l.asked_name !== l.name ? l.asked_name + ' × ' : '') : '“' + l.asked_desc + '” × '}{num(l.asked_qty)}, given {l.name ? (l.asked_name && l.asked_name !== l.name ? l.name + ' × ' : '') : ''}{num(l.qty)}.
                  Changed by {l.changed_by}, {when(l.changed_at)}.{l.remark ? ' ' + l.remark : ''}
                </div>
              ) : l.remark ? <div className="mute small">{l.remark}</div> : null}
              <Files files={ind.files.filter((f: any) => f.entity === 'indent_line' && Number(f.entity_id) === l.id)} />
              <div className="small">
                Given <b>{num(l.issued)}</b>{l.returned ? <>, returned <b>{num(l.returned)}</b></> : null}{l.status === 'open' ? <>, <b>{num(left)}</b> to give</> : null}
                {store && l.item_id && l.status === 'open' ? <span className="mute"> · in stock {num(l.on_hand)}{ind.slip === 'red' ? ', held for this slip ' + num(l.reserved_here) : ''}</span> : null}
              </div>
              {l.short > 0 ? <div className="alert bad small">Short by {num(l.short)} {l.unit}. It will be held for this slip as soon as stock arrives.</div> : null}
              {store && ind.status === 'open' && l.status === 'open' ? <Btn small kind="ghost" onClick={() => setEdit(l)}>{l.item_id ? 'Change quantity or item' : 'Choose the item'}</Btn> : null}
            </div>
          );
        })}
      </Card>
      {ind.issues.length ? (
        <Card title="Given">
          <div className="list">{ind.issues.map((x: any) => (
            <Row key={x.id} title={<>{num(x.qty)} {x.unit} {x.name}</>} sub={<>By {x.issued_by}, {when(x.issued_at)}{x.got_note ? ' · ' + x.got_note : ''}</>}
              right={x.confirmed_at ? <Badge tone={x.got_qty < x.qty ? 'bad' : 'ok'}>{x.got_qty < x.qty ? 'Got ' + num(x.got_qty) : 'Confirmed'}</Badge> : <Badge tone="warn">Not confirmed</Badge>} />
          ))}</div>
        </Card>
      ) : null}
      {ind.returns.length ? (
        <Card title="Returned">
          <div className="list">{ind.returns.map((x: any) => <Row key={x.id} title={<>{num(x.qty)} {x.unit} {x.name}</>} sub={<>{x.reason} · taken by {x.taken_by}, {when(x.at)}</>} />)}</div>
        </Card>
      ) : null}
      </Split>

      {scan ? <Scanner title={'Give on ' + ind.code} onClose={() => setScan(false)} onCode={onCode} busy={act.busy} error={scanErr} /> : null}
      {give ? (
        <Sheet title={give.line.name} onClose={() => setGive(null)}
          foot={<Btn big block kind="primary" busy={act.busy} disabled={!(Number(giveQty) > 0)} onClick={issue}>Give {giveQty || '0'} {give.line.unit}</Btn>}>
          <div className="alert ok">Scanned: {give.line.item_no}. {num(give.line.left)} {give.line.unit} to give on this indent{give.line.can_give < give.line.left ? ', ' + num(give.line.can_give) + ' can be given now' : ''}.</div>
          <div onKeyDown={(e) => { if (e.key === 'Enter' && Number(giveQty) > 0) { e.preventDefault(); issue(); } }}>
            <Field label="Quantity given" hint="Type the quantity and press Enter."><Qty value={giveQty} onChange={setGiveQty} unit={give.line.unit} decimals={give.line.decimals} max={give.line.can_give} autoFocus /></Field>
          </div>
        </Sheet>
      ) : null}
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

function EditLine(p: { line: any; onClose: () => void; onDone: () => void }) {
  const l = p.line;
  const [item, setItem] = useState<ItemLite | null>(null);
  const [qty, setQty] = useState(num(l.qty));
  const [remark, setRemark] = useState(l.remark || '');
  const [picking, setPicking] = useState(!l.item_id);
  const act = useAct();
  const save = () => act.run(() => api.post('/indent-lines/' + l.id, { item_id: item ? item.id : undefined, qty, remark }), 'Saved. The original request stays on record.').then((ok) => { if (ok) p.onDone(); });
  if (picking) return <ItemPicker title="Which item is it?" onClose={() => (l.item_id ? setPicking(false) : p.onClose())} onPick={(it) => { setItem(it); setPicking(false); }} />;
  return (
    <Sheet title="Change what is given" onClose={p.onClose} foot={<Btn big block kind="primary" busy={act.busy} onClick={save}>Save</Btn>}>
      <div className="alert small">Asked: {l.asked_name || '“' + l.asked_desc + '”'} × {num(l.asked_qty)}. This stays on record beside your change.</div>
      <div className="line">
        <div className="line-h"><div className="line-n">{item ? item.name : l.name || 'Item not chosen'}</div>{l.issued === 0 ? <button className="link" onClick={() => setPicking(true)}>Change item</button> : null}</div>
      </div>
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
