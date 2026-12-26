/* Scanning a label. Two ways in, and typing is not one of them:

     a handheld 2D scanner   it "types" the code very fast and presses Enter;
                             keys arriving that fast are taken as a scan, and
                             anything typed at a person's speed is ignored
     the phone's camera      for phones with no scanner attached

   The code on a label is a long random string, not the item number, so there
   is nothing a person could usefully type in any case. */
import { useEffect, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Sheet, Btn } from './ui';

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
    /* A scanner sends a dozen characters in well under a second; nobody types that fast. */
    const take = (now: number): boolean => {
      const code = buf; buf = '';
      clearTimeout(idle);
      if (code.length < 8 || (now - first) / code.length >= 60) return false;
      done = now;
      putBack();
      /* The codes are capitals and digits. A scanner "types" with Shift, so with Caps Lock on they arrive in small letters. */
      cb.current(code.toUpperCase());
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
      /* A scanner set to send no Enter after the code: the code is taken once the keys stop. */
      clearTimeout(idle);
      idle = window.setTimeout(() => take(last), 110);
    };
    window.addEventListener('keydown', key, true);
    return () => { clearTimeout(idle); window.removeEventListener('keydown', key, true); };
  }, [on]);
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
      <span className="scan-dot" />{p.on ? 'Scanner activated' : 'Scan'}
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
