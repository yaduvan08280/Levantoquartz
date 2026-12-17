/**
 * Scanner stations and scanning sessions.
 *
 * A STATION is a phone or handheld in scanner mode, under a name ("Scanner 1").
 * It does nothing until a supervisor starts a SESSION on it: a dispatch load,
 * a batch going to repolish, or a stock check. Every scan goes to the server,
 * is checked there against the tabs, and appears on the supervisor's screen;
 * the station only shows green or red. Done saves the session; Cancel throws
 * it away. The session lives here, on the server, so a supervisor's phone
 * that closes, sleeps or changes takes nothing with it — and it is written to
 * the settings store on every change, so an update or a restart of the server
 * in the middle of a load loses nothing either.
 *
 * This file knows nothing about HTTP or about how a finished session is
 * saved; routes/slabs.ts supplies both. That keeps every rule testable.
 */
import { SlabIndex, statusOf, slabKey, type SlabInfo } from './model.js';
import { inSet, current, type StockSetup } from './stock.js';
export type { StockSetup } from './stock.js';
import { check as reserveCheck, holder, sameRef, type Reservation } from './reserve.js';

export type Kind = 'dispatch' | 'repolish' | 'stock';
export type Via = 'scanner' | 'camera' | 'list' | 'typed' | 'assigned';
export const KIND_KEY: Record<Kind, string> = { dispatch: 'dispatchScan', repolish: 'repolishIn', stock: 'stockCheck' };
export const KIND_WORDS: Record<Kind, string> = { dispatch: 'Dispatch', repolish: 'Repolish In', stock: 'Stock check' };

export interface Scan {
  slab: string; at: number; station: string; via: Via;
  /** The grade it will be saved with (dispatch), and the grade it had when scanned. */
  grade: string; wasGrade: string;
  design: string; size: string; thickness: string;
  /** Stock check: how the scan counted. */
  result?: 'matched' | 'extra' | 'repolish' | 'older';
  why?: string;
}

export interface Session {
  id: string; kind: Kind; state: 'active';
  stations: string[];
  startedBy: string; startedAt: number;
  /** Dispatch: what the load is for. Kept apart so a list can replace typing later. */
  refType: 'container' | 'domestic' | '';
  ref: string;
  stock?: StockSetup;
  scans: Scan[];
}

/** What a station is told about a scan. `colour` drives the screen and the beep. */
export interface ScanReply {
  colour: 'green' | 'red' | 'idle';
  code: 'ok' | 'waiting' | 'empty' | 'twice' | 'elsewhere' | 'unknown' | 'dispatched' | 'repolish' | 'ungraded' | 'extra' | 'reserved' | 'notreserved' | 'full';
  message: string;
  /** What to scan instead, when a reservation refused this one. */
  hint?: string;
  slab: string;
  grade?: string; design?: string; size?: string; thickness?: string;
  count?: number;
}

export interface Store {
  get(scope: string, key: string): string | null;
  set(scope: string, key: string, value: string): void;
  del(scope: string, key: string): void;
  all(scope: string): Record<string, string>;
}

export interface Deps {
  store: Store;
  slabs: () => SlabIndex;
  now: () => number;
  dispatchGrades: () => string[];
  /** Changes whenever the store was replaced underneath (a restore, a reload). */
  epoch: () => number;
  /** Open reservations (reserve.ts). Absent = none. */
  reservations?: () => Reservation[];
}

interface Station { name: string; device: string; user: string; seen: number }

const S_SCOPE = 'slabsess', I_SCOPE = 'slabscan';
const STATION_AWAY_MS = 20000;
const key = (name: string) => String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();

export class Refusal extends Error {}

export class Sessions {
  private sessions = new Map<string, Session>();
  private stations = new Map<string, Station>();
  private loadedFor = -1;
  private tick = 1;
  private waiters: (() => void)[] = [];
  private seq = 0;

  constructor(private d: Deps) {}

  /* ------------------------------------------------------- storage -- */
  private sync(): void {
    const e = this.d.epoch();
    if (e === this.loadedFor) return;
    this.loadedFor = e;
    this.sessions.clear();
    const heads = this.d.store.all(S_SCOPE);
    for (const id of Object.keys(heads)) {
      try { const s = JSON.parse(heads[id]) as Session; s.scans = []; if (s && s.id && s.state === 'active') this.sessions.set(s.id, s); } catch { /* unreadable: left alone */ }
    }
    const items = this.d.store.all(I_SCOPE);
    for (const k of Object.keys(items)) {
      const s = this.sessions.get(k.slice(0, k.indexOf('|')));
      if (!s) { this.d.store.del(I_SCOPE, k); continue; }      // a scan whose session is gone
      try { s.scans.push(JSON.parse(items[k]) as Scan); } catch { /* skip */ }
    }
    for (const s of this.sessions.values()) s.scans.sort((a, b) => a.at - b.at);
    this.changed();
  }
  private saveHead(s: Session): void {
    const { scans: _scans, ...head } = s;
    this.d.store.set(S_SCOPE, s.id, JSON.stringify(head));
  }
  private saveScan(s: Session, scan: Scan): void { this.d.store.set(I_SCOPE, s.id + '|' + scan.slab, JSON.stringify(scan)); }
  private drop(s: Session): void {
    for (const scan of s.scans) this.d.store.del(I_SCOPE, s.id + '|' + scan.slab);
    this.d.store.del(S_SCOPE, s.id);
    this.sessions.delete(s.id);
  }

  /* --------------------------------------------------- live updates -- */
  get version(): number { return this.tick; }
  private changed(): void {
    this.tick++;
    const w = this.waiters; this.waiters = [];
    w.forEach((f) => f());
  }
  /** Something outside the sessions changed that waiting screens show (a slab's state). */
  poke(): void { this.changed(); }
  /** Resolves when something changes after `since`, or after `ms`. */
  wait(since: number, ms: number): Promise<void> {
    if (since !== this.tick) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
      const t = setTimeout(finish, ms);
      this.waiters.push(finish);
    });
  }

  /* -------------------------------------------------------- stations -- */
  /** A device says "I am Scanner 1". Refused while another device is using that name. */
  hello(name: string, device: string, user: string): Station {
    this.sync();
    const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!clean) throw new Refusal('Give this scanner a name, for example Scanner 1.');
    if (!device) throw new Refusal('This device has no id.');
    const k = key(clean), now = this.d.now();
    const cur = this.stations.get(k);
    if (cur && cur.device !== device && now - cur.seen < STATION_AWAY_MS) {
      throw new Refusal('"' + cur.name + '" is in use on another device right now. Choose another name, or close it there first.');
    }
    const fresh = !cur || cur.device !== device || now - cur.seen >= STATION_AWAY_MS;
    const st: Station = { name: cur && cur.device === device ? cur.name : clean, device, user, seen: now };
    this.stations.set(k, st);
    if (fresh) this.changed();                       // supervisors see it appear
    return st;
  }
  bye(name: string, device: string): void {
    const cur = this.stations.get(key(name));
    if (cur && cur.device === device) { this.stations.delete(key(name)); this.changed(); }
  }
  /** Stations heard from in the last few seconds, and what each is doing. */
  online(): { name: string; user: string; busy: null | { id: string; kind: Kind; ref: string } }[] {
    this.sync();
    const now = this.d.now();
    const out: { name: string; user: string; busy: null | { id: string; kind: Kind; ref: string } }[] = [];
    for (const st of this.stations.values()) {
      if (now - st.seen >= STATION_AWAY_MS) continue;
      const s = this.forStation(st.name);
      out.push({ name: st.name, user: st.user, busy: s ? { id: s.id, kind: s.kind, ref: s.ref } : null });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  private isOnline(name: string): boolean {
    const st = this.stations.get(key(name));
    return !!st && this.d.now() - st.seen < STATION_AWAY_MS;
  }
  forStation(name: string): Session | null {
    this.sync();
    const k = key(name);
    for (const s of this.sessions.values()) if (s.stations.some((x) => key(x) === k)) return s;
    return null;
  }

  /* -------------------------------------------------------- sessions -- */
  list(kind?: Kind): Session[] {
    this.sync();
    return Array.from(this.sessions.values()).filter((s) => !kind || s.kind === kind).sort((a, b) => a.startedAt - b.startedAt);
  }
  get(id: string): Session | null { this.sync(); return this.sessions.get(String(id)) || null; }
  private need(id: string, kind?: Kind): Session {
    const s = this.get(id);
    if (!s || (kind && s.kind !== kind)) throw new Refusal('That session is no longer open. It was finished or cancelled.');
    return s;
  }

  start(o: { kind: Kind; stations: string[]; by: string; refType?: string; ref?: string; stock?: StockSetup }): Session {
    this.sync();
    const names = Array.from(new Set((o.stations || []).map((n) => String(n || '').replace(/\s+/g, ' ').trim()).filter(Boolean)));
    let refType: Session['refType'] = '', ref = '';
    if (o.kind === 'dispatch') {
      refType = o.refType === 'domestic' ? 'domestic' : 'container';
      ref = String(o.ref || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!ref) throw new Refusal(refType === 'container' ? 'Type the container number.' : 'Type the order ID.');
      if (refType === 'container') ref = ref.toUpperCase();
      for (const s of this.sessions.values()) {
        if (s.kind === 'dispatch' && s.refType === refType && s.ref.toUpperCase() === ref.toUpperCase()) {
          throw new Refusal('There is already an open session for ' + ref + ' on ' + (s.stations.join(', ') || 'no scanner') + '. Open that one instead.');
        }
      }
    }
    /* A list-only repolish batch needs no scanner; everything else does. */
    if (!names.length && o.kind !== 'repolish') throw new Refusal('Choose a scanner station.');
    for (const n of names) {
      if (!this.isOnline(n)) throw new Refusal('"' + n + '" is not waiting any more. Open Scanner station on that device, then choose it again.');
      const busy = this.forStation(n);
      if (busy) throw new Refusal('"' + n + '" is already scanning for another session' + (busy.ref ? ' (' + busy.ref + ')' : '') + '.');
    }
    const now = this.d.now();
    const id = this.newId(o.kind, now);
    const s: Session = { id, kind: o.kind, state: 'active', stations: names.map((n) => this.stations.get(key(n))!.name), startedBy: o.by, startedAt: now, refType, ref, scans: [] };
    if (o.kind === 'stock') s.stock = o.stock || { mode: 'open' };
    this.sessions.set(id, s);
    this.saveHead(s);
    this.changed();
    return s;
  }
  private newId(kind: Kind, now: number): string {
    const d = new Date(now), p = (n: number) => (n < 10 ? '0' : '') + n;
    const stamp = String(d.getFullYear()).slice(2) + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
    const prefix = kind === 'dispatch' ? 'D' : kind === 'repolish' ? 'R' : 'S';
    let id = prefix + stamp;
    while (this.sessions.has(id) || this.d.store.get(S_SCOPE, id) !== null || id === this.lastId) id = prefix + stamp + '-' + (++this.seq);
    this.lastId = id;
    return id;
  }
  private lastId = '';

  /** Add or take away a station while the session runs (a second scanner on a stock check). */
  setStations(id: string, stations: string[]): Session {
    const s = this.need(id);
    const names = Array.from(new Set(stations.map((n) => String(n || '').trim()).filter(Boolean)));
    for (const n of names) {
      if (s.stations.some((x) => key(x) === key(n))) continue;
      if (!this.isOnline(n)) throw new Refusal('"' + n + '" is not waiting. Open Scanner station on that device first.');
      if (this.forStation(n)) throw new Refusal('"' + n + '" is already scanning for another session.');
    }
    if (!names.length && s.kind !== 'repolish') throw new Refusal('A session needs at least one scanner.');
    s.stations = names.map((n) => (this.stations.get(key(n)) || { name: n }).name);
    this.saveHead(s);
    this.changed();
    return s;
  }

  /* ----------------------------------------------------------- scans -- */
  private facts(info: SlabInfo | null) {
    return { design: info ? info.design : '', size: info ? info.size : '', thickness: info ? info.thickness : '' };
  }

  /** Is this slab in another open session of the same kind? */
  private elsewhere(s: Session, slab: string): Session | null {
    for (const o of this.sessions.values()) {
      if (o !== s && o.kind === s.kind && o.scans.some((x) => x.slab === slab)) return o;
    }
    return null;
  }

  /**
   * Why this slab cannot go into this session, or null if it can.
   * The same check serves a scan and a pick from a list.
   */
  /** The reservation that governs this dispatch session, if its container or order has one. */
  reservationOf(s: Session): Reservation | null {
    if (s.kind !== 'dispatch' || !this.d.reservations) return null;
    return this.d.reservations().find((r) => sameRef(r, s)) || null;
  }

  private refuse(s: Session, slab: string, info: SlabInfo | null): { code: ScanReply['code']; message: string; hint?: string } | null {
    if (s.scans.some((x) => x.slab === slab)) return { code: 'twice', message: 'Already scanned in this session' };
    if (s.kind === 'stock') return null;             // a stock check takes anything and says what it is
    const other = this.elsewhere(s, slab);
    if (other) return { code: 'elsewhere', message: 'Already scanned in the other session' + (other.ref ? ' (' + other.ref + ')' : '') };
    const st = statusOf(info);
    if (st === 'unknown') return { code: 'unknown', message: 'Unknown number' };
    if (st === 'dispatched') return { code: 'dispatched', message: 'Already dispatched' + (info!.dispatched!.ref ? ' in ' + info!.dispatched!.ref : '') };
    if (st === 'repolish') return { code: 'repolish', message: 'In repolish' };
    if (st === 'ungraded') return { code: 'ungraded', message: 'Not graded' };
    /* Reservations. A slab reserved by number belongs to that load alone. */
    const all = this.d.reservations ? this.d.reservations() : [];
    const held = holder(all, slab);
    const mine = this.reservationOf(s);
    if (held && (!mine || held.id !== mine.id)) return { code: 'reserved', message: 'Reserved for ' + held.ref };
    if (mine) {
      const no = reserveCheck(mine, info!, s.scans);
      if (no) return no;
    }
    return null;
  }

  /** A scan from a station. Never throws for a bad scan: the answer says what happened. */
  scan(stationName: string, device: string, raw: string, via: Via = 'scanner'): ScanReply {
    this.sync();
    const st = this.stations.get(key(stationName));
    if (!st || st.device !== device) return { colour: 'idle', code: 'waiting', message: 'This scanner is not registered. Set its name again.', slab: '' };
    st.seen = this.d.now();
    const s = this.forStation(st.name);
    const slab = slabKey(raw);
    if (!s) return { colour: 'idle', code: 'waiting', message: 'Waiting for supervisor', slab };
    if (!slab) return { colour: 'red', code: 'empty', message: 'Nothing was read', slab: '' };
    return this.take(s, slab, st.name, via);
  }

  /** The supervisor adds a slab by hand (picked from a list, or typed). */
  addByHand(id: string, raw: string, via: Via = 'list'): ScanReply {
    const s = this.need(id);
    const slab = slabKey(raw);
    if (!slab) throw new Refusal('Choose a slab number.');
    return this.take(s, slab, '', via);
  }

  private take(s: Session, slab: string, station: string, via: Via): ScanReply {
    const info = this.d.slabs().get(slab);
    const no = this.refuse(s, slab, info);
    const facts = this.facts(info);
    if (no) return { colour: 'red', code: no.code, message: no.message, hint: no.hint, slab, grade: info ? info.grade : '', ...facts };
    const was = info ? info.grade : '';
    const scan: Scan = { slab, at: this.d.now(), station, via, grade: was, wasGrade: was, ...facts };
    let message = 'OK';
    if (s.kind === 'dispatch' && this.d.dispatchGrades().indexOf(was) === -1) {
      /* Sample, C#: never dispatched under that name. The supervisor chooses. */
      scan.grade = '';
      message = 'OK — grade ' + was + ' cannot be dispatched as it is; the supervisor will choose one';
    }
    if (s.kind === 'stock') {
      const c = this.classify(s, info);
      scan.result = c.result; scan.why = c.why;
      if (c.result === 'extra') {
        s.scans.push(scan); this.saveScan(s, scan); this.changed();
        return { colour: 'red', code: 'extra', message: c.why, slab, grade: was, ...facts, count: s.scans.length };
      }
      if (c.result === 'repolish') message = 'In repolish — counted separately';
      if (c.result === 'older') message = 'Older stock — listed separately';
    }
    s.scans.push(scan);
    this.saveScan(s, scan);
    this.changed();
    return { colour: 'green', code: 'ok', message, slab, grade: scan.grade || was, ...facts, count: s.scans.length };
  }

  /** Stock check: what a scanned slab is. Filled in fully in stock.ts terms by the caller's setup. */
  classify(s: Session, info: SlabInfo | null): { result: 'matched' | 'extra' | 'repolish' | 'older'; why: string } {
    const st = statusOf(info);
    if (st === 'unknown') return { result: 'extra', why: 'Unknown number' };
    if (st === 'dispatched') return { result: 'extra', why: 'Recorded as dispatched' + (info!.dispatched!.ref ? ' in ' + info!.dispatched!.ref : '') };
    if (st === 'ungraded') return { result: 'extra', why: 'Never graded' };
    if (st === 'repolish') return { result: 'repolish', why: 'In repolish' };
    const set = s.stock && s.stock.mode === 'set' ? s.stock.set : null;
    if (!inSet(info!, set)) {
      return { result: 'extra', why: 'Not in this set (' + [info!.design, info!.size, info!.grade].filter(Boolean).join(', ') + ')' };
    }
    if (!current(info!, s.stock && s.stock.from)) return { result: 'older', why: 'Older stock (graded before the stock start date)' };
    return { result: 'matched', why: '' };
  }

  /**
   * Stock check of one set: a slab that is there but has no label is given
   * one of the set's numbers that nobody has scanned. It counts as found.
   */
  assign(id: string, slabRaw: string): Scan {
    const s = this.need(id, 'stock');
    const set = s.stock && s.stock.mode === 'set' ? s.stock.set : null;
    if (!set) throw new Refusal('A number can be assigned only in a check of one set.');
    const slab = slabKey(slabRaw);
    const info = this.d.slabs().get(slab);
    if (!info || statusOf(info) !== 'stock' || !inSet(info, set) || !current(info, s.stock!.from)) throw new Refusal(slab + ' is not one of this set\'s numbers in stock.');
    if (s.scans.some((x) => x.slab === slab)) throw new Refusal(slab + ' has already been scanned in this check.');
    const scan: Scan = { slab, at: this.d.now(), station: '', via: 'assigned', grade: info.grade, wasGrade: info.grade, ...this.facts(info), result: 'matched', why: 'Assigned in stock check' };
    s.scans.push(scan);
    this.saveScan(s, scan);
    this.changed();
    return scan;
  }

  remove(id: string, slabRaw: string): Session {
    const s = this.need(id);
    const slab = slabKey(slabRaw);
    const i = s.scans.findIndex((x) => x.slab === slab);
    if (i === -1) throw new Refusal(slab + ' is not in this session.');
    s.scans.splice(i, 1);
    this.d.store.del(I_SCOPE, s.id + '|' + slab);
    this.changed();
    return s;
  }

  setGrade(id: string, slabRaw: string, grade: string): Session {
    const s = this.need(id, 'dispatch');
    const slab = slabKey(slabRaw);
    const scan = s.scans.find((x) => x.slab === slab);
    if (!scan) throw new Refusal(slab + ' is not in this session.');
    if (this.d.dispatchGrades().indexOf(grade) === -1) throw new Refusal('"' + grade + '" is not a grade a slab can be dispatched with.');
    if (this.reservationOf(s)) throw new Refusal('This load is reserved. Its grades are fixed by the reservation and cannot be changed here.');
    scan.grade = grade;
    this.saveScan(s, scan);
    this.changed();
    return s;
  }

  /**
   * What stops this session being saved right now, in words; empty when it can be.
   * Checked again at Done against the tabs as they are at that moment.
   */
  blockers(id: string): string[] {
    const s = this.need(id);
    const out: string[] = [];
    if (!s.scans.length) out.push('Nothing has been scanned. Use Cancel to close an empty session.');
    if (s.kind === 'dispatch') {
      const none = s.scans.filter((x) => !x.grade).map((x) => x.slab);
      if (none.length) out.push((none.length === 1 ? '1 slab has' : none.length + ' slabs have') + ' no dispatch grade yet: ' + shortList(none) + '.');
    }
    if (s.kind !== 'stock') {
      /* Something may have happened to a slab since it was scanned: dispatched
         from the manual form, or sent to repolish in another session. */
      const ix = this.d.slabs();
      const gone = s.scans.filter((x) => statusOf(ix.get(x.slab)) !== 'stock');
      if (gone.length) {
        out.push(gone.map((x) => x.slab + ' is now ' + STATUS_NOW[statusOf(ix.get(x.slab))]).join('; ') +
          '. Remove ' + (gone.length === 1 ? 'it' : 'them') + ' from the list first.');
      }
    }
    return out;
  }

  /** Close a session: it is gone from here. The caller has saved it (Done) or not (Cancel). */
  close(id: string): Session {
    const s = this.need(id);
    this.drop(s);
    this.changed();
    return s;
  }
}

const STATUS_NOW: Record<string, string> = { dispatched: 'already dispatched', repolish: 'in repolish', ungraded: 'not graded', unknown: 'an unknown number', stock: 'in stock' };

export function shortList(a: string[]): string {
  return a.length <= 4 ? a.join(', ') : a.slice(0, 3).join(', ') + ' and ' + (a.length - 3) + ' more';
}
