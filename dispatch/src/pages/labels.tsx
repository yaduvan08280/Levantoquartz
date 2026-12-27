/* Barcode labels again: for stock made before labels, and for ones that were
   torn or washed off. New ones print by themselves after a Q.C. entry, on the
   computer chosen here as the label printer. */
import { useEffect, useState } from 'react';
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
  const look = () => act.run(async () => {
    const r = await api.post<{ found: Slab[]; unknown: string[] }>('/labels', { text });
    setFound(r.found); setUnknown(r.unknown);
  });
  return (
    <Page title="Labels" sub="Barcode labels, 75 × 15 mm. They print by themselves after each Q.C. entry; print them again here.">
      <Split side={<>
        {st.data ? <PrinterCard printer={st.data.printer} waiting={st.data.waiting} reload={reload} /> : null}
        <Card title="Print labels">
          <Field label="Slab numbers" hint="One or more, with a space or a new line between them."><textarea className="inp" rows={3} value={text} spellCheck={false} autoCapitalize="characters" onChange={(e) => { setText(e.target.value.toUpperCase()); setFound([]); setUnknown([]); }} /></Field>
          <Field label="Labels for each slab"><input className="inp" inputMode="numeric" value={copies} maxLength={2} onChange={(e) => setCopies(e.target.value.replace(/\D/g, ''))} /></Field>
          {unknown.length ? <div className="alert bad">Not in the records: {unknown.join(', ')}</div> : null}
          {found.length ? <>
            <div className="preview" dangerouslySetInnerHTML={{ __html: SlabLabels.svg(found[0].slab) }} />
            <div className="small mute">{found.length === 1 ? designOf(found[0].design, found[0].designName) + ' · ' + found[0].size : plural(found.length, 'slab') + '. The first is shown.'}</div>
            <Btn kind="primary" block onClick={() => print(found.map((x) => x.slab))}>Print {plural(found.length * (Number(copies) || 3), 'label')}</Btn>
          </> : <Btn kind="primary" block busy={act.busy} disabled={!text.trim()} onClick={look}>Find</Btn>}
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
