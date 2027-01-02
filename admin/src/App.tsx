import { useEffect, useState } from 'react';
import { api, getToken, setToken, whenSignedOut, toSignIn } from './api';
import { Guard } from './Guard';
import { Overview } from './pages/Overview';
import { Users } from './pages/Users';
import { Masters } from './pages/Masters';
import { Data } from './pages/Data';
import { Audit } from './pages/Audit';
import { Backup } from './pages/Backup';
import { Reports } from './pages/Reports';
import { StoreSettings } from './pages/StoreSettings';

interface Me { username: string; display: string; super: boolean }
type Page = 'overview' | 'users' | 'masters' | 'data' | 'storesettings' | 'audit' | 'reports' | 'backup';
const PAGES: { id: Page; label: string; short: string; chip: string; superOnly?: boolean }[] = [
  { id: 'overview', label: 'Overview', short: 'Overview', chip: 'OV' },
  { id: 'users', label: 'Users', short: 'Users', chip: 'US' },
  { id: 'masters', label: 'Masters', short: 'Masters', chip: 'MS', superOnly: true },
  { id: 'data', label: 'Raw data', short: 'Data', chip: 'DT', superOnly: true },
  { id: 'storesettings', label: 'Store settings', short: 'Store', chip: 'SS', superOnly: true },
  { id: 'audit', label: 'Change log', short: 'Log', chip: 'LG' },
  { id: 'reports', label: 'Telegram & Reports', short: 'Telegram', chip: 'TG', superOnly: true },
  { id: 'backup', label: 'Import & backup', short: 'Backup', chip: 'BK', superOnly: true }
];

function pageFromHash(): Page {
  const h = location.hash.replace(/^#\/?/, '').split('/')[0] as Page;
  return PAGES.some((p) => p.id === h) ? h : 'overview';
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [checking, setChecking] = useState(!!getToken());
  const [page, setPage] = useState<Page>(pageFromHash());
  const [appsHidden, setAppsHidden] = useState(() => { try { return localStorage.getItem('lev.apps.hidden') === '1'; } catch { return false; } });

  useEffect(() => {
    whenSignedOut(() => setMe(null));
    const onHash = () => setPage(pageFromHash());
    addEventListener('hashchange', onHash);
    if (getToken()) {
      api('/me').then((r) => setMe(r.user)).catch((e) => {
        /* Signed in, but not an administrator: their own apps, not a sign-in form. */
        if (e && e.status === 403) { location.replace('/start?choose&denied=admin'); return; }
        setToken(null);
      }).finally(() => setChecking(false));
    }
    return () => removeEventListener('hashchange', onHash);
  }, []);

  if (checking) return <div className="center muted">Loading…</div>;
  if (!me) { toSignIn(); return <div className="center muted">Opening the sign-in page…</div>; }
  const pages = PAGES.filter((p) => !p.superOnly || me.super);
  const shown: Page = pages.some((p) => p.id === page) ? page : 'overview';

  const go = (p: Page) => { location.hash = '#/' + p; };
  /* The links to the other apps fold away under the name, to leave room for this menu. Kept for next time, and the same in every app. */
  const foldApps = () => { const next = !appsHidden; setAppsHidden(next); try { localStorage.setItem('lev.apps.hidden', next ? '1' : '0'); } catch { /* private window */ } };

  const signOut = async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* already gone */ }
    setToken(null);
    setMe(null);
  };

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><img className="mark" src="/icons/icon-192.png" alt="" /><div><b>Levanto</b><span>Admin</span></div></div>
        <nav>
          {pages.map((p) => (
            <button key={p.id} className={'nav' + (shown === p.id ? ' on' : '')} onClick={() => go(p.id)}>
              <span className="chip">{p.chip}</span><span className="lbl">{p.label}</span><span className="lbl-s">{p.short}</span>
            </button>
          ))}
        </nav>
        <div className="foot">
          <div className="who">
            <div><b>{me.display}</b><span>{me.username}</span></div>
            <button type="button" className="fold" aria-expanded={!appsHidden} title={appsHidden ? 'Show the other apps' : 'Hide the other apps'} aria-label={appsHidden ? 'Show the other apps' : 'Hide the other apps'} onClick={foldApps}>
              {appsHidden ? <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 15l6-6 6 6" /></svg> : <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>}
            </button>
          </div>
          {!appsHidden ? (
            <>
              <a className="nav lev-applink" href="/"><span className="chip">FM</span>Forms app</a>
              <a className="nav lev-applink" href="/dashboard"><span className="chip">DB</span>Dashboard</a>
              <a className="nav lev-applink" href="/marketing"><span className="chip">MK</span>Marketing</a>
              <a className="nav lev-applink" href="/tracker"><span className="chip">CT</span>Containers</a>
              <a className="nav lev-applink" href="/store"><span className="chip">ST</span>Store</a>
              <a className="nav lev-applink" href="/dispatch"><span className="chip">DP</span>Dispatch</a>
            </>
          ) : null}
          <button className="nav out" onClick={signOut}><span className="chip">&#8592;</span>Sign out</button>
        </div>
      </aside>
      <main className={'main' + (shown === 'data' ? ' wide' : '')}>
        <Guard key={shown}>
        {shown === 'overview' && <Overview go={go} isSuper={me.super} />}
        {shown === 'users' && <Users me={me.username} isSuper={me.super} />}
        {shown === 'masters' && <Masters />}
        {shown === 'data' && <Data />}
        {shown === 'storesettings' && <StoreSettings />}
        {shown === 'audit' && <Audit />}
        {shown === 'reports' && <Reports />}
        {shown === 'backup' && <Backup />}
        </Guard>
      </main>
    </div>
  );
}
