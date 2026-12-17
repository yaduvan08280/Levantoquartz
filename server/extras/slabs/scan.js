/*
 * Scanner stations and scanning sessions.
 *
 *   #/station             this phone or handheld as "Scanner 1": takes a
 *                         Bluetooth scanner (it types the code and presses
 *                         Enter) or the camera, shows green or red, beeps.
 *   #/session/dispatch    the supervisor's side: start a session on a waiting
 *                         scanner, watch each scan arrive, correct, Done.
 *   #/session/repolish    the same, for slabs going to repolish.
 *
 * Every scan is judged on the server. This file only shows what it said.
 */
(function () {
  'use strict';
  var A = window.SlabApp, h = A.h, add = A.add, clear = A.clear, api = A.api, toast = A.toast;

  /* ------------------------------------------------------- live data -- */
  /**
   * Keeps asking the server for `path`; each answer is held there until
   * something changes, so the screen is as fresh as the last scan without
   * hammering the network. Returns { stop }.
   */
  function watch(path, onData, onError) {
    var stopped = false, tick = 0, ctl = null, fails = 0;
    function loop() {
      if (stopped) return;
      ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      api(path + (path.indexOf('?') === -1 ? '?' : '&') + 'since=' + tick, { signal: ctl ? ctl.signal : undefined }).then(function (d) {
        if (stopped) return;
        fails = 0; tick = d.tick || 0;
        onData(d);
        loop();
      }).catch(function (e) {
        if (stopped) return;
        if (e.status === 401) return;
        if (e.status === 403 || e.status === 404 || e.status === 400) { if (onError) onError(e); return; }
        fails++;
        if (onError && fails === 2) onError(e, true);
        setTimeout(loop, Math.min(8000, 1200 * fails));
      });
    }
    loop();
    return { stop: function () { stopped = true; try { if (ctl) ctl.abort(); } catch (e) {} } };
  }

  /* ----------------------------------------------------------- sound -- */
  var audio = null;
  function wake() {
    try {
      if (!audio) { var C = window.AudioContext || window.webkitAudioContext; if (C) audio = new C(); }
      if (audio && audio.state === 'suspended') audio.resume();
    } catch (e) {}
  }
  function tone(freq, start, len, vol) {
    if (!audio) return;
    try {
      var o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + start;
      o.type = 'square'; o.frequency.value = freq;
      g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      o.connect(g); g.connect(audio.destination);
      o.start(t); o.stop(t + len + 0.02);
    } catch (e) {}
  }
  function beep(good) {
    wake();
    if (good) { tone(1320, 0, 0.13, 0.25); try { navigator.vibrate && navigator.vibrate(60); } catch (e) {} }
    else { tone(280, 0, 0.22, 0.3); tone(220, 0.26, 0.3, 0.3); try { navigator.vibrate && navigator.vibrate([120, 80, 200]); } catch (e) {} }
  }

  /* ---------------------------------------------------------- camera -- */
  var jsqrLoading = null;
  function needJsQR() {
    if (window.jsQR) return Promise.resolve();
    if (!jsqrLoading) {
      jsqrLoading = new Promise(function (ok, bad) {
        var s = document.createElement('script'); s.src = '/slabs/assets/vendor/jsQR.js';
        s.onload = function () { ok(); }; s.onerror = function () { jsqrLoading = null; bad(new Error('The code reader could not be loaded.')); };
        document.head.appendChild(s);
      });
    }
    return jsqrLoading;
  }

  /** Read a QR code out of an image, video frame or canvas. Returns the text or ''. */
  function readPixels(source, w, h2) {
    var max = 900, scale = Math.min(1, max / Math.max(w, h2));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(h2 * scale));
    var g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(source, 0, 0, c.width, c.height);
    var img = g.getImageData(0, 0, c.width, c.height);
    var got = window.jsQR(img.data, c.width, c.height, { inversionAttempts: 'dontInvert' });
    return got && got.data ? String(got.data) : '';
  }

  /**
   * The camera as a scanner. On a secure address (https, or localhost) it is a
   * live view that keeps reading. On a plain http address a browser will not
   * hand a page the live camera at all, so there it takes one photo at a time
   * with the phone's own camera app and reads that — slower, but it works.
   * `send(code)` returns a promise of the server's reply.
   */
  function camera(send, onClose) {
    var live = !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    var msg = h('div.cam-msg', live ? 'Point the camera at the QR code' : 'Take a photo of the QR code');
    var closeBtn = h('button.btn', { type: 'button', onclick: close }, 'Close');
    var wrap = h('div.cam', [h('div.cam-top', [msg, closeBtn])]);
    var stream = null, timer = 0, last = '', lastAt = 0, busy = false, closed = false;

    function say(text, colour) { msg.textContent = text; msg.className = 'cam-msg ' + (colour || ''); }
    function got(code) {
      var now = Date.now();
      if (busy || (code === last && now - lastAt < 3000)) return;
      last = code; lastAt = now; busy = true;
      send(code).then(function (r) {
        if (!r) return;
        say(r.colour === 'green' ? r.slab + '  ' + (r.grade || '') : r.message + (r.slab ? ' — ' + r.slab : ''), r.colour === 'idle' ? '' : r.colour);
      }).catch(function (e) { say(e.message, 'red'); }).then(function () { busy = false; });
    }
    function close() {
      closed = true;
      clearInterval(timer);
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      if (onClose) onClose();
    }

    document.body.appendChild(wrap);
    if (live) {
      var video = h('video', { playsinline: true, muted: true, autoplay: true });
      wrap.insertBefore(video, wrap.firstChild);
      add(wrap, h('div.aim'));
      var detector = null;
      try { if ('BarcodeDetector' in window) detector = new window.BarcodeDetector({ formats: ['qr_code', 'code_128'] }); } catch (e) { detector = null; }
      (detector ? Promise.resolve() : needJsQR()).then(function () {
        return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
      }).then(function (s) {
        if (closed) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s; video.srcObject = s;
        return video.play();
      }).then(function () {
        timer = setInterval(function () {
          if (busy || !video.videoWidth) return;
          if (detector) {
            detector.detect(video).then(function (codes) { if (codes && codes[0] && codes[0].rawValue) got(String(codes[0].rawValue)); }).catch(function () {});
          } else {
            try { var t = readPixels(video, video.videoWidth, video.videoHeight); if (t) got(t); } catch (e) {}
          }
        }, 180);
      }).catch(function (e) {
        say(/Permission|NotAllowed/i.test(String(e && e.name) + String(e && e.message))
          ? 'The camera is blocked for this site. Allow it in the browser\'s site settings, then try again.'
          : 'The camera could not be opened: ' + (e && e.message || e), 'red');
      });
    } else {
      var pick = h('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none' });
      var shoot = h('button.btn.primary.big', { type: 'button', onclick: function () { pick.value = ''; pick.click(); } }, 'Take a photo of the label');
      add(wrap, [h('div', { style: 'flex:1' }), h('div.cam-foot', [
        h('p', { style: 'margin-bottom:12px;color:#C9C5B7;font-size:14px' },
          'This address is plain http, and browsers only give the live camera to a secure (https) address. Each tap opens the phone\'s camera for one photo. On the live site the camera reads continuously.'),
        shoot, pick
      ])]);
      pick.addEventListener('change', function () {
        var f = pick.files && pick.files[0];
        if (!f) return;
        say('Reading the photo…');
        needJsQR().then(function () {
          return new Promise(function (ok, bad) {
            var img = new Image();
            img.onload = function () { ok(img); }; img.onerror = function () { bad(new Error('That photo could not be opened.')); };
            img.src = URL.createObjectURL(f);
          });
        }).then(function (img) {
          var text = readPixels(img, img.naturalWidth, img.naturalHeight);
          URL.revokeObjectURL(img.src);
          if (!text) { say('No QR code found in that photo. Fill the frame with the label and try again.', 'red'); beep(false); return; }
          last = ''; got(text);
        }).catch(function (e) { say(e.message, 'red'); });
      });
    }
    return { close: close };
  }

  /* --------------------------------------------------- scanner station -- */
  function deviceId() {
    var d = '';
    try { d = localStorage.getItem('slab.device') || ''; } catch (e) {}
    if (!d) {
      d = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      try { localStorage.setItem('slab.device', d); } catch (e) {}
    }
    return d;
  }
  function savedStation() { try { return localStorage.getItem('slab.station') || ''; } catch (e) { return ''; } }

  A.views.station = function (root) {
    A.setTitle('Scanner station', true);
    if (!A.has('scanner')) { A.denied(root); return; }
    var name = savedStation(), device = deviceId();
    if (name) run(); else setup('');

    function setup(error) {
      clear(root);
      var input = h('input.in', { type: 'text', value: name || '', placeholder: 'Scanner 1', maxlength: '30', autocomplete: 'off' });
      add(root, h('div.card', [
        h('h2', 'Name this scanner'),
        h('p.muted', { style: 'margin-bottom:12px' }, 'The supervisor chooses a scanner by this name. Use a different name on each device.'),
        error ? h('div.note.bad', error) : null,
        h('div.field', [h('label.f', 'Scanner name'), input]),
        h('div.chips', { style: 'margin-bottom:14px' }, ['Scanner 1', 'Scanner 2', 'Scanner 3', 'Scanner 4'].map(function (n) {
          return h('button.chip', { type: 'button', onclick: function () { input.value = n; } }, n);
        })),
        h('button.btn.primary.big', { type: 'button', onclick: function () {
          wake();                                   // a tap is what lets the page make sound later
          var v = input.value.replace(/\s+/g, ' ').trim();
          if (!v) { input.focus(); return; }
          api('/station/hello', { json: { name: v, device: device } }).then(function (r) {
            name = r.station;
            try { localStorage.setItem('slab.station', name); } catch (e) {}
            run();
          }).catch(function (e) { setup(e.message); });
        } }, 'Start scanner mode')
      ]));
    }

    function run() {
      clear(root);
      document.body.className = 'station';
      A.setTitle(name, true);
      var session = null, cam = null, resetT = 0, typing = false;
      var panel = h('div.st-panel'), job = h('div.st-job'), lastList = h('ul.list');
      var wedge = h('input.st-wedge', { type: 'text', inputmode: 'none', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'aria-hidden': 'true', tabindex: '-1' });
      add(root, [
        h('div.st-bar', [h('span.st-name', name), h('span.grow'),
          h('button.btn.sm', { type: 'button', onclick: leave }, 'Leave')]),
        panel, job,
        h('div.row', { style: 'margin:12px 0' }, [
          h('button.btn.grow', { type: 'button', onclick: function () { wake(); if (cam) cam.close(); cam = camera(send, function () { cam = null; refocus(); }); } }, 'Use camera'),
          h('button.btn.grow', { type: 'button', onclick: typeOne }, 'Type a number')
        ]),
        h('div.card', [h('h2', 'Last scans'), lastList]),
        wedge
      ]);

      function idle() {
        clearTimeout(resetT);
        if (!session) { show('', 'Waiting for supervisor', '', 'Scans are ignored until a supervisor starts a session on ' + name + '.'); return; }
        panel.className = 'st-panel ready';
        clear(panel);
        add(panel, [h('div.st-count', String(session.count)), h('div.more', 'scanned — ready for the next slab')]);
      }
      function show(colour, big, num, more) {
        panel.className = 'st-panel ' + colour;
        clear(panel);
        add(panel, [h('div.big', big), num ? h('div.num', num) : null, more ? h('div.more', more) : null]);
      }
      function state(d) {
        var was = session ? session.id : '';
        session = d.session;
        clear(job);
        if (session) {
          add(job, [h('b', session.kindWord), session.ref ? ' · ' + session.ref : '', ' · started by ' + session.startedBy]);
          if (session.reserved) add(job, h('div', { style: 'margin-top:6px;color:#F2C14E' }, 'Reserved load: ' + session.reserved.done + ' of ' + session.reserved.total + '. ' + session.reserved.hint + '.'));
          if (!was) { beep(true); toast(session.kindWord + ' session started' + (session.ref ? ' for ' + session.ref : '') + '.', 'good'); }
        } else if (was) { toast('The session was closed. Waiting for supervisor.'); }
        clear(lastList);
        if (!session || !session.last.length) add(lastList, h('li.muted', session ? 'Nothing scanned yet.' : '—'));
        else session.last.forEach(function (x) { add(lastList, h('li', [h('span.num', x.slab), h('span.g', x.grade || '–'), h('span.sub', x.design || '')])); });
        if (!resetT || was !== (session ? session.id : '')) idle();
      }

      /* One code, from wherever it came. The answer paints the panel. */
      function send(code, via) {
        code = String(code || '').trim();
        if (!code) return Promise.resolve(null);
        return api('/station/scan', { json: { name: name, device: device, code: code, via: via || 'camera' } }).then(function (d) {
          var r = d.reply;
          session = d.session;
          clearTimeout(resetT);
          if (r.code === 'waiting') { show('', 'Waiting for supervisor', r.slab, 'That scan was not counted.'); beep(false); }
          else if (r.colour === 'green') { show('green', r.slab, (r.grade ? 'Grade ' + r.grade : ''), [r.design, r.size].filter(Boolean).join(' · ') + (r.message !== 'OK' ? ' — ' + r.message.replace(/^OK — /, '') : '')); beep(true); }
          else { show('red', r.message, r.slab, r.hint ? r.hint + '.' : 'Not added.'); beep(false); }
          state({ session: d.session });
          resetT = setTimeout(function () { resetT = 0; idle(); }, r.colour === 'green' ? 2200 : 4500);
          return r;
        }).catch(function (e) {
          clearTimeout(resetT);
          show('red', 'No answer from the server', code, e.message + ' Scan it again.');
          beep(false);
          resetT = setTimeout(function () { resetT = 0; idle(); }, 5000);
          throw e;
        });
      }

      /* A Bluetooth or USB scanner is a keyboard: it types the code and
         presses Enter. The hidden box below is kept focused to catch that
         (it never raises the on-screen keyboard); keys that arrive while
         nothing is focused are collected as well. */
      var buf = '', bufAt = 0;
      function onKey(e) {
        if (typing || cam) return;
        var t = e.target;
        if (t === wedge) {
          if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); var v = wedge.value; wedge.value = ''; if (v.trim()) send(v, 'scanner').catch(function () {}); }
          return;
        }
        if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
        var now = Date.now();
        if (now - bufAt > 1500) buf = '';
        bufAt = now;
        if (e.key === 'Enter' || e.key === 'Tab') { if (buf.trim()) { e.preventDefault(); var c = buf; buf = ''; send(c, 'scanner').catch(function () {}); } return; }
        if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) buf += e.key;
      }
      function refocus() { if (!typing && !cam && !document.querySelector('.modal')) { try { wedge.focus({ preventScroll: true }); } catch (e) { wedge.focus(); } } }
      document.addEventListener('keydown', onKey, true);
      var focusT = setInterval(refocus, 700);
      refocus();

      function typeOne() {
        typing = true;
        var input = h('input.in.code', { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'A26L16001' });
        var m = A.modal('Type a slab number', [
          h('div.field', input),
          h('div.row.end', [h('button.btn', { type: 'button', onclick: function () { m.close(); } }, 'Cancel'),
            h('button.btn.primary', { type: 'button', onclick: go }, 'Add')])
        ], function () { typing = false; refocus(); });
        function go() { var v = input.value; m.close(); send(v, 'typed').catch(function () {}); }
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); go(); } });
        setTimeout(function () { input.focus(); }, 50);
      }

      var lock = null;
      function keepAwake() { try { if (navigator.wakeLock) navigator.wakeLock.request('screen').then(function (l) { lock = l; }).catch(function () {}); } catch (e) {} }
      keepAwake();
      document.addEventListener('visibilitychange', keepAwake);

      var w = watch('/station/poll?name=' + encodeURIComponent(name) + '&device=' + encodeURIComponent(device), state, function (e, soft) {
        if (soft) { toast('No connection to the server. Trying again…', 'bad'); return; }
        stopAll(); setup(e.message);
      });

      function stopAll() {
        w.stop();
        clearInterval(focusT); clearTimeout(resetT);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('visibilitychange', keepAwake);
        if (cam) cam.close();
        try { if (lock) lock.release(); } catch (e) {}
        document.body.className = '';
      }
      function leave() {
        A.confirmBox('Leave scanner mode?', session ? 'A session is running on ' + name + '. It stays open; this device just stops scanning for it.' : 'This device stops being ' + name + '.', 'Leave').then(function (yes) {
          if (!yes) return;
          api('/station/bye', { json: { name: name, device: device } }).catch(function () {});
          try { localStorage.removeItem('slab.station'); } catch (e) {}
          stopAll(); name = '';
          location.hash = '#/';
        });
      }
      A.onLeave(stopAll);
      A.stationTest = { send: send };                  // for automated checks
    }
  };

  /* -------------------------------------------- the supervisor's side -- */
  var KINDS = {
    dispatch: { key: 'dispatchScan', title: 'Dispatch by scanning', one: 'dispatch', doneWord: 'Save dispatch' },
    repolish: { key: 'repolishIn', title: 'Repolish In', one: 'repolish', doneWord: 'Send to repolish' }
  };

  /** Chips for the scanners that are waiting. `picked` is an array that the chips change. */
  function stationPicker(stations, picked, many, mine) {
    if (!stations.length) {
      return h('div.note.warn', 'No scanner is waiting. On the scanning phone open Stickers & Scanning, then Scanner station, and start scanner mode.');
    }
    return h('div.chips', stations.map(function (st) {
      var busy = st.busy && !(mine && st.busy.id === mine);
      var b = h('button.stn' + (picked.indexOf(st.name) !== -1 ? '.on' : ''), { type: 'button', disabled: busy }, st.name + (busy ? ' — busy' + (st.busy.ref ? ' (' + st.busy.ref + ')' : '') : ''));
      b.addEventListener('click', function () {
        var i = picked.indexOf(st.name);
        if (many) { if (i === -1) picked.push(st.name); else picked.splice(i, 1); }
        else { picked.length = 0; if (i === -1) picked.push(st.name); }
        var all = b.parentNode.querySelectorAll('.stn');
        for (var k = 0; k < all.length; k++) all[k].classList.toggle('on', picked.indexOf(all[k].getAttribute('data-name')) !== -1);
      });
      b.setAttribute('data-name', st.name);
      return b;
    }));
  }

  A.views.session = function (root, parts) {
    var kind = parts[0], K = KINDS[kind];
    if (!K) { location.hash = '#/'; return; }
    if (!A.has(K.key)) { A.setTitle(K.title, true); A.denied(root); return; }
    if (parts[1]) one(root, kind, K, parts[1]); else list(root, kind, K);
  };

  /* Open sessions of this kind, and the form that starts a new one. */
  function list(root, kind, K) {
    A.setTitle(K.title, true);
    var open = h('div'), picker = h('div'), picked = [], refType = 'container';
    var ref = h('input.in.code', { type: 'text', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
    var refLabel = h('label.f'), seg = h('div.seg');
    function drawSeg() {
      clear(seg);
      [['container', 'Container'], ['domestic', 'Domestic']].forEach(function (o) {
        add(seg, h('button' + (refType === o[0] ? '.on' : ''), { type: 'button', onclick: function () { refType = o[0]; drawSeg(); } }, o[1]));
      });
      refLabel.textContent = refType === 'container' ? 'Container number' : 'Order ID';
      ref.placeholder = refType === 'container' ? 'MSNU 3357199' : 'Order ID';
      ref.classList.toggle('code', refType === 'container');
    }
    drawSeg();
    var go = h('button.btn.primary.big', { type: 'button', onclick: start }, 'Activate');
    var resBox = h('div');
    var extra = A.sessionStartExtra && A.sessionStartExtra[kind] ? A.sessionStartExtra[kind]() : null;
    add(root, [
      open,
      h('div.card', [
        h('h2', kind === 'dispatch' ? 'Start a dispatch session' : 'Start a ' + K.one + ' session'),
        kind === 'dispatch' ? [resBox, h('div.field', seg), h('div.field', [refLabel, ref])] : null,
        extra ? extra.el : null,
        h('div.field', [h('label.f', kind === 'repolish' ? 'Scanner (leave empty to pick slabs from a list only)' : 'Scanner'), picker]),
        go
      ])
    ]);

    function start() {
      go.disabled = true;
      var body = { kind: kind, stations: picked.slice(), refType: refType, ref: ref.value };
      if (extra) extra.fill(body);
      api('/sessions', { json: body }).then(function (r) { location.hash = '#/session/' + kind + '/' + r.session.id; })
        .catch(function (e) { toast(e.message, 'bad'); go.disabled = false; });
    }

    function loadReservations() {
      if (kind !== 'dispatch') return;
      api('/reservations').then(function (r) {
        clear(resBox);
        var free = r.reservations.filter(function (x) { return !x.loading; });
        if (!free.length) return;
        add(resBox, h('div.field', [h('label.f', 'Reserved loads — tap one to load it'), h('div.chips', free.map(function (x) {
          return h('button.chip', { type: 'button', onclick: function () { refType = x.refType; ref.value = x.ref; drawSeg(); } }, x.ref + ' (' + x.total + ')');
        }))]));
      }).catch(function () {});
    }
    loadReservations();
    var w = watch('/sessions?kind=' + kind, function (d) {
      loadReservations();
      clear(open);
      if (d.sessions.length) {
        add(open, h('div.card', [h('h2', 'Open sessions'), h('ul.list', d.sessions.map(function (s) {
          return h('li.pick', { onclick: function () { location.hash = '#/session/' + kind + '/' + s.id; } }, [
            h('span.grow', [h('b', s.ref || s.kindWord), h('div.sub', (s.stations.join(', ') || 'no scanner') + ' · started by ' + s.startedBy + ' at ' + A.when(s.startedAt))]),
            h('span.g', String(s.count)), h('span.muted', '›')
          ]);
        }))]));
      }
      var names = d.stations.map(function (x) { return x.name; });
      for (var i = picked.length - 1; i >= 0; i--) if (names.indexOf(picked[i]) === -1) picked.splice(i, 1);
      clear(picker); add(picker, stationPicker(d.stations, picked, false));
    }, function (e, soft) { if (!soft) { clear(open); add(open, h('div.note.bad', e.message)); } });
    A.onLeave(w.stop);
  }

  /* One session: every scan as it arrives. */
  function one(root, kind, K, id) {
    A.setTitle(K.title, true, '#/session/' + kind);
    var head = h('div.card'), blockers = h('div'), body = h('div.card'), foot = h('div.sticky-foot'), tools = h('div');
    add(root, [head, tools, blockers, body, foot]);
    var seen = null, session = null, closed = false;
    var hook = A.sessionTools && A.sessionTools[kind] ? A.sessionTools[kind](id, function (s) { draw({ session: s, stations: lastStations }); }) : null;
    if (hook) add(tools, hook.el);
    var lastStations = [];

    function gradeSheet(x) {
      var m = A.modal('Grade for ' + x.slab, [
        h('p.muted', { style: 'margin-bottom:12px' }, x.wasGrade ? 'Graded ' + x.wasGrade + '. A different dispatch grade is recorded as changed.' : 'No grade was recorded for this slab.'),
        h('div.chips', A.S.me.grades.dispatch.map(function (g) {
          return h('button.chip' + (g === x.grade ? '.on' : ''), { type: 'button', onclick: function () {
            m.close();
            api('/sessions/' + id + '/grade', { json: { slab: x.slab, grade: g } }).then(function (r) { draw({ session: r.session, stations: lastStations }); })
              .catch(function (e) { toast(e.message, 'bad'); });
          } }, g);
        })),
        h('div.row.end', { style: 'margin-top:14px' }, h('button.btn', { type: 'button', onclick: function () { m.close(); } }, 'Close'))
      ]);
    }
    function removeOne(x) {
      A.confirmBox('Remove ' + x.slab + '?', 'It leaves this session and can be scanned again.', 'Remove', 'bad').then(function (yes) {
        if (!yes) return;
        api('/sessions/' + id + '/remove', { json: { slab: x.slab } }).then(function (r) { draw({ session: r.session, stations: lastStations }); })
          .catch(function (e) { toast(e.message, 'bad'); });
      });
    }

    function draw(d) {
      if (closed) return;
      var s = session = d.session;
      lastStations = d.stations || lastStations;
      clear(head);
      add(head, h('div.sess-head', [
        h('div', [h('div.ref', s.ref || s.kindWord),
          h('div.muted.small', (kind === 'dispatch' ? (s.refType === 'domestic' ? 'Domestic order' : 'Container') + ' · ' : '') +
            (s.stations.length ? s.stations.join(', ') : 'no scanner') + ' · started by ' + s.startedBy + ' at ' + A.when(s.startedAt))]),
        h('div.n', [String(s.count), h('small', s.count === 1 ? 'SLAB' : 'SLABS')])
      ]));
      var off = s.stations.filter(function (n) { return !lastStations.some(function (x) { return x.name === n; }); });
      clear(blockers);
      if (s.reserved) {
        var rv = s.reserved, left = rv.exact.filter(function (e) { return !e.done; });
        add(blockers, h('div.card', [
          h('h2', 'Reserved load: ' + rv.done + ' of ' + rv.total),
          h('p.muted.small', { style: 'margin-bottom:8px' }, 'Reserved by ' + rv.by + '. Only what is reserved can be scanned in, and grades cannot be changed.'),
          rv.lines.length ? h('ul.list', rv.lines.map(function (l) {
            return h('li', [h('span.mark.' + (l.done >= l.qty ? 'yes' : 'no'), l.done >= l.qty ? '✓' : '—'), h('span.grow', l.words), h('b', Math.min(l.done, l.qty) + ' / ' + l.qty)]);
          })) : null,
          rv.exact.length ? h('p', { style: 'margin-top:8px' }, [h('b', left.length ? 'Still to scan (' + left.length + '): ' : 'Every reserved slab number is scanned.'),
            left.map(function (e) { return e.slab; }).join(', ')]) : null
        ]));
      }
      if (off.length) add(blockers, h('div.note.warn', off.join(', ') + (off.length === 1 ? ' is' : ' are') + ' not connected right now. The session stays open; scanning continues when the device is back in scanner mode.'));
      s.blockers.forEach(function (b) { if (s.count) add(blockers, h('div.note.bad', b)); });

      var fresh = {};
      if (seen) s.scans.forEach(function (x) { if (!seen[x.slab]) fresh[x.slab] = true; });
      seen = {}; s.scans.forEach(function (x) { seen[x.slab] = true; });
      clear(body);
      if (!s.scans.length) add(body, h('div.empty', s.stations.length ? 'Waiting for the first scan on ' + s.stations.join(', ') + '…' : 'Nothing added yet.'));
      s.scans.forEach(function (x) {
        var g = null;
        if (kind === 'dispatch' && s.reserved) {
          g = h('span.g', { title: 'Fixed by the reservation' }, x.grade || '–');
        } else if (kind === 'dispatch') {
          g = h('button.gbtn' + (!x.grade ? '.none' : x.grade !== x.wasGrade ? '.changed' : ''), { type: 'button', title: 'Change the dispatch grade', onclick: function () { gradeSheet(x); } },
            x.grade || 'Set grade');
        } else g = h('span.g', x.grade || '–');
        add(body, h('div.scanrow' + (fresh[x.slab] ? '.flash' : ''), { 'data-slab': x.slab }, [
          h('div.main', [h('div.num', x.slab),
            h('div.sub', [x.design, x.size, x.thickness ? x.thickness + ' mm' : ''].filter(Boolean).join(' · ') +
              (kind === 'dispatch' && x.grade && x.grade !== x.wasGrade ? ' · was ' + (x.wasGrade || 'ungraded') : '') + (x.now ? ' · NOW ' + x.now.toUpperCase() : ''))]),
          g,
          h('button.xbtn', { type: 'button', 'aria-label': 'Remove ' + x.slab, onclick: function () { removeOne(x); } }, '×')
        ]));
      });

      clear(foot);
      var can = s.count > 0 && !s.blockers.length;
      add(foot, [
        h('button.btn.bad', { type: 'button', onclick: cancel }, 'Cancel session'),
        h('button.btn.good', { type: 'button', disabled: !can, onclick: done }, 'Done — ' + K.doneWord.toLowerCase() + ' (' + s.count + ')')
      ]);
      if (hook && hook.update) hook.update(s);
    }

    function finished(card) {
      closed = true; w.stop();
      clear(root); add(root, card);
    }
    function cancel() {
      A.confirmBox('Cancel this session?', (session.count ? session.count + ' scanned slab' + (session.count === 1 ? '' : 's') + ' will be discarded. ' : '') + 'Nothing is saved and the scanner goes back to waiting.', 'Cancel session', 'bad').then(function (yes) {
        if (!yes) return;
        api('/sessions/' + id + '/cancel', { json: {} }).then(function () {
          finished(h('div.card', [h('h2', 'Session cancelled'), h('p.muted', 'Nothing was saved.'),
            h('p', { style: 'margin-top:12px' }, h('a.btn.primary', { href: '#/session/' + kind }, 'Back'))]));
        }).catch(function (e) { toast(e.message, 'bad'); });
      });
    }
    function done() {
      var changed = session.scans.filter(function (x) { return kind === 'dispatch' && x.wasGrade && x.grade !== x.wasGrade; }).length;
      var text = kind === 'dispatch'
        ? session.count + ' slab' + (session.count === 1 ? '' : 's') + ' will be saved to the Dispatch Form for ' + session.ref + '.' + (changed ? ' ' + changed + ' with a changed grade.' : '') +
          (session.reserved && session.reserved.done < session.reserved.total ? ' This load is NOT complete: ' + session.reserved.done + ' of ' + session.reserved.total + ' reserved. Saving closes the reservation as it is.' : '')
        : session.count + ' slab' + (session.count === 1 ? '' : 's') + ' will be marked as in repolish.';
      A.confirmBox(K.doneWord + '?', text, K.doneWord, 'good').then(function (yes) {
        if (!yes) return;
        var btns = foot.querySelectorAll('button');
        for (var i = 0; i < btns.length; i++) btns[i].disabled = true;
        api('/sessions/' + id + '/done', { json: {} }).then(function (r) {
          finished(h('div.card', [
            h('h2', 'Saved'),
            h('div.note.good', r.saved + ' slab' + (r.saved === 1 ? '' : 's') + (kind === 'dispatch' ? ' dispatched' + (r.ref ? ' for ' + r.ref : '') : ' sent to repolish') + '.'),
            r.note ? h('p.muted', r.note) : null,
            h('p', { style: 'margin-top:12px' }, h('a.btn.primary', { href: '#/session/' + kind }, 'Start another'))
          ]));
        }).catch(function (e) { toast(e.message, 'bad'); for (var k = 0; k < btns.length; k++) btns[k].disabled = false; });
      });
    }

    var w = watch('/sessions/' + id, draw, function (e, soft) {
      if (soft) { toast('No connection to the server. Trying again…', 'bad'); return; }
      finished(h('div.card', [h('h2', 'This session is closed'), h('p.muted', e.message),
        h('p', { style: 'margin-top:12px' }, h('a.btn.primary', { href: '#/session/' + kind }, 'Back'))]));
    });
    A.onLeave(function () { closed = true; w.stop(); if (hook && hook.stop) hook.stop(); });
  }

  A.watch = watch; A.beep = beep; A.wakeSound = wake; A.camera = camera; A.stationPicker = stationPicker; A.deviceId = deviceId;
})();
