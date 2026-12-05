/**
 * How passwords are kept.
 *
 * The original app stored SHA-256(pepper + password): one fast hash, the same
 * for everyone with the same password. Anyone holding a copy of the data
 * could try billions of guesses a second against it.
 *
 * The app's own sign-in code is unchanged and still compares
 * fHash_(what it is given) with the "Password Hash" column. What changes is
 * what it is given: not the password, but a slow, per-person derivation of it
 * (scrypt with that person's own random salt). The column therefore holds
 * fHash_(scrypt(password, salt)), and a guess against stolen data costs a
 * full scrypt run, per person, per guess.
 *
 * Nobody has to do anything. An account still in the old form is converted
 * the first time its owner signs in with the right password.
 */
import crypto from 'node:crypto';
import { rt, wb, commit } from './app.js';

const SCOPE = 'pwsalt';
const name = (u: string) => String(u || '').trim().toLowerCase();

function derive(plain: string, salt: string): string {
  return 's1$' + crypto.scryptSync(String(plain), Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}
const legacyHash = (s: string) => rt.call('fHash_', [s]) as string;

/** What to hand the app's own sign-in in place of the typed password. */
function passFor(username: string, plain: string): string {
  const u: any = rt.call('fFindUser_', [username]);
  const salt = wb.kvGet(SCOPE, name(username));
  if (u && u.hash && salt) {
    const strong = derive(plain, salt);
    if (legacyHash(strong) === u.hash) return strong;
  }
  /* Not converted yet (or the column was replaced by an import or by hand):
     the password itself, as the app always took it. */
  return plain;
}

/** A new password for this person, in the strong form. Call inside a commit; returns the column value. */
export function strongHash(username: string, plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  wb.kvSet(SCOPE, name(username), salt);
  return legacyHash(derive(plain, salt));
}

/** Set someone's password (the strong form), clearing any typed-in one waiting on their row. */
export function setPassword(username: string, plain: string): void {
  const u: any = rt.call('fFindUser_', [username]);
  if (!u) throw new Error('No user named "' + username + '"');
  const t = wb.tab(String(rt.global('FORMS_CFG').USERS_TAB))!;
  t.set(u.row, 5, strongHash(u.username, plain));
  t.set(u.row, 4, '');
}

export function forgetPassword(username: string): void { wb.kvDelete(SCOPE, name(username)); }

/**
 * Before a sign-in: passwords an administrator typed into the sheet are
 * taken up (as the app does at every sign-in), then the typed password is
 * turned into what the app's check expects.
 */
export async function prepare(username: unknown, plain: unknown): Promise<string> {
  const p = String(plain === undefined || plain === null ? '' : plain);
  if (!p || p.length > 1000) return p;
  return commit(() => {
    if (rt.has('hashPendingFormsPasswords') && Number(rt.call('hashPendingFormsPasswords', [])) > 0) rt.cache.clearData();
    return passFor(String(username || ''), p);
  });
}

/** After a sign-in that succeeded on the old form: convert the account. */
export async function settle(username: unknown, plain: unknown, given: string): Promise<void> {
  const p = String(plain === undefined || plain === null ? '' : plain);
  if (!p || given !== p) return;                     // already strong
  await commit(() => {
    const u: any = rt.call('fFindUser_', [String(username || '')]);
    if (!u || !u.hash || legacyHash(p) !== u.hash) return;
    wb.tab(String(rt.global('FORMS_CFG').USERS_TAB))!.set(u.row, 5, strongHash(u.username, p));
    rt.cache.clearData();                            // the dashboard keeps its own copy of the hashes
  });
}

/** Does this password belong to this (active) person? No sign-in is made. */
export function passwordOk(username: string, plain: string): boolean {
  const u: any = rt.call('fFindUser_', [username]);
  if (!u || !u.active || !u.hash || !plain) return false;
  return legacyHash(passFor(username, String(plain))) === u.hash;
}
