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
  noAdd: string; where: string;
}
/** Which code each design name fills in, and the other way round. */
interface Pairs {
  uses: Use[];
  namesList: { id: string; title: string };
  codesList: { id: string; title: string };
  rows: { name: string; code: string; by: string; at: string; offList: boolean }[];
  codes: string[];
}
interface Page { lists: MasterList[]; forms: FormInfo[]; pairs: Pairs | null; canRemove: boolean }

const SHARED = '~shared';
const PAIRS = '~pairs';
const PAIRS_TITLE = 'Design name and code pairs';
const NEW_CODE = '~new';

const formsOf = (uses: Use[]): string[] => uses.map((u) => u.form).filter((f, i, a) => a.indexOf(f) === i);

/** "GA1 Supplier Code (Grit), GA2 Supplier Code (Grit)" per form, in the forms' own order. */
function usesByForm(uses: Use[], forms: FormInfo[]): { form: FormInfo; fields: string[] }[] {
  return forms.map((form) => ({
    form,
    fields: uses.filter((u) => u.form === form.key).map((u) => u.label + (u.note ? ' (' + u.note + ')' : '')).filter((s, i, a) => a.indexOf(s) === i)
  })).filter((x) => x.fields.length > 0);
}

const toPage = (r: any): Page => ({ lists: r.lists, forms: r.forms, pairs: r.pairs, canRemove: r.canRemove });

export function Masters() {
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [form, setForm] = useState('');
  const [open, setOpen] = useState('');

  useEffect(() => { api('/masters').then((r) => setPage(toPage(r))).catch((e) => setError(e.message)); }, []);

  const needle = q.trim().toLowerCase();
  const groups = useMemo(() => {
    if (!page) return [];
    const match = (l: MasterList) => !needle || l.title.toLowerCase().includes(needle) ||
      l.uses.some((u) => u.label.toLowerCase().includes(needle)) || l.options.some((o) => o.value.toLowerCase().includes(needle));
    const lists = page.lists.filter(match);
    const p = page.pairs;
    const pairs = !!p && (!form || formsOf(p.uses).includes(form)) && (!needle || PAIRS_TITLE.toLowerCase().includes(needle) ||
      p.rows.some((r) => r.name.toLowerCase().includes(needle) || r.code.toLowerCase().includes(needle)));
    if (form) {
      const f = page.forms.find((x) => x.key === form);
      return [{ key: form, title: f ? f.no + '. ' + f.title : form, hint: 'Every dropdown list of this form that can be changed.', lists: lists.filter((l) => formsOf(l.uses).includes(form)), pairs }]
        .filter((g) => g.lists.length > 0 || g.pairs);
    }
    const out = [{ key: SHARED, title: 'Shared by several forms', hint: 'One list, shown in more than one form. A change here reaches every form named on it.', lists: lists.filter((l) => formsOf(l.uses).length > 1), pairs }];
    for (const f of page.forms) {
      out.push({ key: f.key, title: f.no + '. ' + f.title, hint: '', lists: lists.filter((l) => { const fs = formsOf(l.uses); return fs.length === 1 && fs[0] === f.key; }), pairs: false });
    }
    return out.filter((g) => g.lists.length > 0 || g.pairs);
  }, [page, needle, form]);

  if (error && !page) return <div className="alert err">{error}</div>;
  if (!page) return <div className="muted">Loading…</div>;
  const shown = groups.reduce((n, g) => n + g.lists.length + (g.pairs ? 1 : 0), 0);

  return (
    <>
      <header className="head">
        <div>
          <h1>Masters</h1>
          <p className="muted">The dropdown lists of the forms. What is added or removed here is in the form the next time someone opens it.</p>
        </div>
      </header>
      {!page.canRemove && <div className="alert warn">You can add options to any list, and pair a design name that has no code yet. Only an admin can remove an option or change a pair.</div>}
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
          {g.pairs && page.pairs && (
            <PairCard pairs={page.pairs} forms={page.forms} canChange={page.canRemove} needle={needle}
              open={open === PAIRS} onToggle={() => setOpen(open === PAIRS ? '' : PAIRS)} onChanged={setPage} />
          )}
        </section>
      ))}
      {!shown && <div className="card pad muted">No list matches{needle ? ' “' + q.trim() + '”' : ''}{form ? ' in this form' : ''}.</div>}
    </>
  );
}

function ShowsIn({ uses, forms }: { uses: Use[]; forms: FormInfo[] }) {
  return (
    <div>
      <div className="sublabel">Shows in</div>
      <ul className="uses">
        {usesByForm(uses, forms).map((u) => <li key={u.form.key}><b>{u.form.no}. {u.form.title}</b> — {u.fields.join(', ')}</li>)}
      </ul>
    </div>
  );
}

function ListCard({ list, forms, canRemove, needle, open, onToggle, onChanged }: {
  list: MasterList; forms: FormInfo[]; canRemove: boolean; needle: string; open: boolean; onToggle: () => void; onChanged: (p: Page) => void;
}) {
  const [value, setValue] = useState('');
  const [asking, setAsking] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const uses = usesByForm(list.uses, forms);
  const hits = needle ? list.options.filter((o) => o.value.toLowerCase().includes(needle)).length : 0;

  const send = async (what: 'add' | 'remove', v: string, done: (r: any) => string) => {
    setBusy(true); setNote(null);
    try {
      const r = await api('/masters/' + what, { method: 'POST', json: { list: list.id, value: v } });
      onChanged(toPage(r));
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
        {hits > 0 && <span className="pill warn">{hits} match{hits === 1 ? '' : 'es'}</span>}
        <span className="pill num">{list.options.length}</span>
      </button>
      {open && (
        <div className="ml-b">
          <ShowsIn uses={list.uses} forms={forms} />
          {list.where && <p className="muted">{list.where}</p>}

          <div>
            <div className="sublabel">Options ({list.options.length})</div>
            <div className="opts">
              {list.options.map((o) => {
                const removable = canRemove && !o.keep;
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
                    {o.keep && canRemove && <span className="lock" aria-label="Cannot be removed">&#128274;</span>}
                    {removable && <button className="x" aria-label={'Remove ' + o.value} title="Remove" onClick={() => { setNote(null); setAsking(o.value); }}>&times;</button>}
                  </span>
                );
              })}
            </div>
            {list.options.some((o) => o.state === 'added') && <p className="legend"><span className="opt added ro">shaded</span> added here or from the form itself</p>}
          </div>

          {note && <div className={'alert ' + note.kind}>{note.text}</div>}

          {list.noAdd
            ? <div className="alert warn">{list.noAdd}</div>
            : (
              <form className="addrow" onSubmit={add}>
                <input value={value} maxLength={80} placeholder="New option" aria-label={'New option for ' + list.title} onChange={(e) => setValue(e.target.value)} />
                <button className="btn primary" disabled={busy || !value.trim()}>{busy ? 'Saving…' : 'Add'}</button>
              </form>
            )}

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

/**
 * Design name <-> design code. Picking either one in a form fills the other
 * in; a name with no pair fills nothing. Anyone here may pair a name that has
 * none; changing or removing a pair is an admin's.
 */
function PairCard({ pairs, forms, canChange, needle, open, onToggle, onChanged }: {
  pairs: Pairs; forms: FormInfo[]; canChange: boolean; needle: string; open: boolean; onToggle: () => void; onChanged: (p: Page) => void;
}) {
  const [show, setShow] = useState<'all' | 'none' | 'off'>('all');
  const [typing, setTyping] = useState<{ name: string; code: string } | null>(null);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const unpaired = pairs.rows.filter((r) => !r.code).length;
  const off = pairs.rows.filter((r) => r.offList).length;
  const taken = new Set(pairs.rows.filter((r) => r.code).map((r) => r.code.toUpperCase()));
  const free = pairs.codes.filter((c) => !taken.has(c.toUpperCase()));
  const hit = (r: Pairs['rows'][number]) => !!needle && (r.name.toLowerCase().includes(needle) || r.code.toLowerCase().includes(needle));
  const anyHit = pairs.rows.some(hit);
  const rows = pairs.rows.filter((r) => (show === 'none' ? !r.code : show === 'off' ? r.offList : true) && (!anyHit || hit(r)));

  const call = async (name: string, path: string, json: unknown, done: (r: any) => string) => {
    setBusy(name); setNote(null);
    try {
      const r = await api(path, { method: 'POST', json });
      onChanged(toPage(r));
      setNote({ kind: 'ok', text: done(r) });
      setTyping(null);
    } catch (e: any) { setNote({ kind: 'err', text: e.message }); }
    finally { setBusy(''); }
  };
  const pair = (name: string, code: string) => void call(name, '/masters/pair', { name, code }, (r) => (r.code
    ? '“' + r.name + '” now fills in ' + r.code + ', and ' + r.code + ' fills in “' + r.name + '”.' + (r.addedCode ? ' ' + r.code + ' was also added to ' + pairs.codesList.title + '.' : '')
    : '“' + r.name + '” is no longer paired with a code.'));
  const listCode = (name: string, code: string) => void call(name, '/masters/add', { list: pairs.codesList.id, value: code }, (r) => r.value + ' is now on ' + pairs.codesList.title + '.');

  return (
    <div className={'card ml' + (open ? ' on' : '')}>
      <button className="ml-h roomy" onClick={onToggle} aria-expanded={open}>
        <span className="car" aria-hidden="true">&#9656;</span>
        <span className="ml-t">
          <b>{PAIRS_TITLE}</b>
          <span className="sub">{usesByForm(pairs.uses, forms).map((u) => u.form.title).join(' · ')}</span>
        </span>
        {unpaired > 0 && <span className="pill warn">{unpaired} not paired</span>}
        {off > 0 && <span className="pill warn">{off} not on the code list</span>}
        <span className="pill num">{pairs.rows.length - unpaired}</span>
      </button>
      {open && (
        <div className="ml-b">
          <ShowsIn uses={pairs.uses} forms={forms} />
          <p className="muted">
            Picking a design name in these forms fills in its code, and picking the code fills in the name. A name with no pair fills nothing in.
            New names are added under “{pairs.namesList.title}” and then paired here.
          </p>
          <div className="seg" role="group" aria-label="Which names to show">
            <button className={show === 'all' ? 'on' : ''} onClick={() => setShow('all')}>All ({pairs.rows.length})</button>
            <button className={show === 'none' ? 'on' : ''} onClick={() => setShow('none')}>Not paired ({unpaired})</button>
            {off > 0 && <button className={show === 'off' ? 'on' : ''} onClick={() => setShow('off')}>Code not on the list ({off})</button>}
          </div>
          {note && <div className={'alert ' + note.kind}>{note.text}</div>}
          <table className="tbl pairs">
            <thead><tr><th>Design name</th><th>Code it fills in</th></tr></thead>
            <tbody>
              {rows.map((r) => {
                const mine = typing && typing.name === r.name ? typing : null;
                const known = !!mine && pairs.codes.some((c) => c.toUpperCase() === mine.code.trim().toUpperCase());
                return (
                  <tr key={r.name}>
                    <td><b>{r.name}</b></td>
                    <td>
                      <div className="codecell">
                        {mine ? (
                          <form className="codecell" onSubmit={(e) => { e.preventDefault(); if (mine.code.trim() && !busy) pair(r.name, mine.code); }}>
                            <input autoFocus maxLength={80} placeholder="New code" aria-label={'New code for ' + r.name} value={mine.code} onChange={(e) => setTyping({ name: r.name, code: e.target.value })} />
                            <button className="btn sm primary" disabled={!!busy || !mine.code.trim()}>{known ? 'Pair' : 'Add code & pair'}</button>
                            <button type="button" className="btn sm" disabled={!!busy} onClick={() => setTyping(null)}>Cancel</button>
                          </form>
                        ) : !r.code || canChange ? (
                          <select className="pick" value={r.code} disabled={!!busy} aria-label={'Code for ' + r.name}
                            onChange={(e) => { const v = e.target.value; if (v === NEW_CODE) { setNote(null); setTyping({ name: r.name, code: '' }); } else if (v !== r.code) pair(r.name, v); }}>
                            <option value="">— not paired —</option>
                            {r.code && <option value={r.code}>{r.code}</option>}
                            {free.map((c) => <option key={c} value={c}>{c}</option>)}
                            <option value={NEW_CODE}>New code…</option>
                          </select>
                        ) : <span>{r.code}</span>}
                        {r.offList && !mine && (
                          <>
                            <span className="pill warn" title={'The forms do not offer ' + r.code + ' in the code dropdown, so it cannot be picked there.'}>not on the code list</span>
                            <button className="btn sm" disabled={!!busy} onClick={() => listCode(r.name, r.code)}>Add {r.code} to the list</button>
                          </>
                        )}
                        {busy === r.name && <span className="muted">Saving…</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!rows.length && <tr><td colSpan={2} className="muted pad">{show === 'none' ? 'Every design name has a code.' : 'Nothing to show.'}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
