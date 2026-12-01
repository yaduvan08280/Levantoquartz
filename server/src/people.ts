/**
 * One list of people for every app.
 *
 * The production side (forms, dashboard, admin panel) keeps its users on the
 * "App Users" tab; Domestic Marketing keeps its own "Users" tab with its own
 * roles. Both stay where their app reads them. What makes them one list is
 * the username, and a marketing account being LINKED to the person of the
 * same username:
 *
 *   linked      the person signs in everywhere with their one password (the
 *               production one), and moves between the apps without signing
 *               in again. The marketing account has no password of its own.
 *   not linked  a marketing-only account with its own password, as before.
 *
 * Linking is always an administrator's act in the admin panel — never
 * inferred from two accounts happening to share a username — because a linked
 * account is trusted to open the production side.
 */
import { marketing, rt, wb, commit } from './app.js';

export const LINK_MARK = 'linked';

export interface MktUser {
  id: string; username: string; name: string; role: string; mobile: string; areas: string;
  active: boolean; linked: boolean;
}

/**
 * Imported, and with at least one account. Without one the app's own first
 * run would create an administrator with a published default password —
 * which must never happen on a public address.
 */
export function marketingReady(): boolean {
  if (!marketing.installed || wb.tabsOf(marketing.id).length === 0) return false;
  try { return Number(marketing.evalIn("load_('users').length")) > 0; } catch { return false; }
}

export function mktRoles(): Record<string, string> {
  if (!marketing.installed) return {};
  return marketing.evalIn('DEF.roles') || {};
}

export function mktUsers(): MktUser[] {
  if (!marketingReady()) return [];
  return marketing.evalIn(`load_('users').map(function (u) {
    return { id: u.id, username: String(u.username || ''), name: String(u.name || ''), role: String(u.role || ''),
      mobile: String(u.mobile || ''), areas: String(u.areas || ''), active: !!u.active, linked: u.salt === ${JSON.stringify(LINK_MARK)} };
  })`);
}

export function mktUser(username: string): MktUser | null {
  const u = String(username || '').trim().toLowerCase();
  return mktUsers().find((x) => x.username.toLowerCase() === u) || null;
}

export interface MktChange {
  username: string; name?: string; role?: string; mobile?: string; areas?: string; active?: boolean;
  /** Give the account this password of its own (marketing-only accounts). */
  password?: string;
  /** Tie the account to the production user of the same username. */
  link?: boolean;
}

/** Create or change a marketing account. Runs inside the marketing app's own save path. */
export async function mktSave(c: MktChange): Promise<MktUser> {
  if (!marketingReady()) throw new Error('Domestic Marketing has no data yet. Import its workbook first.');
  await commit(() => marketing.evalIn(`(function (c) {
    return withLock_(function () {
      var uname = String(c.username || '').toLowerCase().trim();
      var u = userByName_(uname);
      if (!u) {
        need_(/^[a-z0-9._-]{2,}$/.test(uname), 'Username: letters, numbers, . _ - only.');
        need_(DEF.roles[c.role], 'Pick a role for Marketing.');
        u = newUserObj_(uname, str_(c.name || uname, 60), c.role, c.password || Utilities.getUuid(), c.mobile);
        u.mustChange = false;
        if (!c.password && !c.link) throw new Error('A marketing-only account needs a password.');
      }
      if (c.name !== undefined && str_(c.name)) u.name = str_(c.name, 60);
      if (c.role !== undefined) { need_(DEF.roles[c.role], 'Pick a role for Marketing.'); u.role = c.role; }
      if (c.mobile !== undefined) u.mobile = str_(c.mobile, 20);
      if (c.areas !== undefined) u.areas = str_(c.areas, 300);
      if (c.active !== undefined) u.active = !!c.active;
      if (c.link) {
        /* No password of its own from here on: the hash is random, the salt says why. */
        u.salt = ${JSON.stringify(LINK_MARK)};
        u.passHash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid(), Utilities.Charset.UTF_8));
        u.mustChange = false;
      } else if (c.password) {
        need_(String(c.password).length >= 6, 'A password needs at least 6 characters.');
        u.salt = Utilities.getUuid().slice(0, 12); u.passHash = hash_(c.password, u.salt); u.mustChange = false;
      }
      save_('users', [u]);
      log_('ADMIN', u.id, { id: 'panel', name: 'Admin panel' }, 'User saved from the admin panel: ' + u.username + ' (' + u.role + (u.active ? '' : ', inactive') + ')');
      return true;
    });
  })(${JSON.stringify(c)})`));
  return mktUser(c.username)!;
}

/**
 * A linked person's password, role or access changed: every marketing
 * sign-in they hold stops working (each is tied to the account's hash, which
 * for a linked account is random and can simply be drawn again).
 */
export async function mktSignOut(username: string): Promise<void> {
  const u = mktUser(username);
  if (u && u.linked) await mktSave({ username: u.username, link: true });
}

/** A marketing sign-in for a linked person, without a password (they proved who they are elsewhere). */
export function mktTokenFor(username: string): string | null {
  const u = mktUser(username);
  if (!u || !u.active || !u.linked || !prodActive(u.username)) return null;
  return marketing.evalIn(`makeToken_(userByName_(${JSON.stringify(u.username)}))`);
}

/** Who a marketing sign-in belongs to, if it is valid. */
export function mktWho(token: string): MktUser | null {
  if (!marketingReady() || !token) return null;
  try {
    const name: string = marketing.evalIn(`auth_(${JSON.stringify(String(token))}).username`);
    return mktUser(name);
  } catch { return null; }
}

/** Does this password belong to this production user? */
export function prodPasswordOk(username: string, password: string): boolean {
  const u: any = rt.call('fFindUser_', [username]);
  return !!u && u.active && !!u.hash && rt.call('fHash_', [String(password || '')]) === u.hash;
}

export function prodActive(username: string): boolean {
  const u: any = rt.call('fFindUser_', [username]);
  return !!u && u.active;
}
