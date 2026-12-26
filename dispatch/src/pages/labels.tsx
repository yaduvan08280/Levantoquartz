/* Barcode labels again: for stock made before labels, and for ones that were
   torn or washed off. New ones print by themselves after a Q.C. entry. */
import { useState } from 'react';
import { api, designOf, plural, when } from '../api';
import { Btn, Card, Empty, Field, Loading, Page, Row, Split, toast, useAct, useLoad } from '../ui';

interface Slab { slab: string; design: string; designName: string; size: string; grade: string; at?: string; by?: string }
declare const SlabLabels: { svg: (slab: string) => string; print: (slabs: string[], copies?: number) => Promise<void> };

export function Labels() {
  const st = useLoad<{ latest: Slab[] }>('/labels');
  const [text, setText] = useState(''), [copies, setCopies] = useState('3');
  const [found, setFound] = useState<Slab[]>([]), [unknown, setUnknown] = useState<string[]>([]);
  const act = useAct();
  const print = (slabs: string[]) => { SlabLabels.print(slabs, Number(copies) || 3).catch((e) => toast('Could not print: ' + (e.message || e), true)); };
  const look = () => act.run(async () => {
    const r = await api.post<{ found: Slab[]; unknown: string[] }>('/labels', { text });
    setFound(r.found); setUnknown(r.unknown);
  });
  return (
    <Page title="Labels" sub="Barcode labels, 75 × 15 mm. They print by themselves after each Q.C. entry; print them again here.">
      <Split side={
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
      }>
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
