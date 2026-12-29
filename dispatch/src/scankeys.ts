/* Telling a handheld scanner from a person at the keys.

   A scanner is a keyboard: it "types" the code and presses Enter. On a cable
   or a USB dongle its keys arrive a few thousandths of a second apart, which
   nobody can type. Paired to a phone over Bluetooth the same scanner is much
   slower and uneven: tens of milliseconds a key, with the odd pause. So speed
   alone cannot be the test on a phone. There, what arrived must also have the
   shape of one of the app's own labels.

     any device   under 60 ms a key: a scan, whatever it says
     a phone      keys from a real keyboard, shaped like a label, under 250 ms
                  a key: a scan (the phone's own on-screen keyboard does not
                  send such keys)
                  keys that only show as text in the box with the cursor (some
                  phones pass a Bluetooth keyboard through the on-screen one),
                  shaped like a label, one key for each character, under
                  120 ms a key: a scan

   Keys more than PAUSE apart belong to different codes. A code ends with
   Enter or Tab, or when the keys stop for PAUSE (a scanner set to send no
   Enter).

   Nothing here touches the page: the same file serves the Store and the
   Dispatch apps (dispatch/src/scankeys.ts is a copy) and is tested by
   server/test/scankeys.test.ts. */

export interface ScanRules {
  /** The shortest code worth looking up. */
  min: number;
  /** The shape of this app's labels, tested on the cleaned code. */
  label: RegExp;
  /** How a code is written before it is looked up. */
  clean: (code: string) => string;
}
/** Keys that looked like a scanner's but were not taken, and why. */
export interface Miss { text: string; ms: number; why: 'slow' | 'shape' }
export interface Ended { code?: string; miss?: Miss }

export const PAUSE = 300;
const FAST = 60, PHONE_KEYS = 250, PHONE_TEXT = 120;

export class ScanKeys {
  private buf = '';            // characters from keys that say what they are
  private blind = 0;           // keys that do not (the phone hands the text to the box instead)
  private box = '';            // what was put into the box with the cursor meanwhile
  private base = '';           // ... up to the word still being composed
  private first = 0;
  private lastChar = 0;
  private last = -1e9;
  private done = -1e9;
  constructor(private rules: ScanRules, private phone: () => boolean) {}

  /** Every key that goes down. True when it starts a new code. */
  begins(now: number): boolean {
    const fresh = now - this.last > PAUSE;
    if (fresh) this.reset(now);
    this.last = now;
    return fresh;
  }
  /** A key with a character on it; '' for one that does not say which. */
  add(ch: string, now: number): void {
    if (ch) this.buf += ch; else this.blind++;
    this.lastChar = now;
  }
  /** Text put into the box with the cursor: 'add' as typed, 'compose' while a word is being put together, 'commit' when it is. */
  text(data: string, how: 'add' | 'compose' | 'commit'): void {
    if (how === 'compose') this.box = this.base + data;
    else { if (how === 'add') this.box += data; this.base = this.box; }
  }
  /** Enter or Tab right after a scan belongs to the scanner too. */
  justScanned(now: number): boolean { return now - this.done < 250; }

  /** The code is over: Enter, Tab, or the keys stopped. */
  end(now: number): Ended {
    let raw = this.buf, viaBox = false;
    const keys = this.buf.length + this.blind;
    /* One key for each character: a word that the on-screen keyboard completed or swiped in arrives all at once. */
    if (this.blind && this.box.length > raw.length && keys >= this.box.length) { raw = this.box; viaBox = true; }
    const ms = raw.length > 1 ? (this.lastChar - this.first) / (raw.length - 1) : 0;
    this.reset(now);
    this.last = -1e9;                                        // whatever comes next is a new code
    const code = this.rules.clean(raw);
    if (!code) return {};
    const phone = this.phone(), shaped = this.rules.label.test(code);
    const limit = shaped && phone ? (viaBox ? PHONE_TEXT : PHONE_KEYS) : FAST;
    if (code.length >= this.rules.min && ms < limit) { this.done = now; return { code }; }
    /* Worth a word to the person: on a phone, a whole label that came too slowly, or other letters that came faster than thumbs type. */
    if (phone && code.length >= 6 && /[A-Z]/i.test(code) && (shaped || ms < (viaBox ? 100 : 150))) {
      return { miss: { text: code.slice(0, 24), ms: Math.round(ms), why: shaped ? 'slow' : 'shape' } };
    }
    return {};
  }
  private reset(now: number): void { this.buf = ''; this.blind = 0; this.box = ''; this.base = ''; this.first = now; this.lastChar = now; }
}

/** What to tell the person about keys that were not taken. */
export function missText(m: Miss): string {
  return m.why === 'slow'
    ? 'The scanner sent its code too slowly to be told from typing (' + m.ms + ' ms a key). Set the scanner\'s sending speed to fast, or scan with the phone\'s camera.'
    : 'The scanner sent "' + m.text + '", which is not one of this app\'s labels. If characters are missing, set the scanner\'s sending speed one step slower.';
}
