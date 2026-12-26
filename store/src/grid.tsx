/* A grid: one record to a line, one detail to a column, as the Dashboard app
   shows its slabs. A column heading opens a small menu to sort by it and, for
   columns of words, to tick which values to show.

   On a phone a line of ten columns cannot be read, so a screen may hand over
   `phone`, which draws the same record as a card instead. */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export interface Col<T> {
  head: string;
  cell: (r: T) => ReactNode;
  /** What the column is sorted by. Words also get the tick list; numbers and dates are sorted only. */
  val?: (r: T) => string | number | null | undefined;
  num?: boolean;                 // figures: set to the right
  nowrap?: boolean;
  w?: number;                    // least width in pixels
  /** Leave the column out (for one that only some people may see). */
  hide?: boolean;
}

const WIDE = '(min-width: 861px)';
/** True on a computer or tablet, false on a phone. */
export function useWide(): boolean {
  const [wide, setWide] = useState(() => (typeof matchMedia === 'undefined' ? true : matchMedia(WIDE).matches));
  useEffect(() => {
    const m = matchMedia(WIDE);
    const f = () => setWide(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return wide;
}

const BLANK = '(Blanks)';
const keyOf = (v: unknown): string => (v === null || v === undefined || v === '' ? BLANK : String(v));
const isNum = (v: unknown): v is number => typeof v === 'number';

export function Grid<T>(p: {
  rows: T[];
  cols: Col<T>[];
  rowKey: (r: T) => string | number;
  onOpen?: (r: T) => void;
  /** Colours a line: red, green, warn or dim. */
  tone?: (r: T) => string | undefined;
  phone?: (r: T) => ReactNode;
  empty?: ReactNode;
  /** What the lines are ("items"): shows "12 of 30 items" above the grid. */
  noun?: string;
}) {
  const wide = useWide();
  const cols = p.cols.filter((c) => !c.hide);
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [off, setOff] = useState<Record<number, Set<string>>>({});       // per column, the values not to show
  const [menu, setMenu] = useState<{ col: number; at: DOMRect } | null>(null);

  const passes = (r: T, skip = -1) => cols.every((c, n) => n === skip || !off[n] || !off[n].size || !c.val || !off[n].has(keyOf(c.val(r))));
  const shown = useMemo(() => {
    const out = p.rows.filter((r) => passes(r));
    if (sort && cols[sort.col] && cols[sort.col].val) {
      const val = cols[sort.col].val!;
      out.sort((a, b) => {
        const x = val(a), y = val(b);
        const bx = x === null || x === undefined || x === '', by = y === null || y === undefined || y === '';
        if (bx || by) return bx === by ? 0 : bx ? 1 : -1;                // blanks last, whichever way
        return (isNum(x) && isNum(y) ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' })) * sort.dir;
      });
    }
    return out;
  }, [p.rows, sort, off, cols.length]);                                   // eslint-disable-line react-hooks/exhaustive-deps

  const filtered = Object.values(off).some((s) => s.size);
  const open = (r: T, e: React.MouseEvent) => {
    if (!p.onOpen || (e.target as HTMLElement).closest('button,a,input,textarea,select,label')) return;
    p.onOpen(r);
  };

  if (!wide && p.phone) {
    return <div className="list">{shown.map((r) => <Fragment key={p.rowKey(r)}>{p.phone!(r)}</Fragment>)}{!shown.length ? p.empty : null}</div>;
  }
  return (
    <div className="gridbox">
      {p.noun ? (
        <div className="grid-count">
          {shown.length} of {p.rows.length} {p.noun}
          {filtered || sort ? <button type="button" onClick={() => { setOff({}); setSort(null); }}>Clear sorting and filters</button> : null}
        </div>
      ) : null}
      <div className="tbl-wrap">
        <table className="tbl lgrid">
          <thead>
            <tr>
              {cols.map((c, n) => {
                const on = (off[n] && off[n].size > 0) || (sort && sort.col === n);
                return c.val ? (
                  <th key={n} className={'g-th' + (c.num ? ' n' : '') + (on ? ' g-on' : '') + (menu && menu.col === n ? ' g-open' : '')} style={c.w ? { minWidth: c.w } : undefined}
                    onClick={(e) => setMenu(menu && menu.col === n ? null : { col: n, at: e.currentTarget.getBoundingClientRect() })}>
                    {c.head}<span className="g-fi">{sort && sort.col === n ? (sort.dir === 1 ? '▲' : '▼') : '▾'}</span>
                  </th>
                ) : <th key={n} className={c.num ? 'n' : ''} style={c.w ? { minWidth: c.w } : undefined}>{c.head}</th>;
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => {
              const tone = p.tone ? p.tone(r) : undefined;
              return (
                <tr key={p.rowKey(r)} className={(p.onOpen ? 'click' : '') + (tone ? ' t-' + tone : '')} onClick={(e) => open(r, e)}>
                  {cols.map((c, n) => <td key={n} className={(c.num ? 'n' : '') + (c.nowrap ? ' nw' : '')}>{c.cell(r)}</td>)}
                </tr>
              );
            })}
            {!shown.length ? <tr><td colSpan={cols.length} className="g-none">{p.rows.length ? 'Nothing matches the ticks. Clear the filters to see every line.' : p.empty || 'Nothing here yet.'}</td></tr> : null}
          </tbody>
        </table>
      </div>
      {menu && cols[menu.col] ? (
        <ColMenu col={cols[menu.col]} at={menu.at} rows={p.rows.filter((r) => passes(r, menu.col))} off={off[menu.col] || new Set()}
          dir={sort && sort.col === menu.col ? sort.dir : 0}
          onSort={(dir) => { setSort({ col: menu.col, dir }); setMenu(null); }}
          onApply={(next) => { setOff({ ...off, [menu.col]: next }); setMenu(null); }}
          onClose={() => setMenu(null)} />
      ) : null}
    </div>
  );
}

/** The menu under a column heading: sort, and the values to show. */
function ColMenu<T>(p: {
  col: Col<T>; at: DOMRect; rows: T[]; off: Set<string>; dir: 1 | -1 | 0;
  onSort: (dir: 1 | -1) => void; onApply: (off: Set<string>) => void; onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const val = p.col.val!;
  const values = useMemo(() => {
    const count = new Map<string, number>();
    let numbers = true;
    for (const r of p.rows) { const v = val(r); if (!isNum(v) && v !== null && v !== undefined && v !== '') numbers = false; const k = keyOf(v); count.set(k, (count.get(k) || 0) + 1); }
    const list = [...count.entries()].map(([k, n]) => ({ k, n }));
    list.sort((a, b) => (a.k === BLANK ? -1 : b.k === BLANK ? 1 : a.k.localeCompare(b.k, undefined, { numeric: true, sensitivity: 'base' })));
    return { list, numbers };
  }, [p.rows]);                                                           // eslint-disable-line react-hooks/exhaustive-deps
  const [un, setUn] = useState(() => new Set(p.off));
  const [find, setFind] = useState('');
  const seen = values.list.filter((v) => !find.trim() || v.k.toLowerCase().includes(find.trim().toLowerCase()));
  const [pos, setPos] = useState({ left: p.at.left, top: p.at.bottom + 4 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(p.at.left, innerWidth - r.width - 8)), top: Math.max(8, Math.min(p.at.bottom + 4, innerHeight - r.height - 8)) });
  }, []);                                                                 // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const down = (e: MouseEvent) => { const t = e.target as HTMLElement; if (box.current && !box.current.contains(t) && !t.closest('.g-th')) p.onClose(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') p.onClose(); };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  });
  const all = (tick: boolean) => { const next = new Set(un); for (const v of seen) { if (tick) next.delete(v.k); else next.add(v.k); } setUn(next); };
  const flip = (k: string) => { const next = new Set(un); if (next.has(k)) next.delete(k); else next.add(k); setUn(next); };
  const none = values.list.every((v) => un.has(v.k));
  return (
    <div className="crp" ref={box} style={pos}>
      <div className="crp-sort">
        <button type="button" className={p.dir === 1 ? 'on' : ''} onClick={() => p.onSort(1)}>{values.numbers ? 'Smallest first' : 'Sort A → Z'}</button>
        <button type="button" className={p.dir === -1 ? 'on' : ''} onClick={() => p.onSort(-1)}>{values.numbers ? 'Largest first' : 'Sort Z → A'}</button>
      </div>
      {!values.numbers ? (
        <>
          <div className="crp-body">
            <div className="crp-links">
              <button type="button" onClick={() => all(true)}>Select all {seen.length}</button> - <button type="button" onClick={() => all(false)}>Clear</button>
              <span>Displaying {seen.length}</span>
            </div>
            <div className="crp-find">
              <input value={find} onChange={(e) => setFind(e.target.value)} autoFocus />
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            </div>
            <div className="crp-list">
              {seen.map((v) => (
                <label className="crp-opt" key={v.k}>
                  <input type="checkbox" checked={!un.has(v.k)} onChange={() => flip(v.k)} />
                  <span>{v.k === BLANK ? <i>{BLANK}</i> : v.k}</span><b>{v.n}</b>
                </label>
              ))}
              {!seen.length ? <div className="crp-none">Nothing matches.</div> : null}
            </div>
          </div>
          <div className="crp-foot">
            <button type="button" className="btn btn-ghost btn-sm" onClick={p.onClose}>Cancel</button>
            <button type="button" className="btn btn-dark btn-sm" disabled={none} onClick={() => p.onApply(un)}>OK</button>
          </div>
        </>
      ) : null}
    </div>
  );
}
