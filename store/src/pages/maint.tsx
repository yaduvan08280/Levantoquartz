/* Breakdowns (reported in two taps, handled by maintenance) and logged
   maintenance, now or upcoming. The items they need are asked for from here
   as red and yellow slips. */
import { useState, type ReactNode } from 'react';
import { api, when } from '../api';
import {
  Page, Card, Btn, Field, Row, Empty, Loading, Badge, SlipTag, Sheet, ReasonSheet, Qty, Tabs, KV,
  useLoad, useAct, useSession, useCan, go, toast, statusTone, statusWord
, Split } from '../ui';
import { Grid, useWide, type Col } from '../grid';

/** A date as a number, for a column to be sorted by. */
const stamp = (v: unknown): number | null => (v ? new Date(String(v)).getTime() : null);
const DASH = <span className="mute">-</span>;

/* A screen's main list stands on its own on a computer, as the item list does; on a phone it stays in its card. */
function Listing(p: { children: ReactNode }) {
  const wide = useWide();
  return wide ? <>{p.children}</> : <Card>{p.children}</Card>;
}

/* ------------------------------------------------------------ shared -- */
function Sections(p: { value: number; onChange: (id: number) => void }) {
  const st = useLoad<{ sections: { id: number; name: string; active: boolean }[] }>('/sections');
  const list = (st.data?.sections || []).filter((s) => s.active);
  return (
    <>
      <Loading state={st} />
      <div className="secttiles">
        {list.map((s) => <button key={s.id} type="button" className={'sect' + (p.value === s.id ? ' on' : '')} onClick={() => p.onChange(s.id)}>{s.name}</button>)}
      </div>
      {st.data && !list.length ? <Empty>No plant sections have been set up yet.</Empty> : null}
    </>
  );
}

/** The slips raised under one breakdown or one maintenance. */
function Slips(p: { slip: 'red' | 'yellow'; indents: any[] }) {
  if (!p.indents.length) {
    return (
      <Card title={p.slip === 'red' ? 'Red slips' : 'Yellow slips'} sub="Items asked for under this number">
        <Empty><b>No {p.slip} slip yet</b>{p.slip === 'red' ? 'Raise one for the items this breakdown needs. They are held for it at once.' : 'Raise one for the items this maintenance needs.'}</Empty>
      </Card>
    );
  }
  return (
    <Card title={p.slip === 'red' ? 'Red slips' : 'Yellow slips'} sub="Items asked for under this number">
      <Grid rows={p.indents} rowKey={(i) => i.id} onOpen={(i) => go('#/indents/' + i.id)}
        cols={[
          { head: 'Slip', val: (i) => i.code, cell: (i) => <><SlipTag slip={p.slip} /> <span className="code">{i.code}</span></>, nowrap: true },
          { head: 'Purpose', val: (i) => i.purpose, cell: (i) => i.purpose || DASH, w: 180 },
          { head: 'Raised', val: (i) => stamp(i.created_at), cell: (i) => when(i.created_at), nowrap: true },
          { head: 'Status', val: (i) => statusWord(i.status), cell: (i) => <Badge tone={statusTone(i.status)}>{statusWord(i.status)}</Badge>, nowrap: true }
        ]}
        phone={(i) => (
          <Row onClick={() => go('#/indents/' + i.id)} title={<><SlipTag slip={p.slip} /> {i.code}</>} sub={i.purpose}
            right={<><Badge tone={statusTone(i.status)}>{statusWord(i.status)}</Badge><span className="mute small">{when(i.created_at)}</span></>} />
        )} />
    </Card>
  );
}

const bdWord = (s: string) => (s === 'open' ? 'Not attended yet' : statusWord(s));
const bdTone = (s: string) => (s === 'open' ? 'bad' : statusTone(s));

/** "1 h 30 min", "2 h", "45 min". */
function duration(minutes: number): string {
  const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
  return (h ? h + ' h' : '') + (h && m ? ' ' : '') + (m || !h ? m + ' min' : '');
}
const shutdownWords = (m: { shutdown: boolean; shutdown_minutes: number }) => (m.shutdown ? 'Shutdown ' + duration(Number(m.shutdown_minutes) || 0) : 'No shutdown');
const plannedWords = (v: string) => (new Date(v).toDateString() === new Date().toDateString() ? 'Today, ' : '') + when(v);

/* -------------------------------------------------------- breakdowns -- */
export function BreakdownNew() {
  const [section, setSection] = useState(0);
  const [note, setNote] = useState('');
  const act = useAct();
  const send = () => act.run(async () => {
    const r = await api.post<{ breakdown: { id: number; code: string } }>('/breakdowns', { section_id: section, note: note.trim() });
    toast(r.breakdown.code + ' reported. Maintenance has been told.');
    go('#/breakdowns/' + r.breakdown.id);
  });
  return (
    <Page title="Report a breakdown" sub="Pick the section. Maintenance is told at once." back>
      <Split phone="last" side={
        <Card title="Report it">
          <label className="fld"><span>What happened? (optional)</span>
            <textarea className="inp" rows={3} maxLength={400} placeholder="A few words, if it helps" value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <Btn block kind="bad" busy={act.busy} disabled={!section} onClick={send}>Report breakdown</Btn>
          {!section ? <small className="hint">Choose the section first.</small> : null}
        </Card>
      }>
        <Card title="Where is it?"><Sections value={section} onChange={setSection} /></Card>
      </Split>
    </Page>
  );
}

export function Breakdowns() {
  const s = useSession(), can = useCan();
  const st = useLoad<{ breakdowns: any[] }>('/breakdowns', [s.unread]);
  const list = st.data?.breakdowns || [];
  const cols: Col<any>[] = [
    { head: 'Breakdown', val: (b) => b.code, cell: (b) => <span className="code">{b.code}</span>, nowrap: true },
    { head: 'Section', val: (b) => b.section, cell: (b) => <b>{b.section}</b>, w: 130 },
    { head: 'What happened', val: (b) => b.note, cell: (b) => b.note || DASH, w: 200 },
    { head: 'Reported by', val: (b) => b.reported_by, cell: (b) => b.reported_by },
    { head: 'Reported', val: (b) => stamp(b.reported_at), cell: (b) => when(b.reported_at), nowrap: true },
    { head: 'Status', val: (b) => bdWord(b.status), cell: (b) => <Badge tone={bdTone(b.status)}>{bdWord(b.status)}</Badge>, nowrap: true }
  ];
  return (
    <Page title="Breakdowns" back="#/" action={can('indent') ? <Btn small kind="primary" onClick={() => go('#/breakdowns/new')}>Report</Btn> : undefined}>
      <Loading state={st} />
      {st.data ? (
        <Listing>
          <Grid rows={list} cols={cols} rowKey={(b) => b.id} noun="breakdowns" onOpen={(b) => go('#/breakdowns/' + b.id)}
            tone={(b) => (b.status === 'open' ? 'red' : undefined)}
            empty={<Empty>No breakdowns have been reported.</Empty>}
            phone={(b) => (
              <Row tone={b.status === 'open' ? 'red' : undefined} onClick={() => go('#/breakdowns/' + b.id)}
                title={<>{b.code} · {b.section}</>}
                sub={<>Reported by {b.reported_by}{b.note ? ' · ' + b.note : ''}</>}
                right={<><Badge tone={bdTone(b.status)}>{bdWord(b.status)}</Badge><span className="mute small">{when(b.reported_at)}</span></>} />
            )} />
        </Listing>
      ) : null}
    </Page>
  );
}

export function BreakdownView(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<{ breakdown: any }>('/breakdowns/' + p.id, [s.unread]);
  const act = useAct();
  const [sheet, setSheet] = useState<'resolve' | 'cancel' | null>(null);
  const b = st.data?.breakdown;
  const done = () => { st.reload(); s.refresh(); };

  if (!b) return <Page title="Breakdown" back><Loading state={st} /></Page>;
  const maint = can('maintenance');
  const live = b.status === 'open' || b.status === 'attending';
  /* The server tells us the reporter's name, not their id, so the name is what is compared. It checks again itself. */
  const canCancel = b.status === 'open' && !b.slips && (b.mine || can('control'));
  return (
    <Page title={b.code} sub={'Breakdown in ' + b.section} back>
      <Split side={<>
      <Card tone={b.status === 'open' ? 'red' : undefined}>
        <div className="line-h"><b style={{ fontSize: 18 }}>Breakdown in {b.section}</b><Badge tone={bdTone(b.status)}>{bdWord(b.status)}</Badge></div>
        <KV k="Section">{b.section}</KV>
        {b.note ? <KV k="What happened">{b.note}</KV> : null}
        <KV k="Reported by">{b.reported_by}, {when(b.reported_at)}</KV>
        {b.attended_at ? <KV k="Attended by">{b.attended_by}, {when(b.attended_at)}</KV> : null}
        {b.resolved_at ? <KV k="Resolved by">{b.resolved_by}, {when(b.resolved_at)}</KV> : null}
        {b.resolve_note ? <KV k="What was done">{b.resolve_note}</KV> : null}
        {b.cancel_reason ? <KV k="Cancelled because">{b.cancel_reason}</KV> : null}
      </Card>
        {(maint && live) || canCancel ? (
          <Card title="What to do">
      {maint && b.status === 'open' ? <Btn block kind="primary" busy={act.busy} onClick={() => act.run(() => api.post(`/breakdowns/${p.id}/attend`, {}), 'You are on it. The reporter has been told.').then(done)}>I am on it</Btn> : null}
      {maint && live ? <Btn block kind="dark" onClick={() => go('#/new?slip=red&breakdown=' + p.id)}>Raise a red slip</Btn> : null}
      {maint && live ? <Btn block kind="ok" onClick={() => setSheet('resolve')}>Resolved</Btn> : null}
      {canCancel ? <Btn block kind="ghost" onClick={() => setSheet('cancel')}>Cancel this breakdown</Btn> : null}
          </Card>
        ) : null}
      </>}>
        <Slips slip="red" indents={b.indents || []} />
      </Split>

      {sheet === 'resolve' ? (
        <ReasonSheet title="Breakdown resolved" label="What was done?" button="Mark as resolved" onClose={() => setSheet(null)}
          onSubmit={(note) => api.post(`/breakdowns/${p.id}/resolve`, { note }).then(() => { toast(b.code + ' is resolved'); done(); })}>
          <div className="alert small">Its red slips are closed with what was given. Anything still kept aside for them goes back to stock.</div>
        </ReasonSheet>
      ) : null}
      {sheet === 'cancel' ? (
        <ReasonSheet title="Cancel this breakdown" button="Cancel the breakdown" kind="bad" onClose={() => setSheet(null)}
          onSubmit={(reason) => api.post(`/breakdowns/${p.id}/cancel`, { reason }).then(() => { toast(b.code + ' cancelled'); done(); })} />
      ) : null}
    </Page>
  );
}

/* ------------------------------------------------------- maintenance -- */
export function MaintenanceList() {
  const can = useCan();
  const st = useLoad<{ maintenance: any[] }>('/maintenance');
  const list = st.data?.maintenance || [];
  const cols: Col<any>[] = [
    { head: 'Maintenance', val: (m) => m.code, cell: (m) => <span className="code">{m.code}</span>, nowrap: true },
    { head: 'Section', val: (m) => m.section, cell: (m) => <b>{m.section}</b>, w: 130 },
    { head: 'What it is about', val: (m) => m.about, cell: (m) => m.about, w: 200 },
    { head: 'Planned for', val: (m) => stamp(m.planned_for), cell: (m) => plannedWords(m.planned_for), nowrap: true },
    {
      head: 'Shutdown', val: (m) => (m.shutdown ? Number(m.shutdown_minutes) || 0 : 0), nowrap: true,
      cell: (m) => (m.shutdown ? duration(Number(m.shutdown_minutes) || 0) : <span className="mute">No shutdown</span>)
    },
    { head: 'Status', val: (m) => statusWord(m.status), cell: (m) => <Badge tone={statusTone(m.status)}>{statusWord(m.status)}</Badge>, nowrap: true }
  ];
  return (
    <Page title="Maintenance" back="#/">
      {can('maintenance') ? <Btn big block kind="primary" onClick={() => go('#/maintenance/new')}>Log maintenance</Btn> : null}
      <Loading state={st} />
      {st.data ? (
        <Listing>
          <Grid rows={list} cols={cols} rowKey={(m) => m.id} noun="maintenance jobs" onOpen={(m) => go('#/maintenance/' + m.id)}
            empty={<Empty>No maintenance has been logged yet.</Empty>}
            phone={(m) => (
              <Row onClick={() => go('#/maintenance/' + m.id)}
                title={<>{m.code} · {m.section}</>}
                sub={<>{m.about}<br />{plannedWords(m.planned_for)} · {shutdownWords(m)}</>}
                right={<Badge tone={statusTone(m.status)}>{statusWord(m.status)}</Badge>} />
            )} />
        </Listing>
      ) : null}
    </Page>
  );
}

export function MaintenanceNew() {
  const [section, setSection] = useState(0);
  const [about, setAbout] = useState('');
  const [time, setTime] = useState<'now' | 'later'>('now');
  const [at, setAt] = useState('');
  const [shutdown, setShutdown] = useState<boolean | null>(null);
  const [hours, setHours] = useState('');
  const [mins, setMins] = useState('');
  const act = useAct();
  const minutes = (Number(hours) || 0) * 60 + (Number(mins) || 0);
  const planned = time === 'later' && at ? new Date(at) : null;
  const ready = !!section && !!about.trim() && shutdown !== null && (!shutdown || minutes > 0) && (time === 'now' || (!!planned && !isNaN(planned.getTime())));

  const send = () => act.run(async () => {
    const r = await api.post<{ maintenance: { id: number; code: string } }>('/maintenance', {
      section_id: section, about: about.trim(), planned_for: planned ? planned.toISOString() : undefined, shutdown, shutdown_minutes: shutdown ? minutes : 0
    });
    toast(r.maintenance.code + ' logged');
    go('#/maintenance/' + r.maintenance.id);
  });

  return (
    <Page title="Log maintenance" sub="Current or upcoming work, and how long the plant is shut down for it." back>
      <Split phone="last" side={<>
      <Card title="When?">
        <Tabs value={time} onChange={setTime} options={[['now', 'Now'], ['later', 'Upcoming']]} />
        {time === 'later' ? <Field label="Date and time"><input className="inp" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></Field> : null}
      </Card>
      <Card title="Does the plant have to be shut down?">
        <div className="secttiles">
          <button type="button" className={'sect' + (shutdown === true ? ' on' : '')} onClick={() => setShutdown(true)}>Plant will be shut down</button>
          <button type="button" className={'sect' + (shutdown === false ? ' on' : '')} onClick={() => setShutdown(false)}>No shutdown needed</button>
        </div>
        {shutdown === null ? <span className="mute small">Choose one.</span> : null}
        {shutdown ? (
          <>
            <span className="fld-l">For how long?</span>
            <div className="two">
              <Qty value={hours} onChange={setHours} unit="h" />
              <Qty value={mins} onChange={setMins} unit="min" />
            </div>
            {minutes > 0 ? <span className="mute small">Shutdown of {duration(minutes)}.</span> : null}
          </>
        ) : null}
      </Card>
        <Btn block kind="primary" busy={act.busy} disabled={!ready} onClick={send}>Log maintenance</Btn>
      </>}>
      <Card title="Plant section"><Sections value={section} onChange={setSection} /></Card>
      <Card title="What is the maintenance about?">
        <textarea className="inp" rows={2} maxLength={400} placeholder="For example: panel service, belt change" value={about} onChange={(e) => setAbout(e.target.value)} />
      </Card>
      </Split>
    </Page>
  );
}

export function MaintenanceView(p: { id: number }) {
  const s = useSession(), can = useCan();
  const st = useLoad<{ maintenance: any }>('/maintenance/' + p.id, [s.unread]);
  const act = useAct();
  const [sheet, setSheet] = useState<'done' | 'cancel' | null>(null);
  const [note, setNote] = useState('');
  const m = st.data?.maintenance;
  const done = () => { st.reload(); s.refresh(); };

  if (!m) return <Page title="Maintenance" back><Loading state={st} /></Page>;
  const mine = can('maintenance') && m.status === 'planned';
  const markDone = () => act.run(() => api.post(`/maintenance/${p.id}/close`, { note: note.trim() }), m.code + ' marked done').then((ok) => { if (ok) { setSheet(null); done(); } });
  return (
    <Page title={m.code} sub={m.section + ' · ' + m.about} back>
      <Split side={<>
      <Card>
        <div className="line-h"><b style={{ fontSize: 18 }}>{m.about}</b><Badge tone={statusTone(m.status)}>{statusWord(m.status)}</Badge></div>
        <KV k="Section">{m.section}</KV>
        <KV k="Planned for">{plannedWords(m.planned_for)}</KV>
        <KV k="Shutdown">{m.shutdown ? duration(Number(m.shutdown_minutes) || 0) : 'No shutdown'}</KV>
        <KV k="Logged by">{m.logged_by}, {when(m.logged_at)}</KV>
        {m.done_at ? <KV k="Done">{when(m.done_at)}</KV> : null}
        {m.done_note ? <KV k="Note">{m.done_note}</KV> : null}
        {m.cancel_reason ? <KV k="Cancelled because">{m.cancel_reason}</KV> : null}
      </Card>
      {mine ? (
        <Card title="What to do">
          <Btn block kind="primary" onClick={() => go('#/new?slip=yellow&maintenance=' + p.id)}>Raise a yellow slip</Btn>
          <Btn block kind="ok" onClick={() => { setNote(''); setSheet('done'); }}>Mark done</Btn>
          <Btn block kind="ghost" onClick={() => setSheet('cancel')}>Cancel this maintenance</Btn>
        </Card>
      ) : null}
      </>}>
        <Slips slip="yellow" indents={m.indents || []} />
      </Split>

      {sheet === 'done' ? (
        <Sheet title="Maintenance done" onClose={() => setSheet(null)} foot={<Btn big block kind="ok" busy={act.busy} onClick={markDone}>Mark done</Btn>}>
          <div className="alert small">Its yellow slips are closed with what was given.</div>
          <Field label="Note (optional)"><textarea className="inp" rows={3} maxLength={400} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What was done" /></Field>
        </Sheet>
      ) : null}
      {sheet === 'cancel' ? (
        <ReasonSheet title="Cancel this maintenance" button="Cancel the maintenance" kind="bad" onClose={() => setSheet(null)}
          onSubmit={(reason) => api.post(`/maintenance/${p.id}/close`, { cancel: true, note: reason }).then(() => { toast(m.code + ' cancelled'); done(); })} />
      ) : null}
    </Page>
  );
}
