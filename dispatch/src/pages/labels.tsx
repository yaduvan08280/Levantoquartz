/* Barcode labels again: for stock made before labels, and for ones that were
   torn or washed off. New ones print by themselves after a Q.C. entry, on the
   computer chosen here as the label printer. */
import { useEffect, useRef, useState } from 'react';
import { api, designOf, plural, when } from '../api';
import { Badge, Btn, Card, Empty, Field, Loading, Page, Row, Split, toast, useAct, useLoad } from '../ui';

interface Slab { slab: string; design: string; designName: string; size: string; grade: string; at?: string; by?: string }
declare const SlabLabels: { svg: (slab: string) => string; print: (slabs: string[], copies?: number) => Promise<void>; isPhone: () => boolean };
interface Printer { set: boolean; on: boolean; by: string; at: number; per: number }
interface Waiting { slab: string; copies: number; by: string; at: string }

export function Labels() {
  const st = useLoad<{ latest: Slab[]; printer: Printer; waiting: Waiting[] }>('/labels'), reload = st.reload, printer = st.data?.printer;
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === 'visible') reload(); }, 8000); return () => clearInterval(t); }, [reload]);
  const [text, setText] = useState(''), [copies, setCopies] = useState('3');
  const [found, setFound] = useState<Slab[]>([]), [unknown, setUnknown] = useState<string[]>([]);
  const act = useAct();
  /* To the label printer's computer where there is one; a computer without one prints by itself. */
  const print = (slabs: string[]) => {
    if (!printer?.set && !SlabLabels.isPhone()) { SlabLabels.print(slabs, Number(copies) || 3).catch((e) => toast('Could not print: ' + (e.message || e), true)); return; }
    void act.run(async () => {
      const r = await api.post<{ printer: Printer }>('/labels/print', { slabs, copies: Number(copies) || 3 });
      toast(r.printer.on ? (r.printer.per > 1 ? 'Sent. It prints when the sheet has ' + r.printer.per + ' slabs' : 'Sent to the label printer') : r.printer.set ? 'Waiting: the label printer’s computer is off' : 'Waiting: no label printer has been set up yet'); reload();
    });
  };
  const look = (all = text) => act.run(async () => {
    const r = await api.post<{ found: Slab[]; unknown: string[] }>('/labels', { text: all });
    setFound(r.found); setUnknown(r.unknown);
  });
  return (
    <Page title="Labels" sub="Barcode labels, 75 × 15 mm. They print by themselves after each Q.C. entry; print them again here.">
      <Split side={<>
        {st.data ? <PrinterCard printer={st.data.printer} waiting={st.data.waiting} reload={reload} /> : null}
        <Card title="Print labels">
          <Field label="Slab numbers" hint="One or more, with a space or a new line between them."><SlabPicker value={text} onChange={(v) => { setText(v); setFound([]); setUnknown([]); }} onPick={(v) => { setText(v); void look(v); }} /></Field>
          <Field label="Labels for each slab"><input className="inp" inputMode="numeric" value={copies} maxLength={2} onChange={(e) => setCopies(e.target.value.replace(/\D/g, ''))} /></Field>
          {unknown.length ? <div className="alert bad">Not in the records: {unknown.join(', ')}</div> : null}
          {found.length ? <>
            <div className="preview" dangerouslySetInnerHTML={{ __html: SlabLabels.svg(found[0].slab) }} />
            <div className="small mute">{found.length === 1 ? designOf(found[0].design, found[0].designName) + ' · ' + found[0].size : plural(found.length, 'slab') + '. The first is shown.'}</div>
            <Btn kind="primary" block onClick={() => print(found.map((x) => x.slab))}>Print {plural(found.length * (Number(copies) || 3), 'label')}</Btn>
          </> : <Btn kind="primary" block busy={act.busy} disabled={!text.trim()} onClick={() => void look()}>Find</Btn>}
        </Card>
      </>}>
        <Card title="Latest from Q.C." sub="Newest first">
          <Loading state={st} />
          <div className="plist" style={{ width: '100%' }}>
            {(st.data?.latest || []).map((x) => (
              <Row key={x.slab} title={<span className="mono">{x.slab}</span>} sub={[designOf(x.design, x.designName), x.size, 'Grade: ' + x.grade, when(x.at)].filter(Boolean).join(' · ')} right={<Btn kind="ghost" small onClick={() => print([x.slab])}>Print</Btn>} />
            ))}
            {st.data && !st.data.latest.length ? <Empty><b>No Q.C. entries yet</b></Empty> : null}
          </div>
        </Card>
      </Split>
    </Page>
  );
}

/** The computer the labels come out at, and what is waiting for it. */
function PrinterCard({ printer, waiting, reload }: { printer: Printer; waiting: Waiting[]; reload: () => void }) {
  const act = useAct(), phone = SlabLabels.isPhone();
  const here = () => {
    if (printer.on && !confirm('Another computer is printing the labels now. Use this one instead?')) return;
    void act.run(async () => {
      const r = await api.post<{ key: string }>('/labels/station');
      localStorage.setItem('lev_station', r.key);
      location.href = '/label-station';
    });
  };
  return (
    <Card title={<>Label printer <Badge tone={printer.on ? 'ok' : 'warn'}>{printer.on ? 'On' : printer.set ? 'Off' : 'Not set up'}</Badge></>}>
      <div className="small" style={{ width: '100%' }}>{printer.on ? (printer.per > 1 ? 'On A4 paper: labels print when ' + printer.per + ' slabs are ready. Set up by ' : 'Labels from Q.C. phones are printing. Set up by ') + printer.by + '.'
        : printer.set ? 'Its computer is off, or the label printer page is closed. Open that page there and waiting labels print.'
        : 'Choose the computer the label printer is connected to. Labels from Q.C. phones print there.'}</div>
      {waiting.length ? <div className="alert" style={{ width: '100%' }}><b>{plural(waiting.length, 'slab')} waiting:</b> {waiting.slice(0, 8).map((w) => w.slab).join(', ')}{waiting.length > 8 ? ' and ' + (waiting.length - 8) + ' more' : ''}</div> : null}
      {phone ? (printer.set ? null : <div className="small mute">Open this screen on that computer to set it up.</div>)
        : <Btn kind={printer.on ? 'ghost' : 'primary'} block busy={act.busy} onClick={here}>Use this computer</Btn>}
      {waiting.length ? <Btn kind="ghost" block disabled={act.busy} onClick={() => { if (confirm('Remove ' + plural(waiting.length, 'slab') + ' from the waiting labels? They can be printed again from this screen.')) void act.run(async () => { await api.post('/labels/clear'); reload(); }, 'Removed'); }}>Clear waiting labels</Btn> : null}
      {printer.set ? <Btn kind="ghost" block disabled={act.busy} onClick={() => { if (confirm('Stop printing on that computer? New labels wait until a computer is chosen again.')) void act.run(async () => { await api.post('/labels/station/off'); reload(); }, 'Turned off'); }}>Turn off</Btn> : null}
    </Card>
  );
}

/** Slab numbers, with the ones in the records that match what is being typed. Choosing one completes the number at the cursor. */
function SlabPicker(p: { value: string; onChange: (v: string) => void; onPick: (v: string) => void }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [word, setWord] = useState(''), [at, setAt] = useState(0);
  const [hits, setHits] = useState<{ q: string; total: number; slabs: Slab[] } | null>(null);
  /* The number the cursor is in: where it begins and ends in the text. */
  const part = (v: string, pos: number) => {
    let a = pos, b = pos;
    while (a > 0 && !/[\s,;]/.test(v[a - 1])) a--;
    while (b < v.length && !/[\s,;]/.test(v[b])) b++;
    return { a, b, word: v.slice(a, b) };
  };
  useEffect(() => {
    if (word.length < 2) { setHits(null); return; }
    let live = true;
    const t = setTimeout(() => {
      api.get<{ total: number; slabs: Slab[] }>('/labels/like?q=' + encodeURIComponent(word)).then((r) => { if (live) { setHits({ q: word, total: r.total, slabs: r.slabs }); setAt(0); } }, () => { if (live) setHits(null); });
    }, 120);
    return () => { live = false; clearTimeout(t); };
  }, [word]);
  const show = hits && word.length >= 2 ? hits : null;
  const pick = (slab: string) => {
    const { a, b } = part(p.value, box.current ? box.current.selectionStart : p.value.length);
    const next = p.value.slice(0, a) + slab + (p.value.slice(b) || ' ');
    setWord(''); p.onPick(next);
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(a + slab.length + 1, a + slab.length + 1); });
  };
  const mark = (slab: string, q: string) => { const i = slab.toUpperCase().indexOf(q); return i < 0 ? slab : <>{slab.slice(0, i)}<mark>{slab.slice(i, i + q.length)}</mark>{slab.slice(i + q.length)}</>; };
  return (
    <>
      <textarea ref={box} className="inp" rows={3} value={p.value} spellCheck={false} autoComplete="off" autoCapitalize="characters" placeholder="Type any part of a number"
        onChange={(e) => { const v = e.target.value.toUpperCase(); p.onChange(v); setWord(part(v, e.target.selectionStart).word); }}
        onKeyDown={(e) => {
          if (!show || !show.slabs.length) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((at + (e.key === 'ArrowDown' ? 1 : show.slabs.length - 1)) % show.slabs.length); }
          else if ((e.key === 'Enter' || e.key === 'Tab') && show.q === word) { e.preventDefault(); pick(show.slabs[at].slab); }
          else if (e.key === 'Escape') setWord('');
        }} />
      {show ? (
        <div className="picks" role="listbox">
          {show.slabs.map((x, i) => (
            <button key={x.slab} type="button" role="option" aria-selected={i === at} className={i === at ? 'on' : ''} onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.preventDefault(); pick(x.slab); }}>
              <b>{mark(x.slab, show.q)}</b><span>{[designOf(x.design, x.designName), x.size, x.grade && 'Grade: ' + x.grade].filter(Boolean).join(' · ')}</span>
            </button>
          ))}
          {!show.slabs.length ? <div className="picks-n">No slab number has “{show.q}” in it.</div>
            : show.total > show.slabs.length ? <div className="picks-n">{plural(show.total - show.slabs.length, 'more match', 'more match')}. Type more of the number.</div> : null}
        </div>
      ) : null}
    </>
  );
}
