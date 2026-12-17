import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api, type FormInfo } from '../api';

/** One field of one form that shows a list. */
interface Use { form: string; label: string; note: string }
interface Option {
  value: string;
  /** builtin: written into the form itself. added: added from here or from the form. sheet: a cell of a data tab. */
  state: 'builtin' | 'added' | 'sheet';
  by: string; at: string;
  /** Why this one cannot be removed, if it cannot. */
  keep: string;
}
interface MasterList {
  id: string; title: string; kind: 'list' | 'sheet';
  options: Option[];
  removed: { value: string; by: string; at: string }[];
  uses: Use[];
  locked: string; noAdd: string; where: string;
}
interface Live { form: string; label: string; from: string }
interface Page { lists: MasterList[]; forms: FormInfo[]; live: Live[]; canRemove: boolean }

const SHARED = '~shared';

function formsOf(l: MasterList): string[] {
  return l.uses.map((u) => u.form).filter((f, i, a) => a.indexOf(f) === i);
}

/** "GA1 Supplier Code (Grit), GA2 Supplier Code (Grit)" per form, in the forms' own order. */
function usesByForm(l: MasterList, forms: FormInfo[]): { form: FormInfo; fields: string[] }[] {
  return forms.map((form) => ({
    form,
    fields: l.uses.filter((u) => u.form === form.key).map((u) => u.label + (u.note ? ' (' + u.note + ')' : '')).filter((s, i, a) => a.indexOf(s) === i)
  })).filter((x) => x.fields.length > 0);
}

export function Masters() {
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [form, setForm] = useState('');
  const [open, setOpen] = useState('');

  useEffect(() => { api<Page>('/masters').then(setPage).catch((e) => setError(e.message)); }, []);

  const needle = q.trim().toLowerCase();
  const groups = useMemo(() => {
    if (!page) return [];
    const match = (l: MasterList) => !needle || l.title.toLowerCase().includes(needle) ||
      l.uses.some((u) => u.label.toLowerCase().includes(needle)) || l.options.some((o) => o.value.toLowerCase().includes(needle));
    const lists = page.lists.filter(match);
    if (form) {
      const f = page.forms.find((x) => x.key === form);
      return [{ key: form, title: f ? f.no + '. ' + f.title : form, hint: 'Every dropdown list this form shows.', lists: lists.filter((l) => formsOf(l).includes(form)) }];
    }
    const out = [{ key: SHARED, title: 'Shared by several forms', hint: 'One list, shown in more than one form. A change here reaches every form named on it.', lists: lists.filter((l) => formsOf(l).length > 1) }];
    for (const f of page.forms) {
      out.push({ key: f.key, title: f.no + '. ' + f.title, hint: '', lists: lists.filter((l) => { const fs = formsOf(l); return fs.length === 1 && fs[0] === f.key; }) });
    }
    return out.filter((g) => g.lists.length > 0);
  }, [page, needle, form]);

  if (error && !page) return <div className="alert err">{error}</div>;
  if (!page) return <div className="muted">Loading…</div>;
  const shown = groups.reduce((n, g) => n + g.lists.length, 0);

  return (
    <>
      <header className="head">
        <div>
          <h1>Masters</h1>
          <p className="muted">The dropdown lists of the forms. What is added or removed here is in the form the next time someone opens it.</p>
        </div>
      </header>
      {!page.canRemove && <div className="alert warn">You can add options to any list. Only an admin can remove one.</div>}
      <div className="toolbar">
        <input className="search" placeholder="Find a list or an option" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a list or an option" />
        <select className="pick" value={form} onChange={(e) => setForm(e.target.value)} aria-label="Show the lists of one form">
          <option value="">All forms</option>
          {page.forms.map((f) => <option key={f.key} value={f.key}>{f.no}. {f.title}</option>)}
        </select>
        <span className="muted">{shown} {shown === 1 ? 'list' : 'lists'}</span>
      </div>

      {groups.map((g) => (
        <section className="grp" key={g.key}>
          <h2>{g.title}{g.hint && <small>{g.hint}</small>}</h2>
          {g.lists.map((l) => (
            <ListCard key={l.id} list={l} forms={page.forms} canRemove={page.canRemove} needle={needle}
              open={open === g.key + '/' + l.id} onToggle={() => setOpen(open === g.key + '/' + l.id ? '' : g.key + '/' + l.id)} onChanged={setPage} />
          ))}
        </section>
      ))}
      {!shown && <div className="card pad muted">No list matches{needle ? ' “' + q.trim() + '”' : ''}{form ? ' in this form' : ''}.</div>}

      {!needle && page.live.length > 0 && (
        <details className="card pad live">
          <summary>Dropdowns that fill themselves ({page.live.filter((x) => !form || x.form === form).length})</summary>
          <p className="muted">These show slabs, bundles and bags taken from the entries already made, so there is nothing to add or remove.</p>
          <table className="tbl"><thead><tr><th>Form</th><th>Dropdown</th><th>Filled from</th></tr></thead><tbody>
            {page.live.filter((x) => !form || x.form === form).map((x, i) => {
              const f = page.forms.find((y) => y.key === x.form);
              return <tr key={i}><td>{f ? f.no + '. ' + f.title : x.form}</td><td>{x.label}</td><td>{x.from}</td></tr>;
            })}
          </tbody></table>
        </details>
      )}
    </>
  );
}

function ListCard({ list, forms, canRemove, needle, open, onToggle, onChanged }: {
  list: MasterList; forms: FormInfo[]; canRemove: boolean; needle: string; open: boolean; onToggle: () => void; onChanged: (p: Page) => void;
}) {
  const [value, setValue] = useState('');
  const [asking, setAsking] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const uses = usesByForm(list, forms);
  const hits = needle ? list.options.filter((o) => o.value.toLowerCase().includes(needle)).length : 0;

  const send = async (what: 'add' | 'remove', v: string, done: (r: any) => string) => {
    setBusy(true); setNote(null);
    try {
      const r = await api('/masters/' + what, { method: 'POST', json: { list: list.id, value: v } });
      onChanged({ lists: r.lists, forms: r.forms, live: r.live, canRemove: r.canRemove });
      setNote({ kind: 'ok', text: done(r) });
      if (what === 'add') setValue('');
    } catch (e: any) { setNote({ kind: 'err', text: e.message }); }
    finally { setBusy(false); setAsking(''); }
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim() || busy) return;
    void send('add', value, (r) => '“' + r.value + '” ' + (r.restored ? 'is back on the list.' : 'added.') + ' It shows in the form' + (uses.length > 1 ? 's' : '') + ' the next time one is opened.');
  };
  const remove = (v: string) => void send('remove', v, (r) => '“' + r.value + '” removed. Entries already saved with it are not changed.');

  return (
    <div className={'card ml' + (open ? ' on' : '')}>
      <button className="ml-h" onClick={onToggle} aria-expanded={open}>
        <span className="car" aria-hidden="true">&#9656;</span>
        <span className="ml-t">
          <b>{list.title}</b>
          <span className="sub">{uses.map((u) => u.form.title).join(' · ')}</span>
        </span>
        {list.locked && <span className="pill">Fixed</span>}
        {hits > 0 && <span className="pill warn">{hits} match{hits === 1 ? '' : 'es'}</span>}
        <span className="pill num">{list.options.length}</span>
      </button>
      {open && (
        <div className="ml-b">
          <div>
            <div className="sublabel">Shows in</div>
            <ul className="uses">
              {uses.map((u) => <li key={u.form.key}><b>{u.form.no}. {u.form.title}</b> — {u.fields.join(', ')}</li>)}
            </ul>
          </div>
          {list.locked && <div className="alert warn">{list.locked}</div>}
          {list.where && <p className="muted">{list.where}</p>}

          <div>
            <div className="sublabel">Options ({list.options.length})</div>
            <div className="opts">
              {list.options.map((o) => {
                const removable = canRemove && !list.locked && !o.keep;
                const hit = !!needle && o.value.toLowerCase().includes(needle);
                if (asking === o.value) {
                  return (
                    <span className="opt ask" key={o.value}>
                      Remove “{o.value}”?
                      <button className="btn sm bad" disabled={busy} onClick={() => remove(o.value)}>Remove</button>
                      <button className="btn sm" disabled={busy} onClick={() => setAsking('')}>Keep</button>
                    </span>
                  );
                }
                return (
                  <span className={'opt' + (o.state === 'added' ? ' added' : '') + (removable ? '' : ' ro') + (hit ? ' hit' : '')} key={o.value}
                    title={o.state === 'added' ? 'Added' + (o.by ? ' by ' + o.by : '') + (o.at ? ' on ' + o.at : '') : o.keep || undefined}>
                    {o.value}
                    {o.keep && canRemove && !list.locked && <span className="lock" aria-label="Cannot be removed">&#128274;</span>}
                    {removable && <button className="x" aria-label={'Remove ' + o.value} title="Remove" onClick={() => { setNote(null); setAsking(o.value); }}>&times;</button>}
                  </span>
                );
              })}
            </div>
            {list.options.some((o) => o.state === 'added') && <p className="legend"><span className="opt added ro">shaded</span> added here or from the form itself</p>}
          </div>

          {note && <div className={'alert ' + note.kind}>{note.text}</div>}

          {!list.locked && (list.noAdd
            ? <div className="alert warn">{list.noAdd}</div>
            : (
              <form className="addrow" onSubmit={add}>
                <input value={value} maxLength={80} placeholder="New option" aria-label={'New option for ' + list.title} onChange={(e) => setValue(e.target.value)} />
                <button className="btn primary" disabled={busy || !value.trim()}>{busy ? 'Saving…' : 'Add'}</button>
              </form>
            ))}

          {list.removed.length > 0 && (
            <div>
              <div className="sublabel">Removed ({list.removed.length})</div>
              <div className="opts">
                {list.removed.map((r) => (
                  <span className="opt gone" key={r.value} title={'Removed' + (r.by ? ' by ' + r.by : '') + (r.at ? ' on ' + r.at : '')}>
                    <s>{r.value}</s>
                    <button className="btn sm" disabled={busy} onClick={() => void send('add', r.value, (x) => '“' + x.value + '” is back on the list.')}>Put back</button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
