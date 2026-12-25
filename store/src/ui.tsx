/* The parts every screen is built from. Phone first: large buttons, one
   column, sheets that slide up from the bottom. */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, fileUrl, upload, num, type Uploaded } from './api';

/* -------------------------------------------------------- who am I -- */
export type Cap = 'indent' | 'maintenance' | 'store' | 'store_manager' | 'purchase' | 'guard' | 'approver' | 'control';
export interface Me { id: number; name: string; username: string; caps: Cap[] }
export interface Session { me: Me; unread: number; to_confirm: number; telegram: { bot: string; linked: boolean }; refresh: () => void }
export const SessionCtx = createContext<Session>(null as any);
export const useSession = () => useContext(SessionCtx);
export const useCan = () => { const s = useSession(); return (...caps: Cap[]) => caps.some((c) => s.me.caps.includes(c)); };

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
  return t ? <div className={'toast' + (t.bad ? ' bad' : '')} role="status" onClick={() => set(null)}>{t.text}</div> : null;
}

/* ---------------------------------------------------------- layout -- */
export function Page(p: { title: string; sub?: ReactNode; back?: boolean | string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <header className="top">
        {p.back ? <button className="iconbtn" aria-label="Back" onClick={() => (typeof p.back === 'string' ? go(p.back) : back())}><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></svg></button> : null}
        <div className="top-t"><h1>{p.title}</h1>{p.sub ? <div className="top-s">{p.sub}</div> : null}</div>
        {p.action}
        <span id="stApps" />
      </header>
      <main className="body">{p.children}</main>
    </div>
  );
}
export const Card = (p: { children: ReactNode; title?: ReactNode; tone?: 'red' | 'warn' | 'ok'; onClick?: () => void; className?: string }) => (
  <section className={'card' + (p.tone ? ' ' + p.tone : '') + (p.onClick ? ' tap' : '') + (p.className ? ' ' + p.className : '')} onClick={p.onClick}>
    {p.title ? <h2 className="card-h">{p.title}</h2> : null}{p.children}
  </section>
);
export function Btn(p: { children: ReactNode; onClick?: () => void; kind?: 'primary' | 'dark' | 'ghost' | 'bad' | 'ok'; big?: boolean; block?: boolean; busy?: boolean; disabled?: boolean; small?: boolean; type?: 'button' | 'submit' }) {
  return (
    <button type={p.type || 'button'} className={'btn ' + (p.kind || 'dark') + (p.big ? ' big' : '') + (p.block ? ' block' : '') + (p.small ? ' sm' : '')}
      disabled={p.disabled || p.busy} onClick={p.onClick}>{p.busy ? 'One moment…' : p.children}</button>
  );
}
export const Field = (p: { label: string; hint?: ReactNode; children: ReactNode }) => (
  <label className="fld"><span className="fld-l">{p.label}</span>{p.children}{p.hint ? <span className="fld-h">{p.hint}</span> : null}</label>
);
export const Badge = (p: { children: ReactNode; tone?: 'ok' | 'warn' | 'bad' | 'info' | 'mute' }) => <span className={'badge ' + (p.tone || 'mute')}>{p.children}</span>;
export const SlipTag = (p: { slip: 'green' | 'red' | 'yellow' }) => <span className={'slip ' + p.slip}>{p.slip === 'green' ? 'Green' : p.slip === 'red' ? 'Red' : 'Yellow'}</span>;
export const Empty = (p: { children: ReactNode }) => <div className="empty">{p.children}</div>;
export function Loading(p: { state: { loading: boolean; error: string; data: unknown; reload: () => void } }) {
  if (p.state.error) return <div className="alert bad">{p.state.error} <button className="link" onClick={p.state.reload}>Try again</button></div>;
  if (p.state.loading && !p.state.data) return <div className="empty">Loading…</div>;
  return null;
}
/** A row in a list: the main line, a second line, something on the right. */
export const Row = (p: { title: ReactNode; sub?: ReactNode; right?: ReactNode; onClick?: () => void; tone?: 'red' }) => (
  <div className={'row' + (p.onClick ? ' tap' : '') + (p.tone ? ' ' + p.tone : '')} onClick={p.onClick} role={p.onClick ? 'button' : undefined}>
    <div className="row-m"><div className="row-t">{p.title}</div>{p.sub ? <div className="row-s">{p.sub}</div> : null}</div>
    {p.right ? <div className="row-r">{p.right}</div> : null}
  </div>
);
export const KV = (p: { k: string; children: ReactNode }) => <div className="kv"><span>{p.k}</span><b>{p.children}</b></div>;

/* ---------------------------------------------------------- sheets -- */
export function Sheet(p: { title: string; onClose: () => void; children: ReactNode; foot?: ReactNode }) {
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Escape') p.onClose(); }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f); });
  return (
    <div className="scrim" onClick={(e) => { if (e.target === e.currentTarget) p.onClose(); }}>
      <div className="sheet" role="dialog" aria-label={p.title}>
        <div className="sheet-h"><h2>{p.title}</h2><button className="iconbtn" aria-label="Close" onClick={p.onClose}><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg></button></div>
        <div className="sheet-b">{p.children}</div>
        {p.foot ? <div className="sheet-f">{p.foot}</div> : null}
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
      foot={<Btn big block kind={p.kind || 'primary'} busy={act.busy} disabled={!text.trim()} onClick={() => act.run(() => p.onSubmit(text.trim())).then((ok) => { if (ok) p.onClose(); })}>{p.button}</Btn>}>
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
      <input className="inp search" placeholder="Number, name or what you call it" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <Loading state={st} />
      <div className="list">
        {items.map((i) => (
          <Row key={i.id} onClick={() => p.onPick(i)} title={i.name} sub={<>{i.item_no}{i.slang ? ' · ' + i.slang : ''}</>}
            right={i.available !== undefined ? <span className="stockfig">{num(i.available)} <small>{i.unit}</small></span> : undefined} />
        ))}
        {st.data && !items.length ? <Empty>Nothing matches “{debounced}”.</Empty> : null}
      </div>
    </Sheet>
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
        <label className={'addfile' + (busy ? ' busy' : '')}>
          <input ref={input} type="file" accept={p.video ? 'image/*,video/*' : 'image/*,application/pdf'} capture={p.kind === 'invoice' ? 'environment' : undefined} multiple={p.kind !== 'invoice'} hidden onChange={(e) => pick(e.target.files)} />
          <svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>
          <span>{busy ? 'Sending…' : (p.label || (p.video ? 'Photo or video' : 'Photo'))}</span>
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
  <div className="seg" role="tablist">{p.options.map(([v, label]) => <button key={v} role="tab" aria-selected={p.value === v} className={p.value === v ? 'on' : ''} onClick={() => p.onChange(v)}>{label}</button>)}</div>
);
export const statusTone = (s: string): 'ok' | 'warn' | 'bad' | 'info' | 'mute' =>
  (/^(fulfilled|received|done|resolved|approved|final|closed)$/.test(s) ? 'ok' : /^(cancelled|sent_back)$/.test(s) ? 'bad' : /^(awaiting|attending|dispatched|ordered)$/.test(s) ? 'info' : /^(open|pending|planned|draft)$/.test(s) ? 'warn' : 'mute');
export const statusWord = (s: string): string => ({ sent_back: 'Sent back', awaiting: 'Awaiting approval', attending: 'Being attended', dispatched: 'On its way' } as Record<string, string>)[s] || s.charAt(0).toUpperCase() + s.slice(1);
