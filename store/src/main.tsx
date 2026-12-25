/* The Store app: one page, and each person sees only the screens their roles
   allow. What a person may actually do is decided on the server; the menu
   here only saves them from buttons that would be refused. */
import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { api, signOut, when } from './api';
import { SessionCtx, ToastHost, useRoute, useSession, useCan, useLoad, useAct, go, Page, Card, Btn, Row, Empty, Loading, toast, type Session, type Cap } from './ui';
import { NewIndent, MyIndents, Queue, IndentView } from './pages/indents';
import { BreakdownNew, Breakdowns, BreakdownView, MaintenanceList, MaintenanceNew, MaintenanceView } from './pages/maint';
import { Items, ItemView, ItemEdit, ItemImport, Labels, Shelves } from './pages/items';
import { Cart, Lists, ListView } from './pages/cart';
import { Buy, Orders, OrderView, Vendors, VendorEdit } from './pages/buy';
import { Gate, Receive, ReceiveOrder, Invoices, ScrapSale } from './pages/gate';
import { Audits, AuditView, SpotChecks, SpotView, Scrap } from './pages/audit';
import { Overview, Flags, FlagView, LogView, GateRegister, People, Settings } from './pages/control';

const I = {
  home: <path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 20h4" />,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  box: <><path d="M3 8l9-5 9 5v8l-9 5-9-5z" /><path d="M3 8l9 5 9-5M12 13v8" /></>,
  alarm: <><path d="M12 3l9 16H3z" /><path d="M12 10v4M12 17h.01" /></>,
  wrench: <path d="M14 6a4 4 0 0 0 5 5l-9 9a2.1 2.1 0 0 1-3-3l9-9a4 4 0 0 0-2-2z" />,
  cart: <><path d="M4 5h2l2 11h10l2-8H7" /><circle cx="10" cy="19" r="1.5" /><circle cx="17" cy="19" r="1.5" /></>,
  truck: <><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7z" /><circle cx="7" cy="18" r="1.8" /><circle cx="17" cy="18" r="1.8" /></>,
  gate: <path d="M4 20V8l8-4 8 4v12M9 20v-7h6v7M4 12h16" />,
  check: <path d="M5 12l5 5 9-10" />,
  count: <path d="M5 4h14v16H5zM9 9h6M9 13h6M9 17h3" />,
  scrap: <path d="M6 7h12l-1 13H7zM9 7V4h6v3M4 7h16" />,
  flag: <path d="M5 21V4h11l-2 4 2 4H5" />,
  people: <><circle cx="9" cy="9" r="3" /><path d="M3 19c0-3 3-5 6-5s6 2 6 5M16 6a3 3 0 0 1 0 6M18 14c2 1 3 2.500 3 5" /></>,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M18 6l-2 2M8 16l-2 2" /></>,
  rupee: <path d="M7 5h10M7 9h10M7 5c6 0 6 8 0 8l7 7" />,
  doc: <path d="M6 3h9l3 3v15H6zM9 10h6M9 14h6" />
};
const Icon = (p: { d: ReactNode }) => <svg viewBox="0 0 24 24" aria-hidden="true">{p.d}</svg>;

function Tile(p: { href: string; icon: ReactNode; label: string; kind?: 'primary' | 'alarm'; count?: number }) {
  return (
    <button className={'tile' + (p.kind ? ' ' + p.kind : '')} onClick={() => go(p.href)}>
      <Icon d={p.icon} /><b>{p.label}</b>{p.count ? <span className="count">{p.count}</span> : null}
    </button>
  );
}

/* ---------------------------------------------------------------- home -- */
function Home() {
  const s = useSession(), can = useCan();
  const queue = useLoad<{ indents: any[] }>(can('store') ? '/indents?status=open' : null, [s.unread]);
  const bds = useLoad<{ breakdowns: any[] }>(can('maintenance') ? '/breakdowns?open=1' : null, [s.unread]);
  const red = (queue.data?.indents || []).filter((i) => i.slip === 'red');
  const open = (bds.data?.breakdowns || []).filter((b) => b.status === 'open');
  return (
    <Page title="Store" sub={s.me.name}>
      {red.length ? (
        <div className="redbar" role="alert" onClick={() => go('#/indents/' + red[0].id)}>
          <b>{red.length === 1 ? 'Red slip ' + red[0].code : red.length + ' red slips waiting'}</b>
          <span>{red[0].breakdown} · {red[0].section} · {red[0].raised_by}. Deal with it before anything else.</span>
        </div>
      ) : null}
      {open.length ? (
        <div className="redbar" role="alert" onClick={() => go('#/breakdowns/' + open[0].id)}>
          <b>Breakdown in {open[0].section}</b><span>{open[0].code} · reported by {open[0].reported_by} at {when(open[0].reported_at)}</span>
        </div>
      ) : null}
      {s.to_confirm ? <Card tone="warn" onClick={() => go('#/mine')}><b>Confirm what you received</b><span className="small">{s.to_confirm} issue{s.to_confirm > 1 ? 's are' : ' is'} waiting for your confirmation.</span></Card> : null}

      <div className="tiles">
        {can('indent') ? <Tile href="#/new" icon={I.plus} label="New indent" kind="primary" /> : null}
        {can('indent') ? <Tile href="#/breakdowns/new" icon={I.alarm} label="Breakdown" kind="alarm" /> : null}
        {can('indent') || can('maintenance') ? <Tile href="#/mine" icon={I.list} label="My indents" count={s.to_confirm} /> : null}
        {can('maintenance') ? <Tile href="#/breakdowns" icon={I.alarm} label="Breakdowns" count={open.length} /> : null}
        {can('maintenance') ? <Tile href="#/maintenance" icon={I.wrench} label="Maintenance" /> : null}
        {can('store') ? <Tile href="#/queue" icon={I.list} label="Indents to issue" kind="primary" count={(queue.data?.indents || []).length} /> : null}
        {can('store') ? <Tile href="#/cart" icon={I.cart} label="Purchase list" /> : null}
        {can('store') ? <Tile href="#/receive" icon={I.truck} label="Receive delivery" /> : null}
        {can('store') ? <Tile href="#/invoices" icon={I.doc} label="Invoices due" /> : null}
        {can('store', 'store_manager', 'purchase') ? <Tile href="#/items" icon={I.box} label="Items and stock" /> : null}
        {can('store_manager') ? <Tile href="#/audit" icon={I.count} label="Monthly audit" /> : null}
        {can('store_manager') ? <Tile href="#/spot" icon={I.check} label="Spot checks" /> : null}
        {can('store_manager') ? <Tile href="#/scrap" icon={I.scrap} label="Scrap" /> : null}
        {can('purchase') ? <Tile href="#/buy" icon={I.cart} label="Lists to order" kind="primary" /> : null}
        {can('purchase', 'approver') ? <Tile href="#/orders" icon={I.rupee} label={can('purchase') ? 'Orders' : 'Quotations to approve'} kind={can('purchase') ? undefined : 'primary'} /> : null}
        {can('purchase') ? <Tile href="#/vendors" icon={I.people} label="Vendors" /> : null}
        {can('guard') ? <Tile href="#/gate" icon={I.gate} label="Gate entry" kind="primary" /> : null}
        {can('guard') ? <Tile href="#/scrap-sale" icon={I.scrap} label="Scrap sale" /> : null}
        {can('control') ? <Tile href="#/control" icon={I.flag} label="Overview" kind="primary" /> : null}
        {can('control') ? <Tile href="#/people" icon={I.people} label="People and roles" /> : null}
        {can('control') ? <Tile href="#/settings" icon={I.gear} label="Settings" /> : null}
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
    <Page title="Alerts" back action={list.some((n) => !n.read_at) ? <Btn small kind="ghost" onClick={() => api.post('/notifications/read', {}).then(() => { s.refresh(); st.reload(); })}>Mark all read</Btn> : undefined}>
      <Loading state={st} />
      <Card>
        <div className="list">
          {list.map((n) => (
            <Row key={n.id} onClick={() => open(n)} title={<>{!n.read_at ? <span className="badge bad" style={{ marginRight: 8 }}>New</span> : null}{n.title}</>} sub={n.body} right={<span className="mute small">{when(n.created_at)}</span>} />
          ))}
          {st.data && !list.length ? <Empty>Nothing needs you right now.</Empty> : null}
        </div>
      </Card>
    </Page>
  );
}

/* ---------------------------------------------------------------- menu -- */
function Menu() {
  const s = useSession(), act = useAct();
  const connect = () => act.run(async () => {
    const r = await api.post<{ url: string }>('/telegram/link');
    window.open(r.url, '_blank');
    toast('Press Start in Telegram, then come back here.');
  });
  return (
    <Page title="Menu" back="#/">
      <Card title="Signed in as">
        <b>{s.me.name}</b><span className="mute small">{s.me.username}</span>
      </Card>
      <Card title="Telegram">
        {!s.telegram.bot ? <span className="mute">Telegram is not set up for the Store app yet. Alerts show here in the app.</span>
          : s.telegram.linked ? <span>Connected. What needs you here also arrives on Telegram from @{s.telegram.bot}.</span>
          : <><span>Get what needs you on Telegram as well.</span><Btn kind="primary" big busy={act.busy} onClick={connect}>Connect to Telegram</Btn></>}
        {s.telegram.bot && s.telegram.linked ? <span className="mute small">If nothing arrives, open @{s.telegram.bot} in Telegram and press Start once.</span> : null}
      </Card>
      <Btn big kind="ghost" onClick={() => { location.href = '/start?choose'; }}>Other apps</Btn>
      <Btn big kind="bad" onClick={() => signOut()}>Sign out</Btn>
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
    case 'log': return <LogView />;
    case 'gate-register': return <GateRegister />;
    case 'people': return <People />;
    case 'settings': return <Settings />;
    default: return <Home />;
  }
}

function Nav(p: { route: string[] }) {
  const s = useSession(), can = useCan();
  const at = p.route[0] || '';
  const main: [string, string, ReactNode] | null =
    can('control') ? ['#/control', 'Overview', I.flag] : can('store') ? ['#/queue', 'Issue', I.list] : can('guard') ? ['#/gate', 'Gate', I.gate] : can('purchase') ? ['#/buy', 'To order', I.cart]
    : can('maintenance') ? ['#/breakdowns', 'Breakdowns', I.alarm] : can('store_manager') ? ['#/items', 'Items', I.box]
    : can('approver') ? ['#/orders', 'Approve', I.rupee] : can('indent') ? ['#/new', 'New indent', I.plus] : null;
  const link = (href: string, label: string, icon: ReactNode, dot?: number) => (
    <a href={href} className={('#/' + at) === href ? 'on' : ''}><Icon d={icon} />{label}{dot ? <span className="dot">{dot > 99 ? '99+' : dot}</span> : null}</a>
  );
  return (
    <nav className="bnav noprint" aria-label="Main">
      {link('#/', 'Home', I.home)}
      {main ? link(main[0], main[1], main[2]) : null}
      {can('indent') && main && main[0] !== '#/new' ? link('#/mine', 'My indents', I.list, s.to_confirm) : null}
      {link('#/notifications', 'Alerts', I.bell, s.unread)}
      {link('#/menu', 'Menu', I.menu)}
    </nav>
  );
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
    const seen = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', seen);
    return () => { live = false; clearInterval(id); document.removeEventListener('visibilitychange', seen); };
  }, [tick]);
  if (!session) return <div className="empty" style={{ paddingTop: 80 }}>{error || 'Opening…'}</div>;
  const value: Session = { ...session, refresh: () => setTick((t) => t + 1) };
  const can = (...caps: Cap[]) => caps.some((c) => session.me.caps.includes(c));
  return (
    <SessionCtx.Provider value={value}>
      {screen(route, can)}
      <Nav route={route} />
      <ToastHost />
    </SessionCtx.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
