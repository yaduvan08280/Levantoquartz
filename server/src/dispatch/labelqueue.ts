/**
 * Labels waiting for the label printer.
 *
 * Q.C. is filled on phones and the label printer hangs on a computer, so a
 * label is not printed where it is asked for: it is put in this queue, and
 * the page open on that computer (/label-station) takes it from here. With
 * that computer off nothing is lost: the labels wait and print when it is on.
 *
 * One computer prints at a time. It has a key of its own, not a person's
 * sign-in, which ends after twelve hours: a printer must not stop overnight.
 * The key can do nothing but take labels, and only while the account that set
 * the computer up still has the Labels screen.
 */
import { createHash, randomBytes } from 'node:crypto';
import { commit, rt, wb } from '../app.js';
import { screensOf } from './access.js';

export interface Job { id: string; slab: string; copies: number; by: string; at: number; printed: number }
interface Station { hash: string; by: string; at: number }

const QUEUE = 'labelqueue', STATION = 'labelstation', KEEP = 200, BATCH = 10;
const hash = (key: string) => createHash('sha256').update(key).digest('hex');

function all(): Job[] {
  const out: Job[] = [];
  for (const v of Object.values(wb.kvAll(QUEUE))) { try { out.push(JSON.parse(v)); } catch { /* not a job */ } }
  return out.sort((a, b) => a.at - b.at);
}
export const waiting = (): Job[] => all().filter((j) => !j.printed);

/* ------------------------------------------------------ the computer -- */
const station = (): Station | null => { try { return JSON.parse(wb.kvGet(STATION, 'current') || 'null'); } catch { return null; } };
let seen = 0;                                             // when it last asked; it asks again within WAIT
let per = 1;                                              // slabs it prints at a time: 3 on A4 paper, which waits for them
let page = '';                                            // which open page of it: with two windows, the later one prints
const bells = new Set<() => void>();
const ring = () => { for (const b of [...bells]) b(); };
export const WAIT = 20_000;

export function printer(): { set: boolean; on: boolean; by: string; at: number; per: number } {
  const s = station();
  return { set: !!s, on: !!s && Date.now() - seen < WAIT + 10_000, by: s ? s.by : '', at: s ? s.at : 0, per };
}
export async function setUp(username: string): Promise<string> {
  const key = randomBytes(24).toString('hex');
  await commit(() => wb.kvSet(STATION, 'current', JSON.stringify({ hash: hash(key), by: username, at: Date.now() })));
  seen = 0; page = ''; ring();                            // the computer before it finds out at once
  return key;
}
export async function turnOff(): Promise<void> {
  await commit(() => wb.kvDelete(STATION, 'current'));
  seen = 0; page = ''; ring();
}
/** Why this computer may not print, or ''. */
export function barred(key: string): string {
  const s = station();
  if (!key || !s || s.hash !== hash(key)) return 'This computer is not set as the label printer.';
  const u: any = rt.call('fFindUser_', [s.by]);
  if (!u || !u.active || screensOf(wb, u.username, u.role).indexOf('labels') === -1) return 'The account that set this computer up no longer has the Labels screen. Set it up again.';
  return '';
}

/* ---------------------------------------------------------- the queue -- */
let last = 0;
/** Put labels in the queue. The same `id` again (a phone's retry) adds nothing. */
export async function add(list: { id?: string; slab: string; copies?: number }[], by: string): Promise<void> {
  await commit(() => {
    for (const x of list) {
      const slab = String(x.slab || '').replace(/\s+/g, '').toUpperCase(), id = x.id || randomBytes(9).toString('hex');
      if (!/^[\x21-\x7e]{1,40}$/.test(slab)) throw new Error('A barcode cannot hold "' + slab + '".');
      if (wb.kvGet(QUEUE, id) !== null) continue;
      last = Math.max(Date.now(), last + 1);              // in the order they came, also within a millisecond
      wb.kvSet(QUEUE, id, JSON.stringify({ id, slab, copies: Math.max(1, Math.min(20, Number(x.copies) || 3)), by, at: last, printed: 0 }));
    }
  });
  ring();
}
export async function clear(): Promise<number> {
  const list = waiting();
  await commit(() => { for (const j of list) wb.kvDelete(QUEUE, j.id); });
  return list.length;
}

/**
 * The computer asks for work: what it has printed since, then the next labels.
 * With none waiting the answer is held back until some come (or WAIT passes),
 * so a label starts printing the moment the phone has saved. `held` is how many
 * it already knows of and is keeping until a sheet is full: only a different
 * number is news.
 */
export async function next(key: string, from: string, opened: boolean, done: string[], held: number, slabs: number, gone: (f: () => void) => void): Promise<{ jobs: Job[]; stop?: string }> {
  let no = barred(key);
  if (no) return { jobs: [], stop: no };
  if (opened || !page) page = from;
  if (opened) ring();
  const printed = done.map((id) => wb.kvGet(QUEUE, id)).filter((v): v is string => v !== null).map((v) => JSON.parse(v) as Job).filter((j) => !j.printed);
  if (printed.length) {
    await commit(() => {
      for (const j of printed) wb.kvSet(QUEUE, j.id, JSON.stringify({ ...j, printed: Date.now() }));
      const old = all().filter((j) => j.printed);
      for (const j of old.slice(0, Math.max(0, old.length - KEEP))) wb.kvDelete(QUEUE, j.id);
    });
  }
  const until = Date.now() + WAIT;
  let left = false;
  gone(() => { left = true; ring(); });
  for (;;) {
    if (left) return { jobs: [] };
    no = barred(key);
    if (no) return { jobs: [], stop: no };
    if (page !== from) return { jobs: [], stop: 'The label printer is open in another window. That one prints.' };
    seen = Date.now(); per = slabs;
    const jobs = waiting().slice(0, BATCH), ms = until - Date.now();
    if (jobs.length !== held || ms <= 0) return { jobs };
    await new Promise<void>((ok) => {
      const go = () => { clearTimeout(t); bells.delete(go); ok(); };
      const t = setTimeout(go, ms);
      bells.add(go);
    });
  }
}
