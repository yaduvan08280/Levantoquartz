/**
 * One list of people for every app.
 *
 * The production side (forms, dashboard, admin panel) keeps its users on the
 * "App Users" tab. The apps that came with their own accounts — Domestic
 * Marketing and Container Tracker — each keep a "Users" tab of their own,
 * with their own roles. All stay where their app reads them. What makes them
 * one list is the username, and such an account being LINKED to the person
 * of the same username:
 *
 *   linked      the person signs in everywhere with their one password (the
 *               production one), and moves between the apps without signing
 *               in again. The account has no password of its own.
 *   not linked  an account for that one app only, with its own password.
 *
 * Linking is always an administrator's act in the admin panel — never
 * inferred from two accounts happening to share a username — because a linked
 * account is trusted to open the production side.
 */
import { marketing, tracker, rt, wb, commit } from './app.js';
import type { AppRuntime } from './gas/appRuntime.js';
import { passwordOk } from './passwords.js';

export const LINK_MARK = 'linked';

export interface SideUser {
  id: string; username: string; name: string; role: string; mobile: string;
  active: boolean; linked: boolean;
  /** Marketing: the areas they cover. */
  areas: string;
  /** Container Tracker: the steps they are responsible for. */
  steps: string[];
}
export type MktUser = SideUser;

export interface SideChange {
  username: string; name?: string; role?: string; mobile?: string; active?: boolean;
  areas?: string; steps?: string[];
  /** Give the account this password of its own (accounts for that app only). */
  password?: string;
  /** Tie the account to the production user of the same username. */
  link?: boolean;
  /** With link: end every sign-in the person holds in this app. */
  rotate?: boolean;
}
export type MktChange = SideChange;

/* How each app names the same few things in its own code. */
interface Dialect {
  /** Expression giving the array of user objects. */
  list: string;
  /** Statements run before a save (dropping the app's own cached copy). */
  fresh: string;
  /** Expression creating a new user object from c (the change) and uname. */
  create: string;
  /** Statements applying the app's own extra fields from c to u. */
  extra: string;
  /** Statement storing u. */
  store: string;
  /** Statement writing the app's own log line; `text` is in scope. */
  log: string;
  /** Expression giving [[stepKey, label], ...], or '[]'. */
  steps: string;
}

const DIALECT: Record<string, Dialect> = {
  marketing: {
    list: "load_('users')",
    fresh: '',
    create: "newUserObj_(uname, str_(c.name || uname, 60), c.role, c.password || Utilities.getUuid(), c.mobile)",
    extra: "if (c.areas !== undefined) u.areas = str_(c.areas, 300);",
    store: "save_('users', [u]);",
    log: "log_('ADMIN', u.id, { id: 'panel', name: 'Admin panel' }, text);",
    steps: '[]'
  },
  tracker: {
    list: 'loadUsers_()',
    fresh: '_users = null;',
    create: "newUserObj_(uname, String(c.name || uname).trim().slice(0, 60), c.role, c.password || Utilities.getUuid(), [], c.mobile)",
    extra: `if (c.steps !== undefined) {
        var before = u.steps || [];
        u.steps = (c.steps || []).filter(function (s) { return DEF.stepKeys.indexOf(s) >= 0; });
        try { queueAssigned_(u, u.steps.filter(function (s) { return before.indexOf(s) < 0; })); } catch (e) {}
      }`,
    store: 'saveUser_(u);',
    log: "log_('ADMIN', null, { id: 'panel', name: 'Admin panel' }, text);",
    steps: 'DEF.stepKeys.map(function (k) { var n; try { n = stepName_(k); } catch (e) { n = k; } return [k, n || k]; })'
  }
};

/** One app's accounts, read and changed through that app's own code. */
export class Side {
  private d: Dialect;
  constructor(public rt: AppRuntime, public key: 'mkt' | 'trk', public label: string) {
    this.d = DIALECT[rt.id];
  }

  /**
   * Imported, and with at least one account. Without one the app's own first
   * run would create accounts with published default passwords — which must
   * never happen on a public address.
   */
  ready(): boolean {
    if (!this.rt.installed || wb.tabsOf(this.rt.id).length === 0) return false;
    try { return Number(this.rt.evalIn(this.d.list + '.length')) > 0; } catch { return false; }
  }

  roles(): Record<string, string> {
    if (!this.rt.installed) return {};
    return this.rt.evalIn('DEF.roles') || {};
  }

  /** The steps a person can be made responsible for: [key, label]. Empty for apps without steps. */
  steps(): [string, string][] {
    if (!this.ready()) return [];
    try { return this.rt.evalIn(this.d.steps) || []; } catch { return []; }
  }

  users(): SideUser[] {
    if (!this.ready()) return [];
    return this.rt.evalIn(`${this.d.list}.map(function (u) {
      return { id: u.id, username: String(u.username || ''), name: String(u.name || ''), role: String(u.role || ''),
        mobile: String(u.mobile || ''), areas: String(u.areas || ''), steps: Array.isArray(u.steps) ? u.steps.slice() : [],
        active: !!u.active, linked: u.salt === ${JSON.stringify(LINK_MARK)} };
    })`);
  }

  user(username: string): SideUser | null {
    const u = String(username || '').trim().toLowerCase();
    return this.users().find((x) => x.username.toLowerCase() === u) || null;
  }

  /** Create or change an account. Runs inside the app's own save path. */
  async save(c: SideChange): Promise<SideUser> {
    if (!this.ready()) throw new Error(this.label + ' has no data yet. Import its workbook first.');
    const d = this.d, label = this.label;
    await commit(() => this.rt.evalIn(`(function (c) {
      return withLock_(function () {
        ${d.fresh}
        var uname = String(c.username || '').toLowerCase().trim();
        var u = userByName_(uname);
        if (!u) {
          need_(/^[a-z0-9._-]{2,}$/.test(uname), 'Username: letters, numbers, . _ - only.');
          need_(DEF.roles[c.role], 'Pick a role for ${label}.');
          if (!c.password && !c.link) throw new Error('An account for ${label} only needs a password.');
          u = ${d.create};
          u.mustChange = false;
        }
        if (c.name !== undefined && String(c.name).trim()) u.name = String(c.name).trim().slice(0, 60);
        if (c.role !== undefined) { need_(DEF.roles[c.role], 'Pick a role for ${label}.'); u.role = c.role; }
        if (c.mobile !== undefined) u.mobile = String(c.mobile).trim().slice(0, 20);
        ${d.extra}
        if (c.active !== undefined) u.active = !!c.active;
        if (c.link && u.salt === ${JSON.stringify(LINK_MARK)} && !c.rotate) {
          /* Already joined: an ordinary save must leave their sign-ins alone. */
        } else if (c.link) {
          /* No password of its own from here on: the hash is random, the salt says why. */
          u.salt = ${JSON.stringify(LINK_MARK)};
          u.passHash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Utilities.getUuid(), Utilities.Charset.UTF_8));
          u.mustChange = false;
        } else if (c.password) {
          need_(String(c.password).length >= 6, 'A password needs at least 6 characters.');
          u.salt = Utilities.getUuid().slice(0, 12); u.passHash = hash_(c.password, u.salt); u.mustChange = false;
        }
        ${d.store}
        var text = 'User saved from the admin panel: ' + u.username + ' (' + u.role + (u.active ? '' : ', inactive') + ')';
        ${d.log}
        return true;
      });
    })(${JSON.stringify(c)})`));
    return this.user(c.username)!;
  }

  /**
   * Give an account a different username. Everything the person has done is
   * recorded against the account itself (its id) and their name, not the
   * username, so their past work is untouched and they stay signed in; only
   * what they type to sign in changes.
   */
  async rename(from: string, to: string): Promise<SideUser> {
    if (!this.ready()) throw new Error(this.label + ' has no data yet.');
    const d = this.d;
    await commit(() => this.rt.evalIn(`(function (from, to) {
      return withLock_(function () {
        ${d.fresh}
        need_(/^[a-z0-9][a-z0-9._-]{1,39}$/.test(to), 'A username is 2–40 letters or digits (dots, dashes and underscores allowed), no spaces.');
        var u = userByName_(from);
        need_(u, 'No account called "' + from + '".');
        need_(!userByName_(to), 'There is already an account called "' + to + '".');
        u.username = to;
        ${d.store}
        var text = 'Username changed from the admin panel: ' + from + ' is now ' + to;
        ${d.log}
        return true;
      });
    })(${JSON.stringify(String(from).toLowerCase().trim())}, ${JSON.stringify(String(to).toLowerCase().trim())})`));
    return this.user(to)!;
  }

  /**
   * A linked person's password, role or access changed: every sign-in they
   * hold in this app stops working (each is tied to the account's hash, which
   * for a linked account is random and can simply be drawn again).
   */
  async signOut(username: string): Promise<void> {
    const u = this.user(username);
    if (u && u.linked) await this.save({ username: u.username, link: true, rotate: true });
  }

  /** A sign-in for a linked person, without a password (they proved who they are elsewhere). */
  tokenFor(username: string): string | null {
    const u = this.user(username);
    if (!u || !u.active || !u.linked || !prodActive(u.username)) return null;
    /* The app draws its signing secret the first time its own page is opened.
       Someone signing in through the shared page can get here before that has
       ever happened (a freshly imported workbook), and signing with no secret
       fails outright — so draw it now, exactly as the app's setup would. */
    this.rt.evalIn(`(function () { var P = PropertiesService.getScriptProperties();
      if (!P.getProperty('SECRET')) P.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid()); })()`);
    return this.rt.evalIn(`makeToken_(userByName_(${JSON.stringify(u.username)}))`);
  }

  /** Who a sign-in belongs to, if it is valid. */
  who(token: string): SideUser | null {
    if (!this.ready() || !token) return null;
    try {
      const name: string = this.rt.evalIn(`auth_(${JSON.stringify(String(token))}).username`);
      return this.user(name);
    } catch { return null; }
  }
}

export const mkt = new Side(marketing, 'mkt', 'Domestic Marketing');
export const trk = new Side(tracker, 'trk', 'Container Tracker');
/** Every app that keeps accounts of its own, in the order they are shown. */
export const SIDES: Side[] = [mkt, trk];

/* Marketing by its earlier names. */
export const marketingReady = () => mkt.ready();
export const mktRoles = () => mkt.roles();
export const mktUsers = () => mkt.users();
export const mktUser = (username: string) => mkt.user(username);
export const mktSave = (c: SideChange) => mkt.save(c);
export const mktSignOut = (username: string) => mkt.signOut(username);
export const mktTokenFor = (username: string) => mkt.tokenFor(username);
export const mktWho = (token: string) => mkt.who(token);

/** Does this password belong to this production user? */
export function prodPasswordOk(username: string, password: string): boolean {
  return passwordOk(username, String(password || ''));
}

export function prodActive(username: string): boolean {
  const u: any = rt.call('fFindUser_', [username]);
  return !!u && u.active;
}
