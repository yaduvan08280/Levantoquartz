/* The parts every screen is built from. They render the same markup and
   classes as Container Tracker and Marketing (tracker.css), so a card, a
   button, a list row, a pop-up and a form field are the ones people already
   know from the other apps. */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from './api';

export type ScreenKey = 'dispatch' | 'stock' | 'repolish' | 'labels';
export interface Session { me: { name: string; username: string; role: string }; screens: ScreenKey[]; waiting: number; unprinted: number; verifying: boolean; refresh: () => void }
export const SessionCtx = createContext<Session>(null as any);
export const useSession = () => useContext(SessionCtx);

/* --------------------------------------------------------- routing -- */
export const go = (hash: string) => { location.hash = hash; };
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
export function Page(p: { title: string; sub?: ReactNode; back?: string; action?: ReactNode; children: ReactNode }) {
  const s = useSession();
  return (
    <>
      <div className="topbar">
        <div className="hello">
          {p.back ? (
            <button className="back" aria-label="Back" onClick={() => go(p.back!)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M15 5l-7 7 7 7" /></svg>
            </button>
          ) : null}
          <div className="ht"><h1>{p.title}</h1>{p.sub ? <p>{p.sub}</p> : null}</div>
          <span id="dpApps" />
          <button className="m-me" aria-label="Profile" onClick={() => go('#/profile')}>{(s.me.name || '?').charAt(0)}</button>
        </div>
        {p.action ? <div className="topbar-actions">{p.action}</div> : null}
      </div>
      <div className="view">{p.children}</div>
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

export const Tabs = <T extends string>(p: { value: T; onChange: (v: T) => void; options: [T, string][] }) => (
  <div className="ctrl-bar noprint" style={{ marginBottom: 0 }}><div className="seg" role="tablist">{p.options.map(([v, label]) => <button key={v} type="button" role="tab" aria-selected={p.value === v} className={p.value === v ? 'on' : ''} onClick={() => p.onChange(v)}>{label}</button>)}</div></div>
);
