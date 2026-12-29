/* The scanner. Two ways in, and typing is not one of them:

     a handheld scanner   it "types" the code very fast and presses Enter; keys
                          arriving that fast are a scan, and anything typed at
                          a person's speed is left alone
     the phone's camera   where the browser can read barcodes by itself

   The label holds the slab number, so what is scanned is the number. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ScanKeys, PAUSE, missText, type ScanRules } from './scankeys';
import { Sheet } from './ui';

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };

/* A slab's label holds its number: capitals and digits, both. With Caps Lock on, a scanner's capitals arrive small. */
const RULES: ScanRules = { min: 6, label: /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{6,16}$/, clean: (s) => s.replace(/\s+/g, '').toUpperCase() };
const onPhone = () => { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } };

/** Calls back with each code a handheld scanner sends while `on`. What counts as a scan is in scankeys.ts. */
export function useScanner(on: boolean, onCode: (code: string) => void): void {
  const cb = useRef(onCode);
  cb.current = onCode;
  useEffect(() => {
    if (!on) return;
    const r = new ScanKeys(RULES, onPhone);
    let idle = 0;
    /* The scanner types into whatever box has the cursor. What that box held before the code began is kept, and put back once the keys turn out to be a scan. */
    let held: { el: HTMLInputElement | HTMLTextAreaElement; value: string } | null = null;
    const putBack = () => {
      const h = held; held = null;
      if (!h || !h.el.isConnected || h.el.value === h.value) return;
      const proto = h.el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(h.el, h.value);
      h.el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const finish = (now: number): boolean => {
      clearTimeout(idle);
      const out = r.end(now);
      if (out.code) { putBack(); tellMiss(''); cb.current(out.code); return true; }
      /* A whole label that came too slowly is still the scanner's: it does not stay in the box it was typed into. */
      if (out.miss) { if (out.miss.why === 'slow') putBack(); tellMiss(missText(out.miss)); }
      return false;
    };
    const key = (e: KeyboardEvent) => {
      const now = performance.now();
      if (r.begins(now)) {
        const a = document.activeElement;
        held = a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement ? { el: a, value: a.value } : null;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        /* The key a scanner ends its code with must not press whatever button happens to be in focus. */
        if (finish(now) || r.justScanned(now)) { e.preventDefault(); e.stopPropagation(); }
        return;
      }
      /* Some phones pass a Bluetooth keyboard through the on-screen one: the key does not say what it is, and the text turns up in the box. */
      const blind = e.key === 'Unidentified' || e.key === 'Process' || e.keyCode === 229;
      if (!blind && (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey)) return;
      r.add(blind ? '' : e.key, now);
      /* A scanner set to send no Enter after the code: the code is taken once the keys stop. */
      clearTimeout(idle);
      idle = window.setTimeout(() => finish(performance.now()), PAUSE);
    };
    const typed = (e: Event) => {
      const i = e as InputEvent;
      if (i.inputType === 'insertCompositionText') r.text(i.data || '', 'compose');
      else if (i.inputType === 'insertText' && i.data) r.text(i.data, 'add');
    };
    const composed = () => r.text('', 'commit');
    window.addEventListener('keydown', key, true);
    window.addEventListener('beforeinput', typed, true);
    window.addEventListener('compositionend', composed, true);
    return () => {
      clearTimeout(idle);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('beforeinput', typed, true);
      window.removeEventListener('compositionend', composed, true);
    };
  }, [on]);
}

/* Where notices hover: at the foot of the app, over whatever is on the screen, so that a list growing with
   every scan cannot push them out of sight. */
function notes(): HTMLElement {
  let el = document.getElementById('dp-notes');
  if (!el) { el = document.createElement('div'); el.id = 'dp-notes'; el.className = 'hover-notes'; document.body.appendChild(el); }
  return el;
}

/* Keys that looked like a scanner's but were not taken: said in a line at the foot of the screen, so that a
   scanner that does nothing is never a mystery. It goes with the next good scan, or by itself. */
let missSay: ((text: string) => void)[] = [];
const tellMiss = (text: string) => missSay.forEach((f) => f(text));
function ScanMiss() {
  const [text, setText] = useState('');
  useEffect(() => {
    let timer = 0;
    const say = (t: string) => { setText(t); clearTimeout(timer); if (t) timer = window.setTimeout(() => setText(''), 9000); };
    missSay.push(say);
    return () => { clearTimeout(timer); missSay = missSay.filter((f) => f !== say); };
  }, []);
  return text ? createPortal(<div className="said bad small" role="status"><div><span>{text}</span></div><button type="button" className="said-x" aria-label="Close" onClick={() => setText('')}>×</button></div>, notes()) : null;
}

/* A sound for each scan: the person is looking at the slab, not at the screen.
   The scanner itself beeps for every code it reads and knows nothing of what
   became of it, so the two are made impossible to mix up: a short high beep
   when taken, two long, deep and louder buzzes when not. */
let audio: AudioContext | null = null, buzzing: OscillatorNode[] = [];
export function sound(kind: 'ok' | 'bad'): void {
  try {
    audio = audio || new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
    const ctx = audio;
    /* The latest scan is the one heard: a buzz still going from the one before ends. */
    buzzing.forEach((o) => { try { o.stop(); } catch { /* over already */ } });
    buzzing = [];
    const tone = (type: OscillatorType, hz: number, loud: number, at: number, len: number) => {
      const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + at;
      o.type = type; o.frequency.value = hz;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(loud, t + 0.01);
      g.gain.setValueAtTime(loud, t + len * 0.8); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + len);
      buzzing.push(o);
    };
    if (kind === 'ok') tone('sine', 1500, 0.3, 0, 0.12);
    /* 110 Hz is deep; its overtones are what the small speaker of a phone can still play. */
    else for (const at of [0, 0.45]) { tone('sawtooth', 110, 0.55, at, 0.38); tone('square', 116, 0.3, at, 0.38); }
    if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 60 : [380, 70, 380]);
  } catch { /* no sound on this device */ }
}

/** The scanner of one screen: its on/off button, the camera, and each scan handled in turn. */
export function useScanning(onScan: (code: string) => Promise<void>): { on: boolean; buttons: React.ReactNode; camera: React.ReactNode } {
  const [on, setOn] = useState(read('dp.scan') !== 'off');
  const [cam, setCam] = useState(false);
  const cb = useRef(onScan); cb.current = onScan;
  const queue = useRef<Promise<void>>(Promise.resolve());
  /* One at a time and in order: a fast scanner is quicker than the network. */
  const take = useCallback((code: string) => { queue.current = queue.current.then(() => cb.current(code)).catch(() => undefined); }, []);
  useScanner(on && !cam, take);
  const flip = () => { const v = !on; setOn(v); try { localStorage.setItem('dp.scan', v ? 'on' : 'off'); } catch { /* not remembered */ } };
  const canCamera = 'BarcodeDetector' in window && !!navigator.mediaDevices;
  return {
    on,
    buttons: <>
      {canCamera ? <button type="button" className="btn btn-ghost only-phone" onClick={() => setCam(true)}>Camera</button> : null}
      <button type="button" className={'btn scanpill ' + (on ? 'on' : 'btn-dark')} aria-pressed={on} onClick={(e) => { flip(); e.currentTarget.blur(); }}><i className="scan-dot" />{on ? 'Scanner activated' : 'Activate scanner'}</button>
      {on && !cam ? <ScanMiss /> : null}
    </>,
    camera: cam ? <Camera onCode={take} onClose={() => setCam(false)} /> : null
  };
}

function Camera(p: { onCode: (code: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
  const last = useRef({ code: '', at: 0 });
  const cb = useRef(p.onCode); cb.current = p.onCode;
  useEffect(() => {
    let stream: MediaStream | null = null, stop = false, timer = 0;
    const detector = new (window as any).BarcodeDetector({ formats: ['code_128'] });
    const look = async () => {
      if (stop) return;
      const v = video.current;
      if (v && v.readyState >= 2 && v.videoWidth) {
        try {
          const found = await detector.detect(v), code = found && found[0] ? String(found[0].rawValue || '').replace(/\s+/g, '').toUpperCase() : '';
          const now = Date.now();
          /* The camera sees the same label many times a second. */
          if (code && !(code === last.current.code && now - last.current.at < 3000)) cb.current(code);
          if (code) last.current = { code, at: now };
        } catch { /* a frame that could not be read: the next one will be */ }
      }
      timer = window.setTimeout(look, 180);
    };
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false }).then((s) => {
      if (stop) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      if (video.current) { video.current.srcObject = s; video.current.play().catch(() => undefined); }
      void look();
    }, () => setError('The camera could not be opened. Allow camera access for this site, or use the handheld scanner.'));
    return () => { stop = true; clearTimeout(timer); if (stream) stream.getTracks().forEach((t) => t.stop()); };
  }, []);
  return (
    <Sheet title="Scan with the camera" onClose={p.onClose}>
      <div className="scanbox"><video ref={video} playsInline muted className="scanvid" /></div>
      {error ? <div className="alert bad" role="alert">{error}</div> : <div className="mute small">Hold the barcode level and fill the width of the picture with it. Each slab is taken as it is read; close this when you are done.</div>}
    </Sheet>
  );
}

/** What the last scan did, large enough to read at arm's length. It hovers at the foot of the app. A scan that
 *  went well goes by itself after a few seconds; one that did not stays until the next scan, or until it is closed. */
export interface Said { tone: 'ok' | 'warn' | 'bad'; title: string; text: string }
export function LastScan(p: { said: Said | null }) {
  const [closed, setClosed] = useState<Said | null>(null);
  const said = p.said;
  useEffect(() => {
    if (!said || said.tone !== 'ok') return;
    const t = window.setTimeout(() => setClosed(said), 6000);
    return () => clearTimeout(t);
  }, [said]);
  /* Each scan is a new notice, even when it says the same as the one before: it comes in afresh. */
  const n = useRef({ said: null as Said | null, key: 0 });
  if (n.current.said !== said) n.current = { said, key: n.current.key + 1 };
  if (!said || said === closed) return null;
  return createPortal(
    <div key={n.current.key} className={'said ' + said.tone} role={said.tone === 'ok' ? 'status' : 'alert'}>
      <div><b>{said.title}</b>{said.text ? <span>{said.text}</span> : null}</div>
      <button type="button" className="said-x" aria-label="Close" onClick={() => setClosed(said)}>×</button>
    </div>, notes());
}
