import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, type FormInfo, type User } from '../api';

/** One person, with what they may do in each app. */
interface Draft {
  username: string; display: string; password: string; isNew: boolean;
  /* production: forms app, dashboard, admin panel */
  prod: boolean; hadProd: boolean; role: string; active: boolean; all: boolean; forms: string[];
  super: boolean; superFixed: boolean; telegramLinked: boolean; unlinkTelegram: boolean;
  /* marketing */
  mkt: boolean; hadMkt: boolean; mktActive: boolean; mktLinked: boolean; mktRole: string; mktMobile: string; mktAreas: string; join: boolean;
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

interface Mkt { ready: boolean; roles: Record<string, string> }

export function Users({ me, isSuper }: { me: string; isSuper: boolean }) {
  const [users, setUsers] = useState<User[]>([]);
  const [forms, setForms] = useState<FormInfo[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  const [mkt, setMkt] = useState<Mkt>({ ready: false, roles: {} });
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [show, setShow] = useState<'active' | 'all'>('active');
  const [app, setApp] = useState<'any' | 'prod' | 'mkt'>('any');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api('/users').then((r) => { setUsers(r.users); setForms(r.forms); setRoles(r.roles); setMkt(r.marketing || { ready: false, roles: {} }); })
      .catch((e) => setError(e.message)).finally(() => setLoading(false));
  }, []);

  const title = useMemo(() => Object.fromEntries(forms.map((f) => [f.key, f.title])), [forms]);
  const inMkt = (u: User) => !!u.mkt && u.mkt.active;
  const anyActive = (u: User) => (u.prod && u.active) || inMkt(u);
  const list = users.filter((u) => (show === 'all' || anyActive(u)) &&
    (app === 'any' || (app === 'prod' ? u.prod : !!u.mkt)) &&
    (!q || (u.username + ' ' + u.display).toLowerCase().includes(q.toLowerCase())));
  const activeCount = users.filter(anyActive).length;

  const edit = (u: User) => setDraft({
    username: u.username, display: u.display, password: '', isNew: false,
    prod: u.prod, hadProd: u.prod, role: u.role || 'operator', active: u.prod ? u.active : true, all: u.all, forms: u.all ? [] : u.forms,
    super: u.super, superFixed: u.superFixed, telegramLinked: u.telegramLinked, unlinkTelegram: false,
    mkt: inMkt(u), hadMkt: !!u.mkt, mktActive: inMkt(u), mktLinked: !!u.mkt && u.mkt.linked,
    mktRole: u.mkt?.role || 'exec', mktMobile: u.mkt?.mobile || '', mktAreas: u.mkt?.areas || '', join: false
  });
  const add = () => setDraft({
    username: '', display: '', password: '', isNew: true,
    prod: true, hadProd: false, role: 'operator', active: true, all: false, forms: [],
    super: false, superFixed: false, telegramLinked: false, unlinkTelegram: false,
    mkt: false, hadMkt: false, mktActive: false, mktLinked: false, mktRole: 'exec', mktMobile: '', mktAreas: '', join: false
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
        </div>
      </div>
      <section className="card">
        <table className="tbl hover">
          <thead><tr><th>User</th><th>Production</th><th>Marketing</th><th>Last sign-in</th><th></th></tr></thead>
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
                <td className="num">{u.lastLogin || <span className="muted">{u.prod ? 'Never' : '—'}</span>}</td>
                <td className="right"><button className="btn sm" onClick={(e) => { e.stopPropagation(); edit(u); }}>Edit</button></td>
              </tr>
            ))}
            {!list.length && <tr><td colSpan={5} className="muted pad">{loading ? 'Loading…' : q ? 'Nobody matches "' + q + '".' : 'No users here.'}</td></tr>}
          </tbody>
        </table>
      </section>
      {draft && <Editor draft={draft} me={me} isSuper={isSuper} forms={forms} roles={roles} mkt={mkt}
        onClose={() => setDraft(null)} onSaved={(l) => { setUsers(l); setDraft(null); }} />}
    </>
  );
}

function Editor({ draft, me, isSuper, forms, roles, mkt, onClose, onSaved }: {
  draft: Draft; me: string; isSuper: boolean; forms: FormInfo[]; roles: string[]; mkt: Mkt;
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
  const grantingProd = !d.isNew && !d.hadProd && d.prod;
  const needPassword = d.isNew || grantingProd;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    if (!d.prod && !d.mkt && d.isNew) { setError('Give the person access to at least one app.'); return; }
    setBusy(true);
    try {
      const mk = mkt.ready && (d.mkt || d.hadMkt)
        ? (d.mkt ? { access: true, role: d.mktRole, mobile: d.mktMobile, areas: d.mktAreas, link: separate ? d.join : undefined } : { access: false })
        : undefined;
      const prodPart = { role: d.role, all: d.all, forms: d.forms };
      let r;
      if (d.isNew) {
        r = await api('/users', { method: 'POST', json: {
          username: d.username, display: d.display, password: d.password, prod: d.prod, active: d.active, ...prodPart,
          super: isSuper && d.super ? true : undefined, mkt: mk
        } });
      } else if (!d.hadProd) {
        r = await api('/users/' + encodeURIComponent(d.username), { method: 'PATCH', json: {
          display: d.display, password: d.password || undefined, grantProd: d.prod ? prodPart : undefined, mkt: mk
        } });
      } else {
        const body: any = { display: d.display, active: d.active, ...prodPart, mkt: mk };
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
      : 'They will no longer be able to sign in to Marketing. Their visits and orders stay as they are.';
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
              <label className="check"><input type="checkbox" checked={d.all} onChange={(e) => set({ all: e.target.checked })} /> All forms, including any added later</label>
              {!d.all && (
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

          <fieldset className={d.mkt ? '' : 'offset'}>
            <legend>Marketing — field sales</legend>
            {!mkt.ready
              ? <p className="muted" style={{ margin: 0 }}>Not set up yet. Import the Domestic Marketing workbook under Import &amp; backup first.</p>
              : <>
                <label className="check strong"><input type="checkbox" checked={d.mkt} onChange={(e) => set({ mkt: e.target.checked })} /> Has access</label>
                {d.mkt && <>
                  {separate && (
                    <div className="alert warn">
                      A Marketing account called <b>{d.username}</b> already exists and has its own password.
                      <label className="check" style={{ marginTop: 6 }}>
                        <input type="checkbox" checked={d.join} onChange={(e) => set({ join: e.target.checked })} />
                        This is the same person — join the two. They will then use their one password everywhere.
                      </label>
                    </div>
                  )}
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
          </fieldset>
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
