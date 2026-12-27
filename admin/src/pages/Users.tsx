import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type FormInfo, type User } from '../api';

/** One person, with what they may do in each app. */
interface Draft {
  username: string; display: string; password: string; isNew: boolean;
  /* production: forms app, dashboard, admin panel */
  prod: boolean; hadProd: boolean; role: string; active: boolean; all: boolean; forms: string[];
  /* no production forms at all: someone who only uses the Store app (a guard) */
  none: boolean;
  super: boolean; superFixed: boolean; telegramLinked: boolean; unlinkTelegram: boolean;
  /* marketing */
  mkt: boolean; hadMkt: boolean; mktActive: boolean; mktLinked: boolean; mktRole: string; mktMobile: string; mktAreas: string; join: boolean;
  /* container tracker */
  /* the Dispatch app: which of its screens */
  dispatch: string[];
  trk: boolean; hadTrk: boolean; trkLinked: boolean; trkRole: string; trkMobile: string; trkSteps: string[]; joinTrk: boolean;
  /* a same-named account in another app: 'same' joins it, 'other' gives it a username of its own */
  mktWho: '' | 'same' | 'other'; mktNewName: string; trkWho: '' | 'same' | 'other'; trkNewName: string;
  /* store app: what they do there */
  store: string[];
}

const ROLE_HELP: Record<string, string> = {
  admin: 'Every form, the Feedback page, the dashboard and this admin panel',
  supervisor: 'Their forms, the dashboard, and grade alerts in the app and on Telegram',
  operator: 'Their own forms only'
};
const MKT_HELP: Record<string, string> = {
  admin: 'Everything in Marketing, including its settings',
  manager: 'Sees the whole team, verifies visits, manages orders',
  exec: 'Logs their own visits, calls and orders'
};

const TRK_HELP: Record<string, string> = {
  admin: 'Everything in Container Tracker, including its rules and settings',
  pc: 'Follows every container, approves changes, gets the delay alerts',
  user: 'Does the steps ticked below'
};

interface Mkt { ready: boolean; roles: Record<string, string> }
interface Trk { ready: boolean; roles: Record<string, string>; steps: [string, string][] }
/** The Store app's roles, and which of them one person cannot hold together. */
interface StoreInfo { roles: { id: string; label: string }[]; clash: [string, string][] }
interface Screen { key: string; title: string; hint: string }

export function Users({ me, isSuper }: { me: string; isSuper: boolean }) {
  const [users, setUsers] = useState<User[]>([]);
  const [forms, setForms] = useState<FormInfo[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  const [mkt, setMkt] = useState<Mkt>({ ready: false, roles: {} });
  const [trk, setTrk] = useState<Trk>({ ready: false, roles: {}, steps: [] });
  const [store, setStore] = useState<StoreInfo | null>(null);
  const [screens, setScreens] = useState<Screen[]>([]);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [show, setShow] = useState<'active' | 'all'>('active');
  const [app, setApp] = useState<'any' | 'prod' | 'mkt' | 'trk'>('any');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);

  /* The list keeps itself current: someone may change a person from inside
     one of the apps (who does which step in Container Tracker, say) while
     this page is open. Only what actually changed is redrawn. */
  const seen = useRef('');
  const load = useCallback(async (quiet: boolean): Promise<User[] | null> => {
    try {
      const r = await api('/users');
      const sig = JSON.stringify(r);
      if (sig !== seen.current) {
        seen.current = sig;
        setUsers(r.users); setForms(r.forms); setRoles(r.roles);
        setMkt(r.marketing || { ready: false, roles: {} }); setTrk(r.tracker || { ready: false, roles: {}, steps: [] });
        setStore(r.store || null);
        setScreens((r.dispatch && r.dispatch.screens) || []);
      }
      if (!quiet) setError('');
      return r.users;
    } catch (e: any) { if (!quiet) setError(e.message); return null; }
  }, []);

  useEffect(() => { load(false).finally(() => setLoading(false)); }, [load]);

  /* Every few seconds while the page is in view and nobody is being edited,
     and at once when the window is looked at again. */
  const editing = draft !== null;
  useEffect(() => {
    if (editing) return;
    const tick = () => { if (document.visibilityState === 'visible') void load(true); };
    const t = setInterval(tick, 5000);
    document.addEventListener('visibilitychange', tick);
    addEventListener('focus', tick);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick); removeEventListener('focus', tick); };
  }, [editing, load]);

  const title = useMemo(() => Object.fromEntries(forms.map((f) => [f.key, f.title])), [forms]);
  const inMkt = (u: User) => !!u.mkt && u.mkt.active;
  const inTrk = (u: User) => !!u.trk && u.trk.active;
  const anyActive = (u: User) => (u.prod && u.active) || inMkt(u) || inTrk(u);
  const stepName = useMemo(() => Object.fromEntries(trk.steps), [trk]);
  const list = users.filter((u) => (show === 'all' || anyActive(u)) &&
    (app === 'any' || (app === 'prod' ? u.prod : app === 'mkt' ? !!u.mkt : !!u.trk)) &&
    (!q || (u.username + ' ' + u.display).toLowerCase().includes(q.toLowerCase())));
  const activeCount = users.filter(anyActive).length;

  /* Opening someone always starts from how they are right now, not from how
     the list looked a moment ago. */
  const edit = async (old: User) => {
    const fresh = await load(true);
    const u = (fresh && fresh.find((x) => x.username === old.username)) || old;
    openEditor(u);
  };
  const openEditor = (u: User) => setDraft({
    username: u.username, display: u.display, password: '', isNew: false,
    prod: u.prod, hadProd: u.prod, role: u.role || 'operator', active: u.prod ? u.active : true, all: u.all, forms: u.all ? [] : u.forms,
    none: u.prod && !u.all && u.forms.length === 0,
    super: u.super, superFixed: u.superFixed, telegramLinked: u.telegramLinked, unlinkTelegram: false,
    mkt: inMkt(u), hadMkt: !!u.mkt, mktActive: inMkt(u), mktLinked: !!u.mkt && u.mkt.linked,
    mktRole: u.mkt?.role || 'exec', mktMobile: u.mkt?.mobile || '', mktAreas: u.mkt?.areas || '', join: false,
    trk: inTrk(u), hadTrk: !!u.trk, trkLinked: !!u.trk && u.trk.linked,
    trkRole: u.trk?.role || 'user', trkMobile: u.trk?.mobile || '', trkSteps: u.trk?.steps || [], joinTrk: false,
    mktWho: '', mktNewName: u.username + '.mkt', trkWho: '', trkNewName: u.username + '.ct',
    dispatch: u.dispatch || [],
    store: u.store || []
  });
  const add = () => setDraft({
    username: '', display: '', password: '', isNew: true,
    prod: true, hadProd: false, role: 'operator', active: true, all: false, forms: [], none: false,
    super: false, superFixed: false, telegramLinked: false, unlinkTelegram: false,
    mkt: false, hadMkt: false, mktActive: false, mktLinked: false, mktRole: 'exec', mktMobile: '', mktAreas: '', join: false,
    trk: false, hadTrk: false, trkLinked: false, trkRole: 'user', trkMobile: '', trkSteps: [], joinTrk: false,
    mktWho: '', mktNewName: '', trkWho: '', trkNewName: '',
    dispatch: [],
    store: []
  });

  return (
    <>
      <header className="head">
        <div><h1>Users</h1><p className="muted">Everyone, in every app. Open a person to choose which apps they can use and what they can do in each.</p></div>
        <button className="btn primary" onClick={add}>Add user</button>
      </header>
      {error && <div className="alert err">{error}</div>}
      <div className="toolbar">
        <input className="search" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="seg">
          <button className={show === 'active' ? 'on' : ''} onClick={() => setShow('active')}>Active ({activeCount})</button>
          <button className={show === 'all' ? 'on' : ''} onClick={() => setShow('all')}>All ({users.length})</button>
        </div>
        <div className="seg">
          <button className={app === 'any' ? 'on' : ''} onClick={() => setApp('any')}>Every app</button>
          <button className={app === 'prod' ? 'on' : ''} onClick={() => setApp('prod')}>Production</button>
          <button className={app === 'mkt' ? 'on' : ''} onClick={() => setApp('mkt')}>Marketing</button>
          <button className={app === 'trk' ? 'on' : ''} onClick={() => setApp('trk')}>Containers</button>
        </div>
      </div>
      <section className="card">
        <table className="tbl hover">
          <thead><tr><th>User</th><th>Production</th><th>Marketing</th><th>Containers</th>{store && <th>Store</th>}<th>Last sign-in</th><th></th></tr></thead>
          <tbody>
            {list.map((u) => (
              <tr key={u.username} className={anyActive(u) ? '' : 'off'} onClick={() => edit(u)}>
                <td><b>{u.display}</b><div className="sub">{u.username}{u.username.toLowerCase() === me.toLowerCase() ? ' · you' : ''}</div></td>
                <td className="wrap">
                  {!u.prod ? <span className="muted">—</span> : <>
                    {u.super ? <span className="pill admin">super admin</span> : <span className={'pill ' + u.role}>{u.role}</span>}
                    {!u.active && <span className="pill gone">inactive</span>}
                    {!u.hasPassword && <span className="pill warn">no password</span>}
                    <div className="sub">{u.all ? 'All forms' : u.forms.length ? u.forms.map((k) => title[k] || k).join(', ') : 'No forms'}</div>
                    {u.role !== 'admin' && (u.dispatch || []).length > 0 && <div className="sub">Dispatch app: {u.dispatch.map((k) => (screens.find((x) => x.key === k) || { title: k }).title).join(', ')}</div>}
                  </>}
                </td>
                <td className="wrap">
                  {!u.mkt ? <span className="muted">—</span> : <>
                    <span className={'pill ' + (u.mkt.role === 'admin' ? 'admin' : u.mkt.role === 'manager' ? 'supervisor' : '')}>{mkt.roles[u.mkt.role] || u.mkt.role}</span>
                    {!u.mkt.active && <span className="pill gone">inactive</span>}
                    {u.prod && !u.mkt.linked && <span className="pill warn">separate account</span>}
                    {u.mkt.areas && <div className="sub">{u.mkt.areas}</div>}
                  </>}
                </td>
                <td className="wrap">
                  {!u.trk ? <span className="muted">—</span> : <>
                    <span className={'pill ' + (u.trk.role === 'admin' ? 'admin' : u.trk.role === 'pc' ? 'supervisor' : '')}>{trk.roles[u.trk.role] || u.trk.role}</span>
                    {!u.trk.active && <span className="pill gone">inactive</span>}
                    {u.prod && !u.trk.linked && <span className="pill warn">separate account</span>}
                    {u.trk.steps.length > 0 && <div className="sub">{u.trk.steps.map((k) => stepName[k] || k).join(', ')}</div>}
                  </>}
                </td>
                {store && (
                  <td className="wrap">
                    {!(u.store && u.store.length) ? <span className="muted">—</span>
                      : u.store.map((r) => <span key={r} className="pill">{(store.roles.find((x) => x.id === r) || { label: r }).label}</span>)}
                  </td>
                )}
                <td className="num">{u.lastLogin || <span className="muted">{u.prod ? 'Never' : '—'}</span>}</td>
                <td className="right"><button className="btn sm" onClick={(e) => { e.stopPropagation(); edit(u); }}>Edit</button></td>
              </tr>
            ))}
            {!list.length && <tr><td colSpan={6} className="muted pad">{loading ? 'Loading…' : q ? 'Nobody matches "' + q + '".' : 'No users here.'}</td></tr>}
          </tbody>
        </table>
      </section>
      {draft && <Editor draft={draft} me={me} isSuper={isSuper} forms={forms} roles={roles} mkt={mkt} trk={trk} store={store} screens={screens}
        onClose={() => setDraft(null)} onSaved={(l) => { seen.current = ''; setUsers(l); setDraft(null); }} />}
    </>
  );
}

function Editor({ draft, me, isSuper, forms, roles, mkt, trk, store, screens, onClose, onSaved }: {
  draft: Draft; me: string; isSuper: boolean; forms: FormInfo[]; roles: string[]; mkt: Mkt; trk: Trk; store: StoreInfo | null; screens: Screen[];
  onClose: () => void; onSaved: (users: User[]) => void;
}) {
  const [d, setD] = useState<Draft>(draft);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const isSelf = !d.isNew && d.username.toLowerCase() === me.toLowerCase();
  const set = (patch: Partial<Draft>) => setD({ ...d, ...patch });
  const toggle = (k: string) => set({ forms: d.forms.includes(k) ? d.forms.filter((x) => x !== k) : d.forms.concat(k) });
  /* A marketing account that already exists under this username but was never joined to this person. */
  const separate = d.hadProd && d.hadMkt && !d.mktLinked;
  const separateTrk = d.hadProd && d.hadTrk && !d.trkLinked;
  const toggleStep = (k: string) => set({ trkSteps: d.trkSteps.includes(k) ? d.trkSteps.filter((x) => x !== k) : d.trkSteps.concat(k) });
  /* Someone without Production gets a separate account in each app, so a new one needs a password. */
  const newSideOnly = !d.isNew && !d.hadProd && !d.prod && ((d.mkt && !d.hadMkt) || (d.trk && !d.hadTrk));
  const grantingProd = !d.isNew && !d.hadProd && d.prod;
  const needPassword = d.isNew || grantingProd || newSideOnly;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (!d.prod && !d.mkt && !d.trk && d.isNew) { setError('Give the person access to at least one app.'); return; }
    setBusy(true);
    try {
      if ((separate && d.mkt && !d.mktWho) || (separateTrk && d.trk && !d.trkWho)) {
        throw new Error('Say whether the account of the same name is this person or someone else.');
      }
      /* A same-named account that is someone else's is only ever renamed from here, never changed. */
      const mk = separate
        ? (d.mkt && d.mktWho === 'other' ? { rename: d.mktNewName }
          : d.mkt && d.mktWho === 'same' ? { access: true, role: d.mktRole, mobile: d.mktMobile, areas: d.mktAreas, link: true } : undefined)
        : mkt.ready && (d.mkt || d.hadMkt)
        ? (d.mkt ? { access: true, role: d.mktRole, mobile: d.mktMobile, areas: d.mktAreas } : { access: false })
        : undefined;
      const tk = separateTrk
        ? (d.trk && d.trkWho === 'other' ? { rename: d.trkNewName }
          : d.trk && d.trkWho === 'same' ? { access: true, role: d.trkRole, mobile: d.trkMobile, steps: d.trkRole === 'admin' ? [] : d.trkSteps, link: true } : undefined)
        : trk.ready && (d.trk || d.hadTrk)
        ? (d.trk ? { access: true, role: d.trkRole, mobile: d.trkMobile, steps: d.trkRole === 'admin' ? [] : d.trkSteps } : { access: false })
        : undefined;
      const prodPart = { role: d.role, all: d.all && !d.none, forms: d.none ? 'NONE' : d.forms, dispatch: d.dispatch };
      let r;
      if (d.isNew) {
        r = await api('/users', { method: 'POST', json: {
          username: d.username, display: d.display, password: d.password, prod: d.prod, active: d.active, ...prodPart,
          super: isSuper && d.super ? true : undefined, mkt: mk, trk: tk, store: store && d.prod ? { roles: d.store } : undefined
        } });
      } else if (!d.hadProd) {
        r = await api('/users/' + encodeURIComponent(d.username), { method: 'PATCH', json: {
          display: d.display, password: d.password || undefined, grantProd: d.prod ? prodPart : undefined, mkt: mk, trk: tk
        } });
      } else {
        const body: any = { display: d.display, active: d.active, ...prodPart, mkt: mk, trk: tk };
        if (store) body.store = { roles: d.store };
        if (d.password) body.password = d.password;
        if (d.unlinkTelegram) body.unlinkTelegram = true;
        if (isSuper && d.super !== draft.super) body.super = d.super;
        r = await api('/users/' + encodeURIComponent(d.username), { method: 'PATCH', json: body });
      }
      onSaved(r.users);
    } catch (err: any) { setError(err.message); } finally { setBusy(false); }
  };

  const remove = async () => {
    const what = d.hadProd
      ? 'They will be signed out and can no longer sign in to any app. Entries they made stay as they are.'
      : 'They will no longer be able to sign in. Everything they entered stays as it is.';
    if (!confirm('Remove ' + d.username + '?\n\n' + what)) return;
    setBusy(true); setError('');
    try { onSaved((await api('/users/' + encodeURIComponent(d.username), { method: 'DELETE' })).users); }
    catch (err: any) { setError(err.message); setBusy(false); }
  };

  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className="drawer" onSubmit={save}>
        <header><h2>{d.isNew ? 'Add user' : d.display || d.username}</h2><button type="button" className="x" onClick={onClose} aria-label="Close">&times;</button></header>
        <div className="body">
          {error && <div className="alert err">{error}</div>}
          <div className="two">
            <label>Username
              <input value={d.username} disabled={!d.isNew} autoFocus={d.isNew} autoCapitalize="none" spellCheck={false}
                onChange={(e) => set({ username: e.target.value.toLowerCase().replace(/\s+/g, '') })} required />
              {d.isNew && <small>What they type to sign in. Lower-case, no spaces.</small>}
            </label>
            <label>Display name
              <input value={d.display} onChange={(e) => set({ display: e.target.value })} placeholder={d.username.toUpperCase()} />
            </label>
          </div>
          <label>{needPassword ? 'Password' : 'New password'}
            <input type="text" value={d.password} onChange={(e) => set({ password: e.target.value })} required={needPassword}
              minLength={6} autoComplete="off" placeholder={needPassword ? '' : 'Leave empty to keep the current one'} />
            <small>{grantingProd ? 'Needed to add Production: from now on this one password works in every app.'
              : newSideOnly ? 'Needed for the new account.'
              : 'One password for every app this person can use.'}</small>
          </label>

          <fieldset className={d.prod ? '' : 'offset'}>
            <legend>Production — forms app &amp; dashboard</legend>
            {d.hadProd
              ? <label className="check strong"><input type="checkbox" checked={d.active} disabled={isSelf} onChange={(e) => set({ active: e.target.checked })} /> Can sign in</label>
              : <label className="check strong"><input type="checkbox" checked={d.prod} onChange={(e) => set({ prod: e.target.checked })} /> Has access</label>}
            {d.prod && <>
              <div className="sublabel">Role</div>
              {roles.map((r) => (
                <label key={r} className="radio">
                  <input type="radio" name="role" checked={d.role === r} onChange={() => set({ role: r })} disabled={isSelf && r !== 'admin'} />
                  <span><b>{r}</b><i>{ROLE_HELP[r] || ''}</i></span>
                </label>
              ))}
              {isSuper && d.role === 'admin' && (
                <label className="check">
                  <input type="checkbox" checked={d.super} disabled={d.superFixed || isSelf} onChange={(e) => set({ super: e.target.checked })} />
                  <span><b>Super admin</b><i className="hint">{d.superFixed ? 'Always a super admin (set on the server).' : 'Also sees Raw data, and Import & backup'}</i></span>
                </label>
              )}
              <div className="sublabel">Forms</div>
              <label className="check"><input type="checkbox" checked={d.none} onChange={(e) => set({ none: e.target.checked, all: false })} /> No production forms (this person uses only the Store or Dispatch app)</label>
              {!d.none && <label className="check"><input type="checkbox" checked={d.all} onChange={(e) => set({ all: e.target.checked })} /> All forms, including any added later</label>}
              {!d.all && !d.none && (
                <div className="grid">
                  {forms.map((f) => (
                    <label key={f.key} className="check"><input type="checkbox" checked={d.forms.includes(f.key)} onChange={() => toggle(f.key)} /> {f.title}</label>
                  ))}
                </div>
              )}
              {d.telegramLinked && (
                <label className="check"><input type="checkbox" checked={d.unlinkTelegram} onChange={(e) => set({ unlinkTelegram: e.target.checked })} /> Disconnect their Telegram</label>
              )}
            </>}
          </fieldset>

          {d.prod && (
            <fieldset className={d.role === 'admin' || d.dispatch.length ? '' : 'offset'}>
              <legend>Dispatch — scanning slabs</legend>
              {d.role === 'admin'
                ? <p className="muted" style={{ margin: 0 }}>Admins can open every screen of the Dispatch app.</p>
                : screens.map((x) => (
                  <label key={x.key} className="check">
                    <input type="checkbox" checked={d.dispatch.includes(x.key)}
                      onChange={() => set({ dispatch: d.dispatch.includes(x.key) ? d.dispatch.filter((k) => k !== x.key) : d.dispatch.concat(x.key) })} />
                    <span><b>{x.title}</b><i className="hint">{x.hint}</i></span>
                  </label>
                ))}
            </fieldset>
          )}

          <fieldset className={d.mkt ? '' : 'offset'}>
            <legend>Marketing — field sales</legend>
            {!mkt.ready
              ? <p className="muted" style={{ margin: 0 }}>Not set up yet. Import the Domestic Marketing workbook under Import &amp; backup first.</p>
              : <>
                <label className="check strong"><input type="checkbox" checked={d.mkt} onChange={(e) => set({ mkt: e.target.checked })} /> Has access</label>
                {d.mkt && <>
                  {separate && (
                    <div className="alert warn">
                      A Marketing account called <b>{d.username}</b> already exists, with its own password. Whose is it?
                      <label className="radio" style={{ marginTop: 8 }}>
                        <input type="radio" name="mktWho" checked={d.mktWho === 'same'} onChange={() => set({ mktWho: 'same' })} />
                        <span><b>This person</b><i>Join the two. They then use their one password everywhere.</i></span>
                      </label>
                      <label className="radio">
                        <input type="radio" name="mktWho" checked={d.mktWho === 'other'} onChange={() => set({ mktWho: 'other' })} />
                        <span><b>Someone else</b><i>Give that account a username of its own. It becomes a separate person in this list; their past work, password and settings stay exactly as they are.</i></span>
                      </label>
                      {d.mktWho === 'other' && (
                        <label style={{ marginTop: 8 }}>New username for that account
                          <input value={d.mktNewName} autoCapitalize="none" spellCheck={false}
                            onChange={(e) => set({ mktNewName: e.target.value.toLowerCase().replace(/\s+/g, '') })} />
                          <small>They type this to sign in from now on. Their password does not change.</small>
                        </label>
                      )}
                    </div>
                  )}
                  {!(separate && d.mktWho !== 'same') && <>
                  <div className="sublabel">Role in Marketing</div>
                  {Object.keys(mkt.roles).map((r) => (
                    <label key={r} className="radio">
                      <input type="radio" name="mktRole" checked={d.mktRole === r} onChange={() => set({ mktRole: r })} />
                      <span><b>{mkt.roles[r]}</b><i>{MKT_HELP[r] || ''}</i></span>
                    </label>
                  ))}
                  <div className="two">
                    <label>Mobile<input value={d.mktMobile} onChange={(e) => set({ mktMobile: e.target.value })} inputMode="tel" /></label>
                    <label>Areas<input value={d.mktAreas} onChange={(e) => set({ mktAreas: e.target.value })} placeholder="e.g. Jaipur, Ajmer" /></label>
                  </div>
                  </>}
                </>}
              </>}
          </fieldset>

          <fieldset className={d.trk ? '' : 'offset'}>
            <legend>Container Tracker — export containers</legend>
            {!trk.ready
              ? <p className="muted" style={{ margin: 0 }}>Not set up yet. Import the Container Tracker workbook under Import &amp; backup first.</p>
              : <>
                <label className="check strong"><input type="checkbox" checked={d.trk} onChange={(e) => set({ trk: e.target.checked })} /> Has access</label>
                {d.trk && <>
                  {separateTrk && (
                    <div className="alert warn">
                      A Container Tracker account called <b>{d.username}</b> already exists, with its own password. Whose is it?
                      <label className="radio" style={{ marginTop: 8 }}>
                        <input type="radio" name="trkWho" checked={d.trkWho === 'same'} onChange={() => set({ trkWho: 'same' })} />
                        <span><b>This person</b><i>Join the two. They then use their one password everywhere.</i></span>
                      </label>
                      <label className="radio">
                        <input type="radio" name="trkWho" checked={d.trkWho === 'other'} onChange={() => set({ trkWho: 'other' })} />
                        <span><b>Someone else</b><i>Give that account a username of its own. It becomes a separate person in this list; their past work, password and settings stay exactly as they are.</i></span>
                      </label>
                      {d.trkWho === 'other' && (
                        <label style={{ marginTop: 8 }}>New username for that account
                          <input value={d.trkNewName} autoCapitalize="none" spellCheck={false}
                            onChange={(e) => set({ trkNewName: e.target.value.toLowerCase().replace(/\s+/g, '') })} />
                          <small>They type this to sign in from now on. Their password does not change.</small>
                        </label>
                      )}
                    </div>
                  )}
                  {!(separateTrk && d.trkWho !== 'same') && <>
                  <div className="sublabel">Role in Container Tracker</div>
                  {Object.keys(trk.roles).map((r) => (
                    <label key={r} className="radio">
                      <input type="radio" name="trkRole" checked={d.trkRole === r} onChange={() => set({ trkRole: r })} />
                      <span><b>{trk.roles[r]}</b><i>{TRK_HELP[r] || ''}</i></span>
                    </label>
                  ))}
                  {d.trkRole !== 'admin' && <>
                    <div className="sublabel">Steps they are responsible for</div>
                    <div className="grid">
                      {trk.steps.map(([k, name]) => (
                        <label key={k} className="check"><input type="checkbox" checked={d.trkSteps.includes(k)} onChange={() => toggleStep(k)} /> {name}</label>
                      ))}
                    </div>
                  </>}
                  <label>Mobile<input value={d.trkMobile} onChange={(e) => set({ trkMobile: e.target.value })} inputMode="tel" /></label>
                  </>}
                </>}
              </>}
          </fieldset>

          {store && d.prod && (
            <fieldset>
              <legend>Store — stock, purchase, maintenance &amp; gate</legend>
              <p className="muted" style={{ margin: '0 0 6px' }}>
                What this person does in the Store app. Supervisors can already raise green slips, report breakdowns and confirm what they receive.
                Someone who only works in the store can have “No production forms” above.
              </p>
              {store.roles.map((r) => {
                const on = d.store.includes(r.id);
                const clash = store.clash.filter(([a, b]) => (a === r.id && d.store.includes(b)) || (b === r.id && d.store.includes(a)))
                  .map(([a, b]) => (store.roles.find((x) => x.id === (a === r.id ? b : a)) || { label: '' }).label)[0];
                const needsAdmin = r.id === 'approver' && d.role !== 'admin';
                return (
                  <label key={r.id} className="check">
                    <input type="checkbox" checked={on} disabled={!on && (!!clash || needsAdmin)}
                      onChange={(e) => set({ store: e.target.checked ? d.store.concat(r.id) : d.store.filter((x) => x !== r.id) })} />
                    <span>{r.label}
                      {!on && clash && <i className="hint">Cannot be the same person as “{clash}”: one checks the other's work</i>}
                      {!on && !clash && needsAdmin && <i className="hint">Only for someone whose role is admin</i>}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          )}
        </div>
        <footer>
          {!d.isNew && !isSelf && <button type="button" className="btn bad ghost" onClick={remove} disabled={busy}>Remove user</button>}
          <span className="sp" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={busy}>{busy ? 'Saving…' : d.isNew ? 'Add user' : 'Save'}</button>
        </footer>
      </form>
    </div>
  );
}
