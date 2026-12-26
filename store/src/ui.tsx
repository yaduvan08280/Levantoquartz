/* The parts every Store screen is built from. They render the same markup
   and classes as Container Tracker and Marketing (tracker.css), so a card, a
   button, a list row, a pop-up and a form field are the ones people already
   know from the other apps. */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type KeyboardEvent as ReactKey } from 'react';
import { api, fileUrl, upload, num, type Uploaded } from './api';

/* -------------------------------------------------------- who am I -- */
export type Cap = 'indent' | 'maintenance' | 'store' | 'store_manager' | 'purchase' | 'guard' | 'approver' | 'control';
export interface Me { id: number; name: string; username: string; caps: Cap[] }
export interface Session { me: Me; unread: number; to_confirm: number; cart: number; telegram: { bot: string; linked: boolean }; refresh: () => void }
export const SessionCtx = createContext<Session>(null as any);
export const useSession = () => useContext(SessionCtx);
export const useCan = () => { const s = useSession(); return (...caps: Cap[]) => caps.some((c) => s.me.caps.includes(c)); };

/** Where the screen sits in the app: a place in the side menu (no back arrow), and how wide its content runs. */
export interface Place { top: boolean; width: '' | 'detail' | 'form' }
export const PlaceCtx = createContext<Place>({ top: false, width: '' });

/* --------------------------------------------------------- routing -- */
export const go = (hash: string) => { location.hash = hash; };
export const back = () => { if (history.length > 1) history.back(); else go('#/'); };
export function useRoute(): string[] {
  const read = () => location.hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
  const [parts, set] = useState(read);
  useEffect(() => { const f = () => { set(read()); window.scrollTo(0, 0); }; window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); }, []);
  return parts;
}
export const query = (): URLSearchParams => new URLSearchParams(location.hash.split('?')[1] || '');

/* --------------------------------------------------------- loading -- */
export function useLoad<T = any>(path: string | null, deps: unknown[] = []): { data: T | null; error: string; loading: boolean; reload: () => void } {
  const [state, set] = useState<{ data: T | null; error: string; loading: boolean }>({ data: null, error: '', loading: !!path });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) { set({ data: null, error: '', loading: false }); return; }
    let live = true;
    set((s) => ({ ...s, loading: true, error: '' }));
    api.get<T>(path).then((d) => { if (live) set({ data: d, error: '', loading: false }); }, (e) => { if (live) set((s) => ({ data: s.data, error: String(e.message || e), loading: false })); });
    return () => { live = false; };
  }, [path, tick, ...deps]);                      // eslint-disable-line react-hooks/exhaustive-deps
  return { ...state, reload: useCallback(() => setTick((t) => t + 1), []) };
}

/** Run a save: shows it is busy, says what went wrong, and tells when it worked. */
export function useAct(): { busy: boolean; run: (work: () => Promise<unknown>, done?: string) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (work: () => Promise<unknown>, done?: string) => {
    if (busy) return false;
    setBusy(true);
    try { await work(); if (done) toast(done); return true; }
    catch (e: any) { if (e && e.message !== 'leaving') toast(String(e.message || e), true); return false; }
    finally { setBusy(false); }
  }, [busy]);
  return { busy, run };
}

/* ----------------------------------------------------------- toast -- */
let showToast: (t: { text: string; bad: boolean } | null) => void = () => undefined;
export function toast(text: string, bad = false): void { showToast({ text, bad }); }
export function ToastHost() {
  const [t, set] = useState<{ text: string; bad: boolean } | null>(null);
  showToast = set;
  useEffect(() => { if (!t) return; const id = setTimeout(() => set(null), t.bad ? 6000 : 2600); return () => clearTimeout(id); }, [t]);
  return <div className={'toast' + (t ? ' on' : '') + (t && t.bad ? ' err' : '')} role="status" onClick={() => set(null)}>{t ? t.text : ''}</div>;
}

/* ---------------------------------------------------------- layout -- */
/** A screen: its title and one line under it in the top bar, its buttons at the top right, then its content. */
export function Page(p: { title: string; sub?: ReactNode; back?: boolean | string; action?: ReactNode; children: ReactNode }) {
  const place = useContext(PlaceCtx), s = useSession();
  return (
    <>
      <div className="topbar">
        <div className="hello">
          {p.back && !place.top ? (
            <button className="back" aria-label="Back" onClick={() => (typeof p.back === 'string' ? go(p.back) : back())}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M15 5l-7 7 7 7" /></svg>
            </button>
          ) : null}
          <div className="ht"><h1>{p.title}</h1>{p.sub ? <p>{p.sub}</p> : null}</div>
          <span id="stApps" />
          <button className="m-me" aria-label="Profile" onClick={() => go('#/menu')}>{(s.me.name || '?').charAt(0)}</button>
        </div>
        {p.action ? <div className="topbar-actions noprint">{p.action}</div> : null}
      </div>
      <div className={'view' + (place.width ? ' ' + place.width : '')}>{p.children}</div>
    </>
  );
}
export const Card = (p: { children: ReactNode; title?: ReactNode; sub?: ReactNode; tone?: 'red' | 'warn' | 'ok'; onClick?: () => void; className?: string }) => (
  <section className={'card' + (p.tone ? ' ' + p.tone : '') + (p.onClick ? ' tap' : '') + (p.className ? ' ' + p.className : '')} onClick={p.onClick}>
    {p.title ? <div className="card-h"><h3>{p.title}</h3>{p.sub ? <span className="sub">{p.sub}</span> : null}</div> : null}
    <div className="card-body">{p.children}</div>
  </section>
);
/**
 * A screen in two parts, as the forms app has it: what is being worked on at
 * the left, and at the right a panel that stays in view with the record's
 * details and its buttons. On a phone the panel comes first, then the rest.
 */
export const Split = (p: { children: ReactNode; side: ReactNode; phone?: 'first' | 'last' }) => (
  <div className={'split' + (p.phone === 'last' ? ' side-last' : '')}><div className="split-main">{p.children}</div><aside className="split-side">{p.side}</aside></div>
);
const KIND = { primary: 'btn-amber', dark: 'btn-dark', ghost: 'btn-ghost', bad: 'btn-bad', ok: 'btn-ok' } as const;
/** A button. `block` marks a page's own main button: at the right on a computer, full width on a phone. */
export function Btn(p: { children: ReactNode; onClick?: () => void; kind?: keyof typeof KIND; big?: boolean; block?: boolean; busy?: boolean; disabled?: boolean; small?: boolean; type?: 'button' | 'submit' }) {
  return (
    <button type={p.type || 'button'} className={'btn ' + KIND[p.kind || 'dark'] + (p.small ? ' btn-sm' : '') + (p.block ? ' blk' : '')}
      disabled={p.disabled || p.busy} onClick={p.onClick}>{p.busy ? <><span className="spin sm" /> One moment…</> : p.children}</button>
  );
}
export const Field = (p: { label: string; hint?: ReactNode; children: ReactNode }) => (
  <label className="fld"><span>{p.label}</span>{p.children}{p.hint ? <small className="hint">{p.hint}</small> : null}</label>
);
const TONE = { ok: 'b-done', warn: 'b-warn', bad: 'b-halt', info: 'b-wait', mute: 'b-queued' } as const;
export const Badge = (p: { children: ReactNode; tone?: keyof typeof TONE }) => <span className={'badge ' + TONE[p.tone || 'mute']}>{p.children}</span>;
export const SlipTag = (p: { slip: 'green' | 'red' | 'yellow' }) => <span className={'slip ' + p.slip}>{p.slip === 'green' ? 'Green slip' : p.slip === 'red' ? 'Red slip' : 'Yellow slip'}</span>;
export const Empty = (p: { children: ReactNode }) => <div className="empty">{p.children}</div>;
export function Loading(p: { state: { loading: boolean; error: string; data: unknown; reload: () => void } }) {
  if (p.state.error) return <div className="alert bad">{p.state.error} <button className="link" onClick={p.state.reload}>Try again</button></div>;
  if (p.state.loading && !p.state.data) return <div className="empty"><span className="spin" style={{ display: 'inline-block' }} /></div>;
  return null;
}
/** A row in a list: the main line, a second line, something on the right. */
export const Row = (p: { title: ReactNode; sub?: ReactNode; right?: ReactNode; onClick?: () => void; tone?: 'red' }) => (
  <div className={'prow' + (p.onClick ? '' : ' static') + (p.tone ? ' ' + p.tone : '')} onClick={p.onClick} role={p.onClick ? 'button' : undefined} tabIndex={p.onClick ? 0 : undefined}
    onKeyDown={p.onClick ? (e) => { if (e.key === 'Enter') p.onClick!(); } : undefined}>
    <div className="prow-main"><div className="t">{p.title}</div>{p.sub ? <div className="s">{p.sub}</div> : null}</div>
    {p.right ? <div className="prow-r">{p.right}</div> : null}
  </div>
);
/** One detail of a record: its name small above, its value below, two to a row. */
export const KV = (p: { k: string; children: ReactNode }) => <div className="attr kv"><div className="k">{p.k}</div><div className="v">{p.children}</div></div>;

/* ---------------------------------------------------------- pop-ups -- */
export function Sheet(p: { title: string; onClose: () => void; children: ReactNode; foot?: ReactNode; wide?: boolean }) {
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Escape') p.onClose(); }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f); });
  return (
    <div className="modal-scrim on" onMouseDown={(e) => { if (e.target === e.currentTarget) p.onClose(); }}>
      <div className={'modal' + (p.wide ? ' wide' : '')} role="dialog" aria-label={p.title}>
        <h2>{p.title}</h2>
        <div className="modal-body">{p.children}</div>
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={p.onClose}>{p.foot ? 'Cancel' : 'Close'}</button>
          {p.foot}
        </div>
      </div>
    </div>
  );
}

/** Asks for a reason that cannot be left out (cancelling, cutting short, closing). */
export function ReasonSheet(p: { title: string; label?: string; button: string; kind?: 'bad' | 'primary'; onClose: () => void; onSubmit: (reason: string) => Promise<unknown>; children?: ReactNode }) {
  const [text, setText] = useState('');
  const act = useAct();
  return (
    <Sheet title={p.title} onClose={p.onClose}
      foot={<Btn kind={p.kind || 'primary'} busy={act.busy} disabled={!text.trim()} onClick={() => act.run(() => p.onSubmit(text.trim())).then((ok) => { if (ok) p.onClose(); })}>{p.button}</Btn>}>
      {p.children}
      <Field label={p.label || 'Reason'}><textarea className="inp" rows={3} value={text} onChange={(e) => setText(e.target.value)} autoFocus /></Field>
    </Sheet>
  );
}

/* ------------------------------------------------------ quantities -- */
export function Qty(p: { value: string; onChange: (v: string) => void; unit?: string; decimals?: boolean; max?: number; autoFocus?: boolean; placeholder?: string }) {
  return (
    <div className="qty">
      <input className="inp" inputMode={p.decimals ? 'decimal' : 'numeric'} value={p.value} placeholder={p.placeholder || '0'} autoFocus={p.autoFocus}
        onChange={(e) => { const v = e.target.value.replace(p.decimals ? /[^0-9.]/g : /[^0-9]/g, ''); p.onChange(v); }} />
      {p.unit ? <span className="qty-u">{p.unit}</span> : null}
      {p.max !== undefined ? <button type="button" className="qty-max" onClick={() => p.onChange(num(p.max))}>All {num(p.max)}</button> : null}
    </div>
  );
}

/* ----------------------------------------------------- item picker -- */
export interface ItemLite { id: number; item_no: string; name: string; slang: string; unit: string; decimals: boolean; on_hand?: number; reserved?: number; available?: number; shelf?: string }
/** Search the item master by number, name or the name people actually use. */
export function ItemPicker(p: { onPick: (it: ItemLite) => void; onClose: () => void; title?: string; exclude?: number[] }) {
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => { const id = setTimeout(() => setDebounced(q.trim()), 220); return () => clearTimeout(id); }, [q]);
  const st = useLoad<{ items: ItemLite[] }>('/items?limit=40&q=' + encodeURIComponent(debounced), []);
  const items = (st.data?.items || []).filter((i) => !(p.exclude || []).includes(i.id));
  return (
    <Sheet title={p.title || 'Find an item'} onClose={p.onClose}>
      <div className="search pick-search">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.500-3.500" /></svg>
        <input className="search-in" placeholder="Number, name or what you call it" value={q} onChange={(e) => setQ(e.target.value)} autoFocus autoComplete="off" spellCheck={false} />
      </div>
      <Loading state={st} />
      <div className="plist">
        {items.map((i) => (
          <Row key={i.id} onClick={() => p.onPick(i)} title={i.name} sub={<>{i.item_no}{i.slang ? ' · ' + i.slang : ''}</>}
            right={i.available !== undefined ? <span className="stockfig">{num(i.available)} <small>{i.unit}</small></span> : undefined} />
        ))}
        {st.data && !items.length ? <Empty><b>Nothing matches</b>{debounced ? '“' + debounced + '” is not an item number, name or nickname.' : 'No items yet.'}</Empty> : null}
      </div>
    </Sheet>
  );
}

/**
 * The same search, without a pop-up: a box on the page, with the matches
 * dropping down under it as the person types. Arrow keys and Enter choose.
 */
export function ItemSearch(p: {
  item?: ItemLite; text: string; onText: (t: string) => void; onPick: (it: ItemLite) => void;
  onUnknown?: (text: string) => void; exclude?: number[]; placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hits, setHits] = useState<ItemLite[] | null>(null);
  const [at, setAt] = useState(0);
  const q = p.item ? '' : p.text.trim();
  useEffect(() => {
    setHits(null);
    if (!q) return;
    let dead = false;
    const id = setTimeout(() => {
      api.get<{ items: ItemLite[] }>('/items?limit=8&q=' + encodeURIComponent(q))
        .then((r) => { if (!dead) { setHits(r.items); setAt(0); } }, () => { if (!dead) setHits([]); });
    }, 180);
    return () => { dead = true; clearTimeout(id); };
  }, [q]);
  const list = (hits || []).filter((i) => !(p.exclude || []).includes(i.id));
  const show = open && !!q && hits !== null;
  const pick = (it: ItemLite) => { setOpen(false); p.onPick(it); };
  const key = (e: ReactKey) => {
    if (!show) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((a) => Math.min(a + 1, list.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((a) => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); if (list[at]) pick(list[at]); }
    else if (e.key === 'Escape') setOpen(false);
  };
  return (
    <div className="isearch">
      <input className={'inp' + (p.item ? ' set' : '')} value={p.item ? p.item.name : p.text} placeholder={p.placeholder || 'Item name or number'}
        onChange={(e) => { p.onText(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onKeyDown={key}
        autoComplete="off" spellCheck={false} role="combobox" aria-expanded={show} />
      {show ? (
        <div className="isearch-list" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {list.map((i, n) => (
            <button type="button" key={i.id} role="option" aria-selected={n === at} className={'isearch-opt' + (n === at ? ' on' : '')} onMouseEnter={() => setAt(n)} onClick={() => pick(i)}>
              <span><b>{i.name}</b><small>{i.item_no}{i.slang ? ' · ' + i.slang : ''}</small></span>
              {i.available !== undefined ? <span className="stockfig">{num(i.available)} <small>{i.unit}</small></span> : null}
            </button>
          ))}
          {!list.length ? (
            <div className="isearch-none">
              <span>{hits && hits.length ? 'That item is already on this list.' : 'No item is called “' + q + '”.'}</span>
              {p.onUnknown && !(hits && hits.length) ? <button type="button" className="link" onClick={() => { setOpen(false); p.onUnknown!(q); }}>Ask for it by description</button> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ----------------------------------------------------------- files -- */
/** Take or choose photos (and, where allowed, a video). Each is sent as soon as it is picked. */
export function FilePick(p: { kind: 'indent' | 'quotation' | 'invoice'; files: Uploaded[]; onChange: (f: Uploaded[]) => void; video?: boolean; label?: string; max?: number }) {
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const pick = async (list: FileList | null) => {
    if (!list || !list.length) return;
    setBusy(true);
    const added: Uploaded[] = [];
    try { for (const f of Array.from(list).slice(0, (p.max || 6) - p.files.length)) added.push(await upload(f, p.kind)); }
    catch (e: any) { toast(String(e.message || e), true); }
    setBusy(false);
    if (added.length) p.onChange(p.files.concat(added));
    if (input.current) input.current.value = '';
  };
  return (
    <div className="files">
      {p.files.map((f) => <Thumb key={f.id} file={f} onRemove={() => p.onChange(p.files.filter((x) => x.id !== f.id))} />)}
      {p.files.length < (p.max || 6) ? (
        <label className={'slot' + (busy ? ' busy' : '')}>
          <input ref={input} type="file" accept={p.video ? 'image/*,video/*' : 'image/*,application/pdf'} capture={p.kind === 'invoice' ? 'environment' : undefined} multiple={p.kind !== 'invoice'} hidden onChange={(e) => pick(e.target.files)} />
          {busy ? <><span className="spin sm" /> Sending…</> : <>＋ {p.label || (p.video ? 'Photo or video' : 'Photo')}</>}
        </label>
      ) : null}
    </div>
  );
}
export function Thumb(p: { file: { id: string; name: string; mime: string }; onRemove?: () => void }) {
  const [url, setUrl] = useState('');
  useEffect(() => { let live = true; fileUrl(p.file.id).then((u) => { if (live) setUrl(u); }, () => undefined); return () => { live = false; }; }, [p.file.id]);
  const open = () => { if (url) window.open(url, '_blank'); };
  return (
    <div className="thumb">
      {p.file.mime.startsWith('image/') && url ? <img src={url} alt={p.file.name} onClick={open} /> : <button type="button" className="thumb-f" onClick={open}>{p.file.mime.startsWith('video/') ? 'Video' : p.file.mime === 'application/pdf' ? 'PDF' : '…'}</button>}
      {p.onRemove ? <button type="button" className="thumb-x" aria-label="Remove" onClick={p.onRemove}>×</button> : null}
    </div>
  );
}
export const Files = (p: { files: { id: string; name: string; mime: string }[] }) => (p.files.length ? <div className="files">{p.files.map((f) => <Thumb key={f.id} file={f} />)}</div> : null);

/* ------------------------------------------------------- small bits -- */
export const Tabs = <T extends string>(p: { value: T; onChange: (v: T) => void; options: [T, string][] }) => (
  <div className="ctrl-bar noprint" style={{ marginBottom: 0 }}><div className="seg" role="tablist">{p.options.map(([v, label]) => <button key={v} type="button" role="tab" aria-selected={p.value === v} className={p.value === v ? 'on' : ''} onClick={() => p.onChange(v)}>{label}</button>)}</div></div>
);
export const statusTone = (s: string): 'ok' | 'warn' | 'bad' | 'info' | 'mute' =>
  (/^(fulfilled|received|done|resolved|approved|final|closed)$/.test(s) ? 'ok' : /^(cancelled|sent_back)$/.test(s) ? 'bad' : /^(awaiting|attending|dispatched|ordered)$/.test(s) ? 'info' : /^(open|pending|planned|draft)$/.test(s) ? 'warn' : 'mute');
export const statusWord = (s: string): string => ({ sent_back: 'Sent back', awaiting: 'Awaiting approval', attending: 'Being attended', dispatched: 'On its way' } as Record<string, string>)[s] || s.charAt(0).toUpperCase() + s.slice(1);
