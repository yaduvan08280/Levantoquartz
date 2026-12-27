/* Slabs Q.C. marked "Repolish Required". Scanning one says it has been
   polished again, and the Q.C. form offers it once more. */
import { useState } from 'react';
import { api, designOf, num, when } from '../api';
import { Badge, Card, Empty, Loading, Page, useLoad, useSession } from '../ui';
import { LastScan, sound, useScanning, type Said } from '../scan';

interface Slab { slab: string; design: string; designName: string; size: string; at: string; by: string; defects: string; remark: string; times: number }

export function Repolish() {
  const s = useSession();
  const st = useLoad<{ waiting: Slab[]; ready: Slab[] }>('/repolish', [s.waiting]);
  const [said, setSaid] = useState<Said | null>(null);
  const scanning = useScanning(async (code) => {
    try {
      const r = await api.post<{ slab: Slab }>('/repolish', { slab: code });
      sound('ok'); setSaid({ tone: 'ok', title: r.slab.slab + ' is back for Q.C.', text: 'It can now be chosen on the Q.C. Final Form.' });
      st.reload(); s.refresh();
    } catch (e: any) { sound('bad'); setSaid({ tone: 'bad', title: 'Not taken', text: String(e.message || e) }); }
  });
  const table = (list: Slab[]) => (
    <div className="scrollx" style={{ width: '100%' }}>
      <table className="tbl">
        <thead><tr><th>Slab</th><th>Design</th><th>Size</th><th className="hide-phone">Marked by Q.C.</th><th className="hide-phone">Defects and remark</th><th className="n">Times</th></tr></thead>
        <tbody>{list.map((x) => (
          <tr key={x.slab}><td className="mono">{x.slab}</td><td>{designOf(x.design, x.designName)}</td><td>{x.size}</td><td className="hide-phone">{when(x.at)}{x.by ? ' · ' + x.by : ''}</td>
            <td className="hide-phone">{[x.defects, x.remark].filter(Boolean).join(' · ') || <span className="mute">None</span>}</td><td className="n">{x.times}</td></tr>
        ))}</tbody>
      </table>
    </div>
  );
  const d = st.data;
  return (
    <Page title="Repolish" sub="Slabs Q.C. sent back. Scan each one once it has been polished again." action={scanning.buttons}>
      {scanning.camera}
      <LastScan said={said} />
      <Loading state={st} />
      {d ? <>
        <Card title={<>Waiting to be scanned <Badge tone={d.waiting.length ? 'warn' : 'mute'}>{num(d.waiting.length)}</Badge></>} sub="Marked Repolish Required on the Q.C. form">
          {d.waiting.length ? table(d.waiting) : <Empty><b>No slab is waiting</b>Slabs marked Repolish Required on the Q.C. form appear here.</Empty>}
        </Card>
        {d.ready.length ? <Card title={<>Scanned, waiting for Q.C. <Badge tone="info">{num(d.ready.length)}</Badge></>} sub="On the Q.C. Final Form now">{table(d.ready)}</Card> : null}
      </> : null}
    </Page>
  );
}
