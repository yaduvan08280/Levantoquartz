import { useEffect, useState, type FormEvent } from 'react';
import { api, getToken, setToken, whenSignedOut, ApiError } from './api';
import { Overview } from './pages/Overview';
import { Users } from './pages/Users';
import { Data } from './pages/Data';
import { Audit } from './pages/Audit';
import { Backup } from './pages/Backup';

interface Me { username: string; display: string; super: boolean }
type Page = 'overview' | 'users' | 'data' | 'audit' | 'backup';
const PAGES: { id: Page; label: string; short: string; chip: string; superOnly?: boolean }[] = [
  { id: 'overview', label: 'Overview', short: 'Overview', chip: 'OV' },
  { id: 'users', label: 'Users', short: 'Users', chip: 'US' },
  { id: 'data', label: 'Raw data', short: 'Data', chip: 'DT', superOnly: true },
  { id: 'audit', label: 'Change log', short: 'Log', chip: 'LG' },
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

  useEffect(() => {
    whenSignedOut(() => setMe(null));
    const onHash = () => setPage(pageFromHash());
    addEventListener('hashchange', onHash);
    if (getToken()) {
      api('/me').then((r) => setMe(r.user)).catch(() => setToken(null)).finally(() => setChecking(false));
    }
    return () => removeEventListener('hashchange', onHash);
  }, []);

  if (checking) return <div className="center muted">Loading…</div>;
  if (!me) return <Login onDone={setMe} />;
  const pages = PAGES.filter((p) => !p.superOnly || me.super);
  const shown: Page = pages.some((p) => p.id === page) ? page : 'overview';

  const go = (p: Page) => { location.hash = '#/' + p; };

  const signOut = async () => {
    try { await api('/logout', { method: 'POST' }); } catch { /* already gone */ }
    setToken(null);
    setMe(null);
  };

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><div className="mark">//</div><div><b>Levanto</b><span>Admin</span></div></div>
        <nav>
          {pages.map((p) => (
            <button key={p.id} className={'nav' + (shown === p.id ? ' on' : '')} onClick={() => go(p.id)}>
              <span className="chip">{p.chip}</span><span className="lbl">{p.label}</span><span className="lbl-s">{p.short}</span>
            </button>
          ))}
        </nav>
        <div className="foot">
          <div className="who"><b>{me.display}</b><span>{me.username}</span></div>
          <a className="nav lev-applink" href="/"><span className="chip">FM</span>Forms app</a>
          <a className="nav lev-applink" href="/dashboard"><span className="chip">DB</span>Dashboard</a>
          <a className="nav lev-applink" href="/marketing"><span className="chip">MK</span>Marketing</a>
          <a className="nav lev-applink" href="/tracker"><span className="chip">CT</span>Containers</a>
          <button className="nav out" onClick={signOut}><span className="chip">&#8592;</span>Sign out</button>
        </div>
      </aside>
      <main className={'main' + (shown === 'data' ? ' wide' : '')}>
        {shown === 'overview' && <Overview go={go} isSuper={me.super} />}
        {shown === 'users' && <Users me={me.username} isSuper={me.super} />}
        {shown === 'data' && <Data />}
        {shown === 'audit' && <Audit />}
        {shown === 'backup' && <Backup />}
      </main>
    </div>
  );
}

function Login({ onDone }: { onDone: (u: Me) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const r = await api('/login', { method: 'POST', json: { username, password } });
      setToken(r.token);
      onDone((await api('/me')).user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not sign in.');
    } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap">
      <form className="login card" onSubmit={submit}>
        <div className="brand dark"><div className="mark">//</div><div><b>Levanto</b><span>Admin</span></div></div>
        <h1>Sign in</h1>
        <p className="muted">Use your forms-app username. Only administrators can open this area.</p>
        {error && <div className="alert err">{error}</div>}
        <label>Username<input autoFocus autoCapitalize="none" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required /></label>
        <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
        <button className="btn primary block" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </div>
  );
}
