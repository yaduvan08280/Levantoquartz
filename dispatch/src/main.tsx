/* The Dispatch app. Its frame is the one Container Tracker and Marketing
   have: the dark side menu with the person at its foot, a title bar with the
   screen's buttons at the right, and on a phone a bottom bar of tabs. Each
   person sees the screens ticked for them in the admin panel; the server
   checks every call again. */
import { StrictMode, useCallback, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './tracker.css';
import './dispatch.css';
import { api, signOut } from './api';
import { Btn, Card, KV, Page, SessionCtx, ToastHost, go, useRoute, useSession, type ScreenKey, type Session } from './ui';
import { Load } from './pages/load';
import { StockCheck, StockHome } from './pages/stock';
import { Repolish } from './pages/repolish';
import { Labels } from './pages/labels';

const ic = (d: ReactNode) => <svg className="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{d}</svg>;
const NAV: { key: ScreenKey; label: string; short: string; icon: ReactNode }[] = [
  { key: 'dispatch', label: 'Dispatch', short: 'Dispatch', icon: ic(<><path d="M2 7h12v10H2zM14 10h4l4 4v3h-8z" /><circle cx="7" cy="18.500" r="1.800" /><circle cx="17.500" cy="18.500" r="1.800" /></>) },
  { key: 'stock', label: 'Stock verification', short: 'Stock', icon: ic(<><rect x="5" y="3" width="14" height="18" rx="2" /><path d="m9 12 2 2 4-4" /></>) },
  { key: 'repolish', label: 'Repolish', short: 'Repolish', icon: ic(<><path d="M4 12a8 8 0 0 1 14-5l2 2M20 12a8 8 0 0 1-14 5l-2-2" /><path d="M20 4v5h-5M4 20v-5h5" /></>) },
  { key: 'labels', label: 'Labels', short: 'Labels', icon: ic(<path d="M4 6v12M7 6v12M11 6v12M14 6v12M17 6v12M20 6v12" />) }
];
const BRAND = <path d="M4 6v12M7 6v12M11 6v12M14 6v12M17 6v12M20 6v12" />;

/* The other Levanto apps this person may open, as the other apps list them at the foot of their menu. */
const APPS: Record<string, [string, string, string]> = {
  forms: ['/', 'Forms app', '✎'], dash: ['/dashboard', 'Dashboard', '▦'], mkt: ['/marketing', 'Marketing', '◈'], trk: ['/tracker', 'Containers', '▤'], store: ['/store', 'Store', '▣'], admin: ['/admin/', 'Admin panel', '⚙']
};
function useOtherApps(): string[] {
  const [apps, setApps] = useState<string[]>([]);
  useEffect(() => {
    const read = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
    fetch('/api/apps', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: read('sw_tok') || '' }) })
      .then((r) => r.json()).then((r) => setApps(r && r.ok ? (r.apps as string[]).filter((a) => APPS[a]) : []), () => undefined);
  }, []);
  return apps;
}

function Frame(p: { here: string; children: ReactNode }) {
  /* The links to the other apps fold away, to leave room for this menu. Kept for next time, and the same in every app. */
  const [appsHidden, setAppsHidden] = useState(() => { try { return localStorage.getItem('lev.apps.hidden') === '1'; } catch { return false; } });
  const foldApps = () => { const next = !appsHidden; setAppsHidden(next); try { localStorage.setItem('lev.apps.hidden', next ? '1' : '0'); } catch { /* private window */ } };
  const s = useSession(), others = useOtherApps(), mine = NAV.filter((i) => s.screens.includes(i.key));
  const badge = (k: ScreenKey) => { const n = k === 'repolish' ? s.waiting : k === 'labels' ? s.unprinted : 0; return n ? <span className="nb">{n}</span> : null; };
  return (
    <div className="app">
      <aside className="side" id="side">
        <div className="brand">
          <div className="brand-mark"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.200" strokeLinecap="round">{BRAND}</svg></div>
          <div><div className="brand-name">Dispatch</div><div className="brand-sub">Scan and load</div></div>
        </div>
        <nav className="nav">
          <div className="nav-label">Workspace</div>
          {mine.map((i) => <button key={i.key} className={'nav-item' + (p.here === i.key ? ' on' : '')} onClick={(e) => { e.currentTarget.blur(); go('#/' + i.key); }}>{i.icon}{i.label}{badge(i.key)}</button>)}
        </nav>
        <div className="side-foot">
          <div className="me-row">
            <div className="me" onClick={() => go('#/profile')} role="button">
              <div className="avatar">{(s.me.name || '?').charAt(0)}</div>
              <div style={{ minWidth: 0 }}><b>{s.me.name}</b>{s.me.role.charAt(0).toUpperCase() + s.me.role.slice(1)}</div>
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
      <main className="main">{p.children}</main>
      <nav className="bnav" id="bnav">
        {mine.map((i) => <button key={i.key} className={p.here === i.key ? 'on' : ''} onClick={(e) => { e.currentTarget.blur(); go('#/' + i.key); }}>{i.icon}{i.short}{badge(i.key)}</button>)}
      </nav>
    </div>
  );
}

function Profile() {
  const s = useSession();
  return (
    <Page title="Profile" sub="The account you are signed in with.">
      <Card title="Signed in as"><KV k="Name">{s.me.name}</KV><KV k="Username">{s.me.username}</KV></Card>
      <div className="btnrow" style={{ justifyContent: 'flex-end' }}>
        <Btn kind="ghost" onClick={() => { location.href = '/start?choose'; }}>Other apps</Btn>
        <Btn kind="bad" onClick={() => void signOut()}>Sign out</Btn>
      </div>
    </Page>
  );
}

function App() {
  const [session, setSession] = useState<Omit<Session, 'refresh'> | null>(null);
  const [error, setError] = useState('');
  const [a, b] = useRoute();
  const load = useCallback(() => {
    api.get('/me').then((r) => { setSession(r); setError(''); }, (e) => {
      if (e.status === 403) { location.replace('/start?choose&denied=disp'); return; }
      setError(String(e.message));
    });
  }, []);
  useEffect(() => {
    load();
    const id = setInterval(load, 30000), seen = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', seen);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', seen); };
  }, [load]);
  if (!session) {
    return (
      <div className="boot">
        <div className="brand-mark" style={{ width: 44, height: 44, borderRadius: 13 }}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.200" strokeLinecap="round">{BRAND}</svg></div>
        {error ? <div className="login-err">{error}</div> : <div className="spin" />}
      </div>
    );
  }
  const here = a === 'profile' || session.screens.includes(a as ScreenKey) ? a : session.screens[0];
  return (
    <SessionCtx.Provider value={{ ...session, refresh: load }}>
      <Frame here={here}>
        {here === 'profile' ? <Profile /> : here === 'stock' ? (b ? <StockCheck key={b} id={b} /> : <StockHome />) : here === 'repolish' ? <Repolish /> : here === 'labels' ? <Labels /> : <Load />}
      </Frame>
      <ToastHost />
    </SessionCtx.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
/* The app started: an old copy of its page met later is sent for the new one at once (server/src/assets.ts). */
try { sessionStorage.removeItem('lev.afresh'); } catch { /* private window */ }
