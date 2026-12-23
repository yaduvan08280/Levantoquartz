/**
 * Connect once for all apps.
 *
 * A person's Telegram chat id is the same for every bot, so when they connect
 * Telegram in one app (forms app, Domestic Marketing or Container Tracker),
 * the same chat id is put on their accounts in the other apps, so those apps
 * can message them too. They still press Start once on each app's bot (a bot
 * may not write first); each app's own Telegram prompt offers that in one tap.
 *
 * Only between accounts an administrator has LINKED to the person (people.ts):
 * never because two usernames happen to match. Only into an account that has
 * no chat id, never over a different one. An account that was connected and
 * then disconnected (seen by comparing with the last pass) is not given that
 * same chat again, so someone who disconnects in one app stays disconnected
 * there; connecting a different Telegram account somewhere fills it again.
 *
 * Runs from the scheduler every 30 seconds; cheap when nothing changed.
 */
import { rt, wb, run, commit, apps } from '../app.js';

type Side = 'prod' | 'mkt' | 'trk';
interface Account { side: Side; username: string; chat: string; linked: boolean; name: string; active: boolean }
const SCOPE = 'telegram', SEEN = 'chats';
const EVERY_MS = 30_000;
let last = 0, busy = false;

function appOf(id: string) { return apps.find((a) => a.id === id && a.installed && wb.tabsOf(a.id).length > 0) || null; }

function accounts(): Account[] {
  const out: Account[] = [];
  const name = String((rt.global('FORMS_CFG') || {}).USERS_TAB || 'App Users');
  const t = wb.tab(name);
  if (t) {
    const head = (t.rows[0] || []).map((h) => String(h == null ? '' : h).trim());
    const c = head.indexOf('Telegram Chat ID') + 1;
    for (let r = 2; r <= t.rows.length; r++) {
      const u = String(t.get(r, 1) || '').trim().toLowerCase();
      if (u) out.push({ side: 'prod', username: u, chat: c ? String(t.get(r, c) || '').trim() : '', linked: true,
        name: String(t.get(r, 2) || '').trim() || u, active: String(t.get(r, 6) || '').trim().toUpperCase() !== 'NO' });
    }
  }
  const side = (id: string, s: Side, list: string, chat: string) => {
    const a = appOf(id);
    if (!a) return;
    try {
      const xs: any[] = a.evalIn(`${list}.map(function (u) { return { u: String(u.username || '').toLowerCase(), c: String(u.${chat} || ''), l: u.salt === 'linked', n: String(u.name || ''), a: !!u.active }; })`) || [];
      for (const x of xs) if (x.u) out.push({ side: s, username: x.u, chat: x.c.trim(), linked: !!x.l, name: x.n || x.u, active: !!x.a });
    } catch { /* that app is not readable right now */ }
  };
  side('marketing', 'mkt', "load_('users')", 'tgChat');
  side('tracker', 'trk', 'loadUsers_()', 'telegramChatId');
  return out;
}

async function give(a: Account, chat: string): Promise<void> {
  const U = JSON.stringify(a.username), C = JSON.stringify(chat);
  if (a.side === 'prod') {
    const u: any = rt.call('fFindUser_', [a.username]);
    if (u && !u.chatId) await run('fSetChatId_', [u.row, chat]);
    return;
  }
  const app = appOf(a.side === 'mkt' ? 'marketing' : 'tracker');
  if (!app) return;
  await commit(() => {
    if (a.side === 'mkt') app.evalIn(`(function (un, c) { var u = load_('users').filter(function (x) { return String(x.username).toLowerCase() === un; })[0];
      if (u && !u.tgChat) { u.tgChat = c; u.tgName = u.tgName || 'connected through another Slabworks app'; u.tgAt = Date.now(); save_('users', [u]); } })(${U}, ${C})`);
    else app.evalIn(`(function (un, c) { _users = null; var u = loadUsers_().filter(function (x) { return String(x.username).toLowerCase() === un; })[0];
      if (u && !u.telegramChatId) { u.telegramChatId = c; u.linkCode = ''; saveUser_(u); } })(${U}, ${C})`);
  });
}

/** One pass: copy new connections to the same person's linked accounts. */
export async function connectTick(log: { warn: (o: any, m: string) => void }): Promise<void> {
  if (busy || Date.now() - last < EVERY_MS) return;
  busy = true; last = Date.now();
  try {
    const now = accounts();
    let st: { seen: Record<string, string>; left: Record<string, string> } = { seen: {}, left: {} };
    try { st = { seen: {}, left: {}, ...JSON.parse(wb.kvGet(SCOPE, SEEN) || '{}') }; } catch { /* first pass */ }
    const key = (a: Account) => a.side + ':' + a.username;
    /* Disconnected since the last pass: remember which chat they left. */
    for (const a of now) if (!a.chat && st.seen[key(a)]) st.left[key(a)] = st.seen[key(a)];
    let changed = false;
    for (const b of now) {
      if (b.chat || !b.linked) continue;
      const from = now.find((a) => a !== b && a.username === b.username && a.linked && a.chat && a.chat !== st.left[key(b)]);
      if (!from) continue;
      try { await give(b, from.chat); b.chat = from.chat; changed = true; }
      catch (e: any) { log.warn({ to: key(b), err: String(e && e.message || e) }, 'telegram connect once'); }
    }
    const next = { seen: {} as Record<string, string>, left: {} as Record<string, string> };
    for (const a of (changed ? accounts() : now)) {
      next.seen[key(a)] = a.chat;
      if (!a.chat && st.left[key(a)]) next.left[key(a)] = st.left[key(a)];
    }
    if (JSON.stringify(next) !== JSON.stringify(st)) await commit(() => wb.kvSet(SCOPE, SEEN, JSON.stringify(next)));
  } catch (e: any) {
    log.warn({ err: String(e && e.message || e) }, 'telegram connect once');
  } finally { busy = false; }
}

/* ------------------------------------------------ the admin panel's view -- */
const APP_NAME: Record<Side, string> = { prod: 'Slabworks', mkt: 'Domestic Marketing', trk: 'Container Tracker' };

/**
 * Everyone connected to Telegram anywhere, one row per person: a production
 * user with the app accounts linked to them, or an app account of its own
 * (not linked, so it is a separate person even when the username matches).
 */
export function telegramPeople(): { id: string; username: string; name: string; apps: string[] }[] {
  const all = accounts();
  const rows = new Map<string, { id: string; username: string; name: string; apps: string[] }>();
  for (const a of all) {
    if (!a.chat) continue;
    const id = a.linked ? 'prod:' + a.username : a.side + ':' + a.username;
    const prod = all.find((x) => x.side === 'prod' && x.username === a.username);
    const row = rows.get(id) || { id, username: a.username, name: a.linked && prod ? prod.name : a.name, apps: [] };
    row.apps.push(APP_NAME[a.side]);
    rows.set(id, row);
  }
  return [...rows.values()].sort((x, y) => x.name.localeCompare(y.name));
}

/** Disconnect a row of telegramPeople(): every account in it. Connect-once will not refill them. */
export async function disconnectPerson(id: string): Promise<string[]> {
  const [side, username] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  const hit = accounts().filter((a) => a.chat && a.username === username && (side === 'prod' ? a.linked : a.side === side && !a.linked));
  if (!hit.length) throw new Error('That person is not connected to Telegram.');
  for (const a of hit) await clear(a);
  /* Recorded as left at once, so the next connect-once pass does not refill them. */
  let st: { seen: Record<string, string>; left: Record<string, string> } = { seen: {}, left: {} };
  try { st = { seen: {}, left: {}, ...JSON.parse(wb.kvGet(SCOPE, SEEN) || '{}') }; } catch { /* none yet */ }
  for (const a of hit) { st.left[a.side + ':' + a.username] = a.chat; st.seen[a.side + ':' + a.username] = ''; }
  await commit(() => wb.kvSet(SCOPE, SEEN, JSON.stringify(st)));
  return hit.map((a) => APP_NAME[a.side]);
}

async function clear(a: Account): Promise<void> {
  const U = JSON.stringify(a.username);
  if (a.side === 'prod') {
    const u: any = rt.call('fFindUser_', [a.username]);
    if (u) await run('fSetChatId_', [u.row, '']);
    return;
  }
  const app = appOf(a.side === 'mkt' ? 'marketing' : 'tracker');
  if (!app) return;
  await commit(() => {
    if (a.side === 'mkt') app.evalIn(`(function (un) { var u = load_('users').filter(function (x) { return String(x.username).toLowerCase() === un; })[0];
      if (u) { u.tgChat = ''; u.tgName = ''; u.tgAt = ''; save_('users', [u]); } })(${U})`);
    else app.evalIn(`(function (un) { _users = null; var u = loadUsers_().filter(function (x) { return String(x.username).toLowerCase() === un; })[0];
      if (u) { u.telegramChatId = ''; u.linkCode = ''; saveUser_(u); } })(${U})`);
  });
}
