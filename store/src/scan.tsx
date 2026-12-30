/* Scanning a label. Two ways in, and typing is not one of them:

     a handheld 2D scanner   it "types" the code very fast and presses Enter;
                             keys arriving that fast are taken as a scan, and
                             anything typed at a person's speed is ignored
     the phone's camera      for phones with no scanner attached

   The code on a label is a long random string, not the item number, so there
   is nothing a person could usefully type in any case. */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ScanKeys, PAUSE, missText, type ScanRules } from './scankeys';
import qrcode from 'qrcode-generator';
import { Sheet, Btn } from './ui';

/* A label of the Store: LQI (an item) or LQS (a shelf) and twelve capitals and digits. A scanner "types" with Shift, so with Caps Lock on they arrive small. */
const RULES: ScanRules = { min: 8, label: /^LQ[IS][A-Z0-9]{12}$/, clean: (s) => s.trim().toUpperCase() };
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
  let el = document.getElementById('st-notes');
  if (!el) { el = document.createElement('div'); el.id = 'st-notes'; el.className = 'hover-notes'; document.body.appendChild(el); }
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

/* What the last scan did, large enough to read at arm's length. It hovers at the foot of the app. A scan that went
   well goes by itself after a few seconds; one that did not stays until the next scan, or until it is closed. */
export interface Said { tone: 'ok' | 'warn' | 'bad'; title: string; text: string }
let showSaid: (s: Said | null) => void = () => undefined;
/** Says what a scan did. */
export function say(tone: Said['tone'], title: string, text = ''): void { showSaid({ tone, title, text }); }
/** The place the notices appear in: once, in the app's frame. */
export function ScanSaid() {
  const [said, set] = useState<Said | null>(null);
  const n = useRef(0);
  showSaid = (s) => { n.current++; set(s); };
  useEffect(() => {
    if (!said || said.tone !== 'ok') return;
    const t = window.setTimeout(() => set((now) => (now === said ? null : now)), 6000);
    return () => clearTimeout(t);
  }, [said]);
  /* It belongs to the screen it was said on. */
  useEffect(() => { const gone = () => set(null); window.addEventListener('hashchange', gone); return () => window.removeEventListener('hashchange', gone); }, []);
  return said ? createPortal(
    <div key={n.current} className={'said ' + said.tone} role={said.tone === 'ok' ? 'status' : 'alert'}>
      <div><b>{said.title}</b>{said.text ? <span>{said.text}</span> : null}</div>
      <button type="button" className="said-x" aria-label="Close" onClick={() => set(null)}>×</button>
    </div>, notes()) : null;
}

/** Whether the handheld scanner is being listened to. The choice is kept on this computer for next time. */
export function useScanSwitch(startOn: boolean): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => { try { const v = localStorage.getItem('st_scan'); return v === null ? startOn : v === '1'; } catch { return startOn; } });
  return [on, (next: boolean) => { setOn(next); try { localStorage.setItem('st_scan', next ? '1' : '0'); } catch { /* private window */ } }];
}
/** The switch itself: "Scan", and once pressed "Scanner activated" with a green dot. Nothing covers the screen. */
export function ScanSwitch(p: { on: boolean; onChange: (on: boolean) => void; block?: boolean }) {
  return (
    <button type="button" className={'btn scanpill' + (p.on ? ' on' : ' btn-dark') + (p.block ? ' blk' : '')} aria-pressed={p.on} onClick={(e) => { p.onChange(!p.on); e.currentTarget.blur(); }}>
      <span className="scan-dot" />{p.on ? 'Scanner activated' : 'Scan'}{p.on ? <ScanMiss /> : null}
    </button>
  );
}

export function Scanner(p: { title: string; hint?: string; onCode: (code: string) => void; onClose: () => void; busy?: boolean; error?: string }) {
  const [camera, setCamera] = useState(false);
  const [camError, setCamError] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const lastCode = useRef({ code: '', at: 0 });
  const send = (code: string) => {
    const now = Date.now();
    if (p.busy || (code === lastCode.current.code && now - lastCode.current.at < 2500)) return;   // the camera sees the same label many times a second
    lastCode.current = { code, at: now };
    try { navigator.vibrate && navigator.vibrate(60); } catch { /* no vibration on this device */ }
    p.onCode(code);
  };
  useScanner(!camera, send);

  useEffect(() => {
    if (!camera) return;
    let stream: MediaStream | null = null, stop = false, timer = 0;
    const canvas = document.createElement('canvas');
    const Detector = (window as any).BarcodeDetector;
    const detector = Detector ? new Detector({ formats: ['qr_code', 'data_matrix'] }) : null;
    /* Phones whose browser cannot read codes by itself (iPhones) get a reader that is only fetched when it is needed. */
    let jsQR: typeof import('jsqr').default | null = null;
    if (!detector) import('jsqr').then((m) => { jsQR = m.default; }, () => setCamError('The code reader could not be loaded. Check the network, or use the handheld scanner.'));
    const look = async () => {
      if (stop) return;
      const v = video.current;
      if (v && v.readyState >= 2 && v.videoWidth) {
        try {
          if (detector) {
            const found = await detector.detect(v);
            if (found && found[0] && found[0].rawValue) send(String(found[0].rawValue));
          } else if (jsQR) {
            const w = Math.min(640, v.videoWidth), h = Math.round(w * v.videoHeight / v.videoWidth);
            canvas.width = w; canvas.height = h;
            const g = canvas.getContext('2d', { willReadFrequently: true })!;
            g.drawImage(v, 0, 0, w, h);
            const hit = jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
            if (hit && hit.data) send(hit.data);
          }
        } catch { /* a frame that could not be read: the next one will be */ }
      }
      timer = window.setTimeout(look, 180);
    };
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }).then((s) => {
      if (stop) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      if (video.current) { video.current.srcObject = s; video.current.play().catch(() => undefined); }
      look();
    }, () => setCamError('The camera could not be opened. Allow camera access for this site, or use the handheld scanner.'));
    return () => { stop = true; clearTimeout(timer); if (stream) stream.getTracks().forEach((t) => t.stop()); };
  }, [camera]);                                  // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Sheet title={p.title} onClose={p.onClose}>
      <div className="scanbox">
        {camera ? <video ref={video} playsInline muted className="scanvid" /> : (
          <div className="scanwait"><svg viewBox="0 0 24 24"><path d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M4 12h16" /></svg><b>Scan the label</b><span>{p.hint || 'Point the scanner at the 2D code on the item.'}</span></div>
        )}
      </div>
      {p.error ? <div className="alert bad" role="alert">{p.error}</div> : null}
      {camError ? <div className="alert bad">{camError}</div> : null}
      {p.busy ? <div className="alert">Checking…</div> : null}
      {camera ? null : <ScanMiss />}
      <Btn block kind="ghost" onClick={() => { setCamError(''); setCamera(!camera); }}>{camera ? 'Use the handheld scanner' : 'Use this phone\'s camera'}</Btn>
    </Sheet>
  );
}

/** A 2D code (QR) for a label, as a picture that prints sharp at any size. */
export function QR(p: { text: string; size?: number }) {
  const qr = qrcode(0, 'M');
  qr.addData(p.text);
  qr.make();
  return <span className="qr" style={{ width: p.size || 96, height: p.size || 96 }} dangerouslySetInnerHTML={{ __html: qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true }) }} />;
}
