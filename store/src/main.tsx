/* The Store app. Its frame is the one Container Tracker and Marketing have:
   the dark side menu with the person at its foot, a title bar with the
   screen's buttons at the right, and on a phone a bottom bar of tabs with a
   round "+" above it. Each person sees only the screens of their roles; what
   they may actually do is decided on the server. */
import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './tracker.css';
import './store.css';
import { api, signOut, when , onSave } from './api';
import {
  SessionCtx, PlaceCtx, ToastHost, useRoute, useSession, useCan, useLoad, useAct, go, Page, Card, Btn, Row, Empty, Loading, toast,
  type Session, type Cap, type Place
} from './ui';
import { ScanSaid } from './scan';
import { NewIndent, MyIndents, Queue, IndentView } from './pages/indents';
import { BreakdownNew, Breakdowns, BreakdownView, MaintenanceList, MaintenanceNew, MaintenanceView } from './pages/maint';
import { Items, ItemView, ItemEdit, ItemImport, Labels, Shelves } from './pages/items';
import { Cart, Lists, ListView } from './pages/cart';
import { Buy, Orders, OrderView, Vendors, VendorEdit } from './pages/buy';
import { Gate, Receive, ReceiveOrder, Invoices, ScrapSale } from './pages/gate';
import { Audits, AuditView, SpotChecks, SpotView, Scrap } from './pages/audit';
import { Overview, Flags, FlagView, GateRegister } from './pages/control';

const ic = (d: ReactNode) => <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>;
const ICON = {
  dash: ic(<><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></>),
  list: ic(<path d="M8 6h13M8 12h13M8 18h13M3.500 6h.01M3.500 12h.01M3.500 18h.01" />),
  alarm: ic(<><path d="M12 3 2.500 20h19z" /><path d="M12 10v4M12 17h.01" /></>),
  wrench: ic(<path d="M14.500 6.500a4 4 0 0 0 5 5L10 21a2.100 2.100 0 0 1-3-3l9.500-9.500a4 4 0 0 0-2-2z" />),
  issue: ic(<><path d="M3 8l9-5 9 5v8l-9 5-9-5z" /><path d="M3 8l9 5 9-5M12 13v8" /></>),
  cart: ic(<><path d="M3 4h2.500l2.500 12h10l2-8H7" /><circle cx="10" cy="20" r="1.400" /><circle cx="17" cy="20" r="1.400" /></>),
  truck: ic(<><path d="M2 7h12v10H2zM14 10h4l4 4v3h-8z" /><circle cx="7" cy="18.500" r="1.800" /><circle cx="17.500" cy="18.500" r="1.800" /></>),
  doc: ic(<path d="M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h6" />),
  gate: ic(<path d="M4 21V8l8-5 8 5v13M9 21v-8h6v8M4 12h16" />),
  scrap: ic(<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6" />),
  buy: ic(<><path d="M6 3h12l2 5H4z" /><path d="M5 8v13h14V8M9 12h6" /></>),
  rupee: ic(<path d="M7 5h10M7 9h10M7 5c7 0 7 8 0 8l8 8" />),
  people: ic(<><circle cx="9" cy="8" r="4" /><path d="M2 21c0-4 3-6 7-6s7 2 7 6" /><path d="M17 4a4 4 0 0 1 0 8M19 15c2 .800 3 2.500 3 6" /></>),
  count: ic(<><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M9 8h6M9 12h6M9 16h3" /></>),
  check: ic(<><path d="M12 3 4 6v6c0 5 3.500 8 8 9 4.500-1 8-4 8-9V6z" /><path d="m9 12 2 2 4-4" /></>),
  bell: ic(<><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.300 21a1.900 1.900 0 0 0 3.400 0" /></>),
  flag: ic(<path d="M5 21V4h12l-2 4 2 4H5" />),
  log: ic(<path d="M4 5h16M4 10h16M4 15h10M4 20h7" />),
  chart: ic(<><path d="M3 3v18h18" /><path d="M7 15v3M12 10v8M17 6v12" /></>),
  gear: ic(<><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" /></>),
  more: ic(<><circle cx="9" cy="8" r="4" /><path d="M2 21c0-4 3-6 7-6s7 2 7 6" /><path d="M18 6h4M18 10h4M18 14h4" /></>)
};

/* ---------------------------------------------------------------- menu -- */
interface Item { href: string; label: string; short: string; icon: ReactNode; caps: Cap[] | null; group: 'work' | 'insight' }
const NAV: Item[] = [
  { href: '#/', label: 'Dashboard', short: 'Home', icon: ICON.dash, caps: null, group: 'work' },
  { href: '#/mine', label: 'My indents', short: 'Indents', icon: ICON.list, caps: ['indent', 'maintenance'], group: 'work' },
  { href: '#/breakdowns', label: 'Breakdowns', short: 'Breakdowns', icon: ICON.alarm, caps: ['indent', 'maintenance', 'store', 'store_manager'], group: 'work' },
  { href: '#/maintenance', label: 'Maintenance', short: 'Maintenance', icon: ICON.wrench, caps: ['maintenance'], group: 'work' },
  { href: '#/queue', label: 'Indents to issue', short: 'Issue', icon: ICON.issue, caps: ['store'], group: 'work' },
  { href: '#/cart', label: 'Purchase list', short: 'Buy list', icon: ICON.cart, caps: ['store'], group: 'work' },
  { href: '#/receive', label: 'Receive delivery', short: 'Receive', icon: ICON.truck, caps: ['store'], group: 'work' },
  { href: '#/invoices', label: 'Invoices due', short: 'Invoices', icon: ICON.doc, caps: ['store'], group: 'work' },
  { href: '#/gate', label: 'Gate entry', short: 'Gate', icon: ICON.gate, caps: ['guard'], group: 'work' },
  { href: '#/scrap-sale', label: 'Scrap sale', short: 'Scrap sale', icon: ICON.scrap, caps: ['guard'], group: 'work' },
  { href: '#/buy', label: 'Lists to order', short: 'To order', icon: ICON.buy, caps: ['purchase'], group: 'work' },
  { href: '#/orders', label: 'Orders', short: 'Orders', icon: ICON.rupee, caps: ['purchase', 'approver'], group: 'work' },
  { href: '#/vendors', label: 'Vendors', short: 'Vendors', icon: ICON.people, caps: ['purchase'], group: 'work' },
  { href: '#/items', label: 'Items and stock', short: 'Items', icon: ICON.issue, caps: ['store', 'store_manager', 'purchase'], group: 'work' },
  { href: '#/audit', label: 'Monthly audit', short: 'Audit', icon: ICON.count, caps: ['store_manager'], group: 'work' },
  { href: '#/spot', label: 'Spot checks', short: 'Spot check', icon: ICON.check, caps: ['store_manager'], group: 'work' },
  { href: '#/scrap', label: 'Scrap', short: 'Scrap', icon: ICON.scrap, caps: ['store_manager'], group: 'work' },
  { href: '#/notifications', label: 'Alerts', short: 'Alerts', icon: ICON.bell, caps: null, group: 'work' },
  { href: '#/control', label: 'Overview', short: 'Overview', icon: ICON.chart, caps: ['control'], group: 'insight' },
  { href: '#/flags', label: 'Flags', short: 'Flags', icon: ICON.flag, caps: ['control'], group: 'insight' },
  { href: '#/gate-register', label: 'Gate register', short: 'Gate', icon: ICON.gate, caps: ['control'], group: 'insight' },
];
/* The three tabs beside Home on a phone, by what the person mostly does. */
const TABS: [Cap, string[]][] = [
  ['control', ['#/control', '#/flags', '#/notifications']], ['store', ['#/queue', '#/cart', '#/receive']], ['guard', ['#/gate', '#/scrap-sale', '#/notifications']],
  ['purchase', ['#/buy', '#/orders', '#/vendors']], ['maintenance', ['#/breakdowns', '#/maintenance', '#/mine']], ['store_manager', ['#/items', '#/audit', '#/spot']],
  ['approver', ['#/orders', '#/notifications']], ['indent', ['#/mine', '#/breakdowns', '#/notifications']]
];
const ROLE_WORD: [Cap, string][] = [['control', 'Admin'], ['store_manager', 'Store manager'], ['store', 'Store'], ['purchase', 'Purchase'], ['guard', 'Guard'], ['maintenance', 'Maintenance'], ['approver', 'Admin'], ['indent', 'Supervisor']];

/* The other Levanto apps this person may open, as the other apps list them at the foot of their menu. */
const APPS: Record<string, [string, string, string]> = {
  forms: ['/', 'Forms app', '✎'], dash: ['/dashboard', 'Dashboard', '▦'], mkt: ['/marketing', 'Marketing', '◈'], trk: ['/tracker', 'Containers', '▤'], disp: ['/dispatch', 'Dispatch', '⇥'], admin: ['/admin/', 'Admin panel', '⚙']
};
function useOtherApps(): string[] {
  const [apps, setApps] = useState<string[]>([]);
  useEffect(() => {
    const read = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
    const d = read('slabworksKey');
    fetch('/api/apps', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: read('sw_tok') || read('levanto.admin.token') || '', key: (d && d.key) || '', mkt: read('dm_token') || '', trk: read('ct_token') || '', st: read('st_tok') || '' }) })
      .then((r) => r.json()).then((r) => setApps(r && r.ok ? (r.apps as string[]).filter((a) => APPS[a]) : []), () => undefined);
  }, []);
  return apps;
}

/* -------------------------------------------------------------- frame -- */
function Frame(p: { route: string[]; children: ReactNode }) {
  const s = useSession(), can = useCan(), others = useOtherApps();
  const [menu, setMenu] = useState(false);
  /* The links to the other apps fold away, to leave room for this menu. Kept for next time, and the same in every app. */
  const [appsHidden, setAppsHidden] = useState(() => { try { return localStorage.getItem('lev.apps.hidden') === '1'; } catch { return false; } });
  const foldApps = () => { const next = !appsHidden; setAppsHidden(next); try { localStorage.setItem('lev.apps.hidden', next ? '1' : '0'); } catch { /* private window */ } };
  const here = '#/' + (p.route[0] || '');
  const mine = NAV.filter((i) => !i.caps || can(...i.caps));
  /* The number beside a menu entry: what is waiting there for this person to do. */
  const badge = (i: Item) => (s.badges && s.badges[i.href.slice(2)]) || 0;
  const item = (i: Item) => (
    <button key={i.href} className={'nav-item' + (here === i.href ? ' on' : '')} onClick={() => { setMenu(false); go(i.href); }}>
      {i.icon}{i.label}{badge(i) ? <span className="nb">{badge(i)}</span> : null}
    </button>
  );
  useEffect(() => { setMenu(false); }, [here]);
  const tabs = (TABS.find(([cap]) => can(cap)) || ['indent', []])[1].map((h) => mine.find((i) => i.href === h)).filter(Boolean).slice(0, 3) as Item[];
  /* On a phone, what waits behind the entries that are not on the bottom bar shows on More. */
  const hidden = mine.filter((i) => i !== mine[0] && !tabs.includes(i)).reduce((sum, i) => sum + badge(i), 0);
  const role = (ROLE_WORD.find(([cap]) => can(cap)) || ['indent', ''])[1];
  const canRaise = can('indent');
  return (
    <div className="app">
      <aside className={'side noprint' + (menu ? ' on' : '')} id="side">
        <div className="brand">
          <div className="brand-mark"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.200" strokeLinejoin="round"><path d="M3 8l9-5 9 5v8l-9 5-9-5z" /><path d="M3 8l9 5 9-5M12 13v8" /></svg></div>
          <div><div className="brand-name">Store</div><div className="brand-sub">Stock · Purchase · Gate</div></div>
        </div>
        <nav className="nav">
          <div className="nav-label">Workspace</div>
          {mine.filter((i) => i.group === 'work').map(item)}
          {mine.some((i) => i.group === 'insight') ? <><div className="nav-label">Insights</div>{mine.filter((i) => i.group === 'insight').map(item)}</> : null}
        </nav>
        <div className="side-foot">
          <div className="me-row">
            <div className="me" onClick={() => { setMenu(false); go('#/menu'); }} role="button">
              <div className="avatar">{(s.me.name || '?').charAt(0)}</div>
              <div style={{ minWidth: 0 }}><b>{s.me.name}</b>{role}{s.telegram.linked ? ' · ✈︎' : ''}</div>
            </div>
            {others.length ? (
              <button type="button" className="fold" aria-expanded={!appsHidden} title={appsHidden ? 'Show the other apps' : 'Hide the other apps'} aria-label={appsHidden ? 'Show the other apps' : 'Hide the other apps'} onClick={foldApps}>
                {appsHidden ? <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 15l6-6 6 6" /></svg> : <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>}
              </button>
            ) : null}
          </div>
          {!appsHidden ? others.map((a) => <button key={a} className="applink" onClick={() => { location.href = APPS[a][0]; }}><span>{APPS[a][2]}</span> {APPS[a][1]}</button>) : null}
          <div className="src-pill" onClick={() => s.refresh()} title="Refresh now"><span className="src-dot live" /><span>Live</span></div>
        </div>
      </aside>
      {menu ? <div className="side-scrim" onClick={() => setMenu(false)} /> : null}
      <main className="main">{p.children}</main>
      <nav className="bnav noprint" id="bnav">
        {[mine[0], ...tabs].map((i) => (
          <button key={i.href} className={here === i.href ? 'on' : ''} onClick={() => go(i.href)}>{i.icon}{i.short}{badge(i) ? <span className="nb">{badge(i)}</span> : null}</button>
        ))}
        <button className={menu ? 'on' : ''} onClick={() => setMenu(!menu)}>{ICON.more}More{hidden ? <span className="nb">{hidden}</span> : null}</button>
      </nav>
      {canRaise && (here === '#/' || here === '#/mine') ? <button className="fab noprint" aria-label="New indent" onClick={() => go('#/new')}>+</button> : null}
    </div>
  );
}

/* ---------------------------------------------------------- dashboard -- */
interface Kpi { label: string; value: number; sub: string; href: string; bad?: boolean }
function Home() {
  const s = useSession(), can = useCan();
  const home = useLoad<{ kpis: Kpi[] }>('/home', [s.unread, s.to_confirm]);
  const queue = useLoad<{ indents: any[] }>(can('store') ? '/indents?status=open' : null, [s.unread]);
  const bds = useLoad<{ breakdowns: any[] }>(can('maintenance', 'indent') ? '/breakdowns?open=1' : null, [s.unread]);
  const alerts = useLoad<{ notifications: any[] }>('/notifications', [s.unread]);
  const red = (queue.data?.indents || []).filter((i) => i.slip === 'red');
  const open = (bds.data?.breakdowns || []);
  const hr = new Date().getHours();
  const unread = (alerts.data?.notifications || []).filter((n) => !n.read_at).slice(0, 8);
  const openAlert = async (n: any) => { try { await api.post('/notifications/read', { ids: [n.id] }); s.refresh(); } catch { /* it stays unread */ } if (n.link) go(n.link); };
  return (
    <Page title="Dashboard" sub={(hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening') + ', ' + s.me.name + ' — here is what needs you.'}
      action={can('indent') ? <><Btn kind="ghost" onClick={() => go('#/breakdowns/new')}>Report breakdown</Btn><Btn kind="primary" onClick={() => go('#/new')}>+ New indent</Btn></> : undefined}>
      {can('store') && red.length ? (
        <div className="redbar" role="alert" onClick={() => go('#/indents/' + red[0].id)}>
          <b>{red.length === 1 ? 'Red slip ' + red[0].code : red.length + ' red slips waiting'}</b>
          <span>{red[0].breakdown} · {red[0].section} · {red[0].raised_by}. Deal with it before anything else.</span>
        </div>
      ) : null}
      {can('maintenance') && open.some((b) => b.status === 'open') ? (
        <div className="redbar" role="alert" onClick={() => go('#/breakdowns/' + open.find((b) => b.status === 'open').id)}>
          <b>Breakdown in {open.find((b) => b.status === 'open').section}</b>
          <span>{open.find((b) => b.status === 'open').code} · reported by {open.find((b) => b.status === 'open').reported_by} at {when(open.find((b) => b.status === 'open').reported_at)}</span>
        </div>
      ) : null}
      <Loading state={home} />
      {home.data ? (
        <div className="kpis" style={{ marginBottom: 0 }}>
          {home.data.kpis.map((k, i) => (
            <button key={k.label} className={'kpi' + (i === 0 ? ' feature' : '') + (k.bad && i !== 0 ? ' bad' : '')} onClick={() => go(k.href)}>
              <div className="kpi-label">{k.label}</div><div className="kpi-val">{k.value}</div><div className="kpi-sub">{k.sub}</div>
            </button>
          ))}
        </div>
      ) : null}
      <div className={open.length ? 'row-2' : ''} style={{ marginTop: 0 }}>
        <Card title="Needs you" sub={s.to_confirm ? s.to_confirm + ' issue' + (s.to_confirm > 1 ? 's' : '') + ' to confirm' : 'Newest first'}>
          <div className="plist">
            {s.to_confirm ? <Row onClick={() => go('#/mine')} title="Confirm what you received" sub="Items were issued on your indents. Say that they reached you." right={<span className="badge b-warn">{s.to_confirm}</span>} /> : null}
            {unread.map((n) => <Row key={n.id} onClick={() => openAlert(n)} title={n.title} sub={n.body} right={<span>{when(n.created_at)}</span>} />)}
            {alerts.data && !unread.length && !s.to_confirm ? <Empty><b>All clear ✓</b>Nothing waiting here.</Empty> : null}
          </div>
          {unread.length ? <button className="more" onClick={() => go('#/notifications')}>All alerts</button> : null}
        </Card>
        {open.length ? (
          <Card title={'Active breakdowns (' + open.length + ')'} sub="Open or being attended" tone="red">
            <div className="plist">
              {open.slice(0, 6).map((b) => (
                <Row key={b.id} onClick={() => go('#/breakdowns/' + b.id)} title={<>{b.code} · {b.section}</>} sub={<>Reported by {b.reported_by}, {when(b.reported_at)}</>}
                  right={<span className={'badge ' + (b.status === 'open' ? 'b-halt' : 'b-wait')}>{b.status === 'open' ? 'Not attended' : 'Being attended'}</span>} />
              ))}
            </div>
          </Card>
        ) : null}
      </div>
    </Page>
  );
}

/* ------------------------------------------------------- notifications -- */
function Notifications() {
  const s = useSession();
  const st = useLoad<{ notifications: any[] }>('/notifications', [s.unread]);
  const open = async (n: any) => {
    if (!n.read_at) { try { await api.post('/notifications/read', { ids: [n.id] }); s.refresh(); } catch { /* it stays unread */ } }
    if (n.link) go(n.link);
  };
  const list = st.data?.notifications || [];
  return (
    <Page title="Alerts" sub="What needed you, newest first." back
      action={list.some((n) => !n.read_at) ? <Btn kind="ghost" onClick={() => api.post('/notifications/read', {}).then(() => { s.refresh(); st.reload(); })}>Mark all read</Btn> : undefined}>
      <Loading state={st} />
      <Card>
        <div className="plist">
          {list.map((n) => (
            <Row key={n.id} onClick={() => open(n)} title={<>{!n.read_at ? <span className="badge b-halt" style={{ marginRight: 8 }}>New</span> : null}{n.title}</>} sub={n.body} right={<span>{when(n.created_at)}</span>} />
          ))}
          {st.data && !list.length ? <Empty><b>All clear ✓</b>Nothing needs you right now.</Empty> : null}
        </div>
      </Card>
    </Page>
  );
}

/* ------------------------------------------------------------- profile -- */
function Menu() {
  const s = useSession(), act = useAct();
  const connect = () => act.run(async () => {
    const r = await api.post<{ url: string }>('/telegram/link');
    window.open(r.url, '_blank');
    toast('Press Start in Telegram, then come back here.');
  });
  const openQuoteBot = () => act.run(async () => {
    const r = await api.post<{ url: string }>('/telegram/link', { bot: 'quote' });
    window.open(r.url, '_blank');
    toast('Press Start in Telegram, then come back here.');
  });
  return (
    <Page title="Profile" sub="Your account and where your alerts go." back="#/">
      <Card title="Signed in as">
        <div className="attr kv"><div className="k">Name</div><div className="v">{s.me.name}</div></div>
        <div className="attr kv"><div className="k">Username</div><div className="v">{s.me.username}</div></div>
      </Card>
      <Card title="Telegram">
        {!s.telegram.bot ? <span className="mute">Telegram is not set up for the Store app yet. Alerts show here in the app.</span>
          : s.telegram.linked ? <span>Connected. What needs you here also arrives on Telegram from @{s.telegram.bot}.</span>
          : <span>Get what needs you on Telegram as well.</span>}
        {s.telegram.bot && s.telegram.linked ? <span className="mute small">If nothing arrives, open @{s.telegram.bot} in Telegram and press Start once.</span> : null}
        {s.telegram.bot && !s.telegram.linked ? <Btn kind="primary" block busy={act.busy} onClick={connect}>Connect to Telegram</Btn> : null}
        {s.telegram.quoteBot ? (
          <>
            <span>Quotations to approve arrive from @{s.telegram.quoteBot}, each with its photo and an Approve button. Open that bot once and press Start, or it cannot write to you.</span>
            <Btn kind="dark" block busy={act.busy} onClick={openQuoteBot}>Open the quotations bot</Btn>
          </>
        ) : null}
      </Card>
      <div className="btnrow" style={{ justifyContent: 'flex-end' }}>
        <Btn kind="ghost" onClick={() => { location.href = '/start?choose'; }}>Other apps</Btn>
        <Btn kind="bad" onClick={() => signOut()}>Sign out</Btn>
      </div>
    </Page>
  );
}

/* -------------------------------------------------------------- routes -- */
const n = (v: string | undefined) => Number(v) || 0;
function screen(r: string[], can: (...c: Cap[]) => boolean): ReactNode {
  const [a, b] = r;
  switch (a || '') {
    case '': return <Home />;
    case 'notifications': return <Notifications />;
    case 'menu': return <Menu />;
    case 'new': return <NewIndent />;
    case 'mine': return <MyIndents />;
    case 'queue': return <Queue />;
    case 'indents': return <IndentView key={b} id={n(b)} />;
    case 'breakdowns': return b === 'new' ? <BreakdownNew /> : b ? <BreakdownView key={b} id={n(b)} /> : <Breakdowns />;
    case 'maintenance': return b === 'new' ? <MaintenanceNew /> : b ? <MaintenanceView key={b} id={n(b)} /> : <MaintenanceList />;
    case 'items': return b === 'new' ? <ItemEdit /> : b === 'import' ? <ItemImport /> : b ? <ItemView key={b} id={n(b)} /> : <Items />;
    case 'labels': return <Labels />;
    case 'shelves': return <Shelves />;
    case 'cart': return <Cart />;
    case 'lists': return b ? <ListView key={b} id={n(b)} /> : <Lists />;
    case 'buy': return <Buy />;
    case 'orders': return b ? <OrderView key={b} id={n(b)} /> : <Orders />;
    case 'vendors': return b ? <VendorEdit key={b} id={b === 'new' ? 0 : n(b)} /> : <Vendors />;
    case 'gate': return <Gate />;
    case 'receive': return b ? <ReceiveOrder key={b} id={n(b)} /> : <Receive />;
    case 'invoices': return <Invoices />;
    case 'scrap-sale': return <ScrapSale />;
    case 'audit': return b ? <AuditView key={b} id={n(b)} /> : <Audits />;
    case 'spot': return b ? <SpotView key={b} id={n(b)} /> : <SpotChecks />;
    case 'scrap': return <Scrap />;
    case 'control': return can('control') ? <Overview /> : <Home />;
    case 'flags': return b ? <FlagView key={b} id={n(b)} /> : <Flags />;
    case 'gate-register': return <GateRegister />;
    default: return <Home />;
  }
}
/* Screens that are a form to fill in run narrow, a single record a little wider, lists the full width. */
const FORMS = /^(new|menu|settings|gate|scrap-sale|breakdowns\/new|maintenance\/new|items\/new|items\/import|vendors\/.+|receive\/.+)$/;
function placeOf(r: string[]): Place {
  const path = r.join('/');
  const top = r.length <= 1 && NAV.some((i) => i.href === '#/' + (r[0] || ''));
  return { top, width: FORMS.test(path) ? 'form' : r.length > 1 ? 'detail' : '' };
}

function App() {
  const [session, setSession] = useState<Omit<Session, 'refresh'> | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const route = useRoute();
  useEffect(() => {
    let live = true;
    const load = () => api.get('/me').then((r) => { if (live) { setSession(r); setError(''); } }, (e) => { if (live && e.message !== 'leaving') setError(String(e.message)); });
    load();
    /* What needs this person is checked every half minute, and whenever they come back to the app. */
    const id = setInterval(load, 30000);
    /* ...and straight after anything is saved here, so a number in the menu goes as soon as its work is done. */
    let soon = 0;
    onSave(() => { clearTimeout(soon); soon = window.setTimeout(load, 350); });
    const seen = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', seen);
    return () => { live = false; clearInterval(id); clearTimeout(soon); onSave(() => undefined); document.removeEventListener('visibilitychange', seen); };
  }, [tick]);
  if (!session) {
    return (
      <div className="boot">
        <div className="brand-mark" style={{ width: 44, height: 44, borderRadius: 13 }}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.200" strokeLinejoin="round"><path d="M3 8l9-5 9 5v8l-9 5-9-5z" /><path d="M3 8l9 5 9-5M12 13v8" /></svg></div>
        {error ? <div className="login-err">{error}</div> : <div className="spin" />}
      </div>
    );
  }
  const value: Session = { ...session, refresh: () => setTick((t) => t + 1) };
  const can = (...caps: Cap[]) => caps.some((c) => session.me.caps.includes(c));
  return (
    <SessionCtx.Provider value={value}>
      <PlaceCtx.Provider value={placeOf(route)}>
        <Frame route={route}>{screen(route, can)}</Frame>
      </PlaceCtx.Provider>
      <ToastHost />
      <ScanSaid />
    </SessionCtx.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
/* The app started: an old copy of its page met later is sent for the new one at once (server/src/assets.ts). */
try { sessionStorage.removeItem('lev.afresh'); } catch { /* private window */ }
