/* The scanner. Two ways in, and typing is not one of them:

     a handheld scanner   it "types" the code very fast and presses Enter; keys
                          arriving that fast are a scan, and anything typed at
                          a person's speed is left alone
     the phone's camera   where the browser can read barcodes by itself

   The label holds the slab number, so what is scanned is the number. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Sheet } from './ui';

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };

/** Calls back with each code a handheld scanner sends while `on`. */
export function useScanner(on: boolean, onCode: (code: string) => void): void {
  const cb = useRef(onCode);
  cb.current = onCode;
  useEffect(() => {
    if (!on) return;
    let buf = '', first = 0, last = 0, done = 0, idle = 0;
    /* The scanner types into whatever box has the cursor. What that box held before the code began is kept, and put back once the keys turn out to be a scan. */
    let held: { el: HTMLInputElement | HTMLTextAreaElement; value: string } | null = null;
    const putBack = () => {
      const h = held; held = null;
      if (!h || !h.el.isConnected || h.el.value === h.value) return;
      const proto = h.el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(h.el, h.value);
      h.el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    /* A scanner sends nine characters in well under a second; nobody types that fast. */
    const take = (now: number): boolean => {
      const code = buf; buf = '';
      clearTimeout(idle);
      if (code.length < 6 || (now - first) / code.length >= 60) return false;
      done = now;
      putBack();
      cb.current(code.replace(/\s+/g, '').toUpperCase());          // with Caps Lock on, a scanner's capitals arrive small
      return true;
    };
    const key = (e: KeyboardEvent) => {
      const now = performance.now();
      if (now - last > 120) {
        buf = ''; first = now;
        const a = document.activeElement;
        held = a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement ? { el: a, value: a.value } : null;
      }
      last = now;
      if (e.key === 'Enter' || e.key === 'Tab') {
        /* The key a scanner ends its code with must not press whatever button happens to be in focus. */
        if (take(now) || now - done < 250) { e.preventDefault(); e.stopPropagation(); }
        return;
      }
      if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
      buf += e.key;
      /* In a list of choices, letters pick an option: a scan must not change a grade. */
      if (document.activeElement instanceof HTMLSelectElement) e.preventDefault();
      /* A scanner set to send no Enter after the code: the code is taken once the keys stop. */
      clearTimeout(idle);
      idle = window.setTimeout(() => take(last), 110);
    };
    window.addEventListener('keydown', key, true);
    return () => { clearTimeout(idle); window.removeEventListener('keydown', key, true); };
  }, [on]);
}

/* A short sound for each scan: the person is looking at the slab, not at the screen. */
let audio: AudioContext | null = null;
export function sound(kind: 'ok' | 'bad'): void {
  try {
    audio = audio || new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
    const tone = (hz: number, at: number, len: number) => {
      const o = audio!.createOscillator(), g = audio!.createGain(), t = audio!.currentTime + at;
      o.type = kind === 'ok' ? 'sine' : 'square'; o.frequency.value = hz;
      g.gain.setValueAtTime(kind === 'ok' ? 0.25 : 0.14, t); g.gain.exponentialRampToValueAtTime(0.001, t + len);
      o.connect(g).connect(audio!.destination); o.start(t); o.stop(t + len);
    };
    if (kind === 'ok') tone(1320, 0, 0.12); else { tone(220, 0, 0.18); tone(180, 0.2, 0.28); }
    if (navigator.vibrate) navigator.vibrate(kind === 'ok' ? 60 : [120, 60, 120]);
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

/** What the last scan did, large enough to read at arm's length. */
export interface Said { tone: 'ok' | 'warn' | 'bad'; title: string; text: string }
export const LastScan = (p: { said: Said | null }) => (p.said ? (
  <div className={'said ' + p.said.tone} role="status"><b>{p.said.title}</b>{p.said.text ? <span>{p.said.text}</span> : null}</div>
) : null);
