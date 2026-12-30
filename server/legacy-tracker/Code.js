/**
 * Container Tracker — web app entry, auth and API.
 * Every public function takes the session token first; the browser calls them via google.script.run.
 */

/* ================================================================ web */

// Bump when setup() must re-run on existing installs (new triggers, formats…). 2 = sheet-change trigger, 3 = Documents sheet, 4 = its Stuffing /dispatch column.
var APP_REV = 4;

function doGet(e) {
  var P = PropertiesService.getScriptProperties(), schema = containerCols_().length + '.' + Object.keys(SH).length + '.' + APP_REV;
  if (!P.getProperty('SECRET') || P.getProperty('SCHEMA') !== schema) { // first run, or new columns after an update
    var l = LockService.getScriptLock(); l.waitLock(30000);
    try { if (!P.getProperty('SECRET') || P.getProperty('SCHEMA') !== schema) setup(); } finally { l.releaseLock(); }
  }
  try {
    var url = ScriptApp.getService().getUrl();
    if (url && /\/exec$/.test(url) && P.getProperty('APP_URL') !== url) P.setProperty('APP_URL', url);
  } catch (err) {}
  var t = HtmlService.createTemplateFromFile('Index');
  t.deep = String((e && e.parameter && e.parameter.c) || '').replace(/[^\w-]/g, '');
  return t.evaluate()
    .setTitle('Container Tracker')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function include(name) { return HtmlService.createHtmlOutputFromFile(name).getContent(); }

/** Fingerprint of the code a page runs. A page opened before a redeploy sees a different one and offers a reload. */
var _build = null;
function buildId_() {
  return _build || (_build = Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, sharedJs_() + include('App') + include('Styles'))).slice(0, 12));
}

/** Shared definitions + deadline maths, injected into the page so client and server agree. */
function sharedJs_() {
  return 'var DEF=' + JSON.stringify(DEF) + ';\n' + ctDue.toString() + '\n' + ctState.toString() + '\n' + ctHot.toString() + '\n' + ctPrevAt.toString() + '\n' + ctStepDone.toString() + '\n';
}

function appUrl_() {
  return PropertiesService.getScriptProperties().getProperty('APP_URL') || (function () { try { return ScriptApp.getService().getUrl(); } catch (e) { return ''; } })();
}

/* ================================================================ setup */

/** Run once from the editor (Run ▸ setup). Safe to re-run: it only adds what is missing. */
function setup() {
  var P = PropertiesService.getScriptProperties();
  var id = P.getProperty('SHEET_ID'), ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) {} }
  if (!ss) ss = SpreadsheetApp.getActive();
  if (!ss) ss = SpreadsheetApp.create('Container Tracker — Database');
  P.setProperty('SHEET_ID', ss.getId());
  _ss = ss;
  try { ss.setSpreadsheetTimeZone(TZ); } catch (e) {}

  var cols = containerCols_();
  ensureSheet_(SH.C, cols.map(function (c) { return c[1]; }), true);
  ensureSheet_(SH.U, USER_COLS);
  ensureSheet_(SH.A, APPR_COLS);
  ensureSheet_(SH.L, LOG_COLS);
  ensureSheet_(SH.G, ['Key', 'Value (JSON)']);
  ensureSheet_(SH.F, FU_COLS);
  ensureSheet_(SH.N, NT_COLS);
  documentsSheet_(ss);
  ss.getSheetByName(SH.N).getRange('J2:M').setNumberFormat('@'); // freq, days, dom, time stay text ("09:30" must not become a time value)
  var def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);

  // Column formats: text columns stay text (keeps leading zeros in invoice / bill numbers), dates readable.
  var shC = ss.getSheetByName(SH.C), hdr = shC.getRange(1, 1, 1, shC.getLastColumn()).getValues()[0];
  var txt = [], dts = [];
  cols.forEach(function (c) {
    var i = hdr.indexOf(c[1]);
    if (i < 0) return;
    var a = colA1_(i + 1) + '2:' + colA1_(i + 1);
    if (c[2] === 's') txt.push(a); else if (c[2] === 'd') dts.push(a);
  });
  if (txt.length) shC.getRangeList(txt).setNumberFormat('@');
  if (dts.length) shC.getRangeList(dts).setNumberFormat('dd-mmm-yyyy hh:mm');
  ss.getSheetByName(SH.U).getRange('A2:L').setNumberFormat('@');
  ss.getSheetByName(SH.A).getRange('H2:H').setNumberFormat('@');
  ss.getSheetByName(SH.A).getRange('I2:I').setNumberFormat('@');
  ss.getSheetByName(SH.L).getRange('A:A').setNumberFormat('dd-mmm-yyyy hh:mm:ss');
  ss.getSheetByName(SH.L).getRange('C2:I').setNumberFormat('@');

  if (!P.getProperty('SECRET')) P.setProperty('SECRET', Utilities.getUuid() + Utilities.getUuid());
  ['C', 'U', 'G', 'A', 'F', 'N'].forEach(cacheDrop_);
  _users = null; _cfg = null; _list = null;

  if (!loadUsers_().length) {
    var all = DEF.flow.map(function (s) { return s.key; });
    [
      ['admin', 'Admin', 'admin', 'Admin@123', []],
      ['pc01', 'PC01', 'pc', 'Pc01@123', all],
      ['harish', 'Harish Ji', 'user', 'Harish@123', ['TRACK']],
      ['kuldeep', 'Kuldeep Ji', 'user', 'Kuldeep@123', ['CHARGES']],
      ['dhruv', 'Dhruv Ji', 'user', 'Dhruv@123', ['DOCS']]
    ].forEach(function (d) { saveUser_(newUserObj_(d[0], d[1], d[2], d[3], d[4], '')); });
  }
  var cfg = loadCfg_();
  if (!cfg.rules) setCfg_('rules', DEF.defaultRules);
  if (!cfg.settings) setCfg_('settings', { remindBeforeHours: 2, escalateRepeatHours: 4, quietStart: 22, quietEnd: 7, notifyAdminOnDelay: true, nudgeAssigneeOnOverdue: true });
  if (!cfg.reminders) setCfg_('reminders', []);
  uploadFolder_();
  installTriggers_();
  bumpVersion_();
  P.setProperties({ FULL: String(Date.now()), SCHEMA: cols.length + '.' + Object.keys(SH).length + '.' + APP_REV });
  return 'Container Tracker is ready. Deploy ▸ New deployment ▸ Web app.';
}

function ensureSheet_(name, headers, appendMissing) {
  var ss = ss_(), sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getMaxColumns() < headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), headers.length - sh.getMaxColumns());
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  } else if (appendMissing) {
    var have = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
    var miss = headers.filter(function (h) { return have.indexOf(h) < 0; });
    if (miss.length) {
      if (sh.getMaxColumns() < have.length + miss.length) sh.insertColumnsAfter(sh.getMaxColumns(), have.length + miss.length - sh.getMaxColumns());
      sh.getRange(1, have.length + 1, 1, miss.length).setValues([miss]);
    }
  }
  var n = sh.getLastColumn();
  sh.getRange(1, 1, 1, n).setFontWeight('bold').setBackground('#232220').setFontColor('#F2C14E').setWrap(true);
  sh.setFrozenRows(1);
  if (name === SH.C) sh.setFrozenColumns(2);
  return sh;
}

/**
 * "Documents" sheet for offline use: one live formula over Containers (newest booking first, cancelled left out).
 * The app never writes here, so it costs nothing at runtime; re-written by setup() so column moves are picked up.
 */
function documentsSheet_(ss) {
  var sh = ss.getSheetByName('Documents') || ss.insertSheet('Documents');
  var hdr = ss.getSheetByName(SH.C).getRange(1, 1, 1, ss.getSheetByName(SH.C).getLastColumn()).getValues()[0];
  var colOf = function (key) { var lbl = containerCols_().filter(function (c) { return c[0] === key; })[0][1]; return 'Containers!' + colA1_(hdr.indexOf(lbl) + 1) + '2:' + colA1_(hdr.indexOf(lbl) + 1); };
  var cols = [['Booking Date', 'createdAt'], ['Line', 'line'], ['Vessel', 'vessel'], ['Party Name', 'party'], ['Destination', 'destination'], ['Booking No.', 'bookingNo'],
    ['Container No.', 'containerNo'], ['Shipping Bill No.', 'sbNo'], ['Photo of SB', 'sbPhoto'], ['Invoice No.', 'invoiceNo'], ['Photo of Invoice', 'invPhoto'], ['BL No.', 'blNo'], ['Photo of BL', 'blPhoto'],
    ['Stuffing /dispatch', null, 'ARRAYFORMULA(IF(' + colOf('s7_at') + '<>"","Done","Pending"))']]; // dispatch (S7, shown as step 6) done?
  sh.clear();
  sh.getRange(1, 1).setFormula('={' + cols.map(function (c) { return '"' + c[0] + '"'; }).join(',') + ';IFERROR(SORT(FILTER({' + cols.map(function (c) { return c[2] || colOf(c[1]); }).join(',') + '},' +
    colOf('id') + '<>"",' + colOf('status') + '<>"CANCELLED"),1,FALSE),"")}');
  sh.getRange(1, 1, 1, cols.length).setFontWeight('bold').setBackground('#232220').setFontColor('#F2C14E');
  sh.getRange('A2:A').setNumberFormat('dd-mmm-yyyy');
  sh.setFrozenRows(1);
}

function colA1_(n) { var s = ''; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }

function uploadFolder_() {
  var P = PropertiesService.getScriptProperties(), id = P.getProperty('FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  var f = DriveApp.createFolder('Container Tracker — Uploads');
  P.setProperty('FOLDER_ID', f.getId());
  return f;
}

function installTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (['cronTick', 'onSheetChange'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('cronTick').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('onSheetChange').forSpreadsheet(ss_()).onChange().create();
}

/** Simple trigger: someone edited a cell by hand → drop caches so the app reloads it. */
function onEdit(e) {
  try {
    var n = e && e.range && e.range.getSheet().getName();
    if ([SH.C, SH.U, SH.G, SH.A, SH.F, SH.N].indexOf(n) < 0) return;
    reloadAll_();
  } catch (err) {}
}

/** Installable trigger: rows/columns deleted, inserted or sorted by hand (onEdit does not fire for these). */
function onSheetChange(e) {
  try { if (!e || e.changeType !== 'EDIT') reloadAll_(); } catch (err) {} // plain cell edits are already handled by onEdit
}

/* ================================================================ auth */

function hash_(pw, salt) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + pw, Utilities.Charset.UTF_8));
}
function newUserObj_(username, name, role, pw, steps, mobile) {
  var salt = Utilities.getUuid().slice(0, 12);
  return {
    id: 'U' + Utilities.getUuid().slice(0, 8).toUpperCase(), username: username.toLowerCase(), name: name, role: role,
    mobile: mobile || '', telegramChatId: '', steps: steps || [], active: true, mustChange: true,
    passHash: hash_(pw, salt), salt: salt, linkCode: '', createdAt: new Date()
  };
}
function sign_(s) {
  var sec = PropertiesService.getScriptProperties().getProperty('SECRET');
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, sec)).replace(/=+$/, '');
}
function makeToken_(u) {
  var exp = Date.now() + 30 * 864e5, body = u.id + '.' + exp;
  return body + '.' + sign_(body + '.' + String(u.passHash).slice(0, 10));
}
function auth_(token) {
  var p = String(token || '').split('.');
  if (p.length !== 3 || Number(p[1]) < Date.now()) throw new Error('AUTH');
  var u = userById_(p[0]);
  if (!u || !u.active) throw new Error('AUTH');
  if (sign_(p[0] + '.' + p[1] + '.' + String(u.passHash).slice(0, 10)) !== p[2]) throw new Error('AUTH');
  return u;
}
function isAdmin_(u) { return u.role === 'admin'; }
function can_(u, stepKey) { return isAdmin_(u) || u.steps.indexOf(stepKey) >= 0; }
function need_(ok, msg) { if (!ok) throw new Error(msg || 'You are not allowed to do this.'); }

function withLock_(fn) {
  var l = LockService.getScriptLock();
  if (!l.tryLock(25000)) throw new Error('Server is busy — please try again.');
  try {
    _list = null;
    var r = fn();
    flushLog_();
    SpreadsheetApp.flush();
    return r;
  } catch (e) { _logBuf = []; throw e; }
  finally { l.releaseLock(); }
}

/* ================================================================ session API */

function login(username, password) {
  var u = userByName_(username);
  if (!u || !u.active || hash_(String(password || ''), u.salt) !== u.passHash) throw new Error('Invalid username or password.');
  var token = makeToken_(u);
  return { token: token, boot: boot(token) };
}

/** App open. With `since` (browser already has a cached snapshot) only the delta is returned. */
function boot(token, since) {
  var u = auth_(token);
  countVisit_(u);
  if (since) { var r = sync(token, since); if (!r.same) return r; }
  return payload_(u, !since, since);
}

/** Cheap poll: returns nothing heavy if nothing changed since `since`. */
function sync(token, since) {
  var u = auth_(token), P = PropertiesService.getScriptProperties(), now = Date.now(); // stamp BEFORE reading VER, or a write landing in between is never sent
  var ver = Number(P.getProperty('VER') || 0), full = Number(P.getProperty('FULL') || 0);
  since = Number(since) || 0;
  if (ver && ver < since) return { same: true, now: now };
  if (full >= since) return payload_(u, true);
  return payload_(u, false, since);
}

function payload_(u, full, since) {
  var now = Date.now(), list = loadContainers_();
  // 60s overlap: updatedAt is stamped before a (possibly slow) sheet write finishes
  var cs = full ? list.filter(function (c) { return ctHot(c, now); }) : list.filter(function (c) { return (c.updatedAt || 0) >= since - 60000; });
  var cut = now - 14 * 864e5;
  return {
    full: !!full, now: now,
    me: { id: u.id, username: u.username, name: u.name, role: u.role, mobile: u.mobile, steps: u.steps, tg: !!u.telegramChatId, mustChange: u.mustChange },
    users: loadUsers_().map(publicUser_),
    rules: getRules_(),
    settings: getSettings_(),
    containers: cs,
    approvals: loadApprovals_().filter(function (a) { return a.status === 'PENDING' || (a.decidedAt || 0) > cut || (a.createdAt || 0) > cut; }),
    url: appUrl_(), build: buildId_()
  };
}

// ponytail: no lock — app open never waits behind a save; two opens in the same ms may lose one count
/** Old closed / cancelled files — loaded only when the browser asks (Closed tab, analytics, direct link). */
function getArchive(token) {
  auth_(token);
  var now = Date.now();
  return loadContainers_().filter(function (c) { return !ctHot(c, now); });
}

function countVisit_(u) {
  var P = PropertiesService.getScriptProperties(), k = 'VIS_' + Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var m = JSON.parse(P.getProperty(k) || '{}');
  m[u.id] = (m[u.id] || 0) + 1;
  P.setProperty(k, JSON.stringify(m));
}

/* ================================================================ pipeline API */

function norm_(key, v) {
  var f = DEF.fields[key];
  if (!f) throw new Error('Unknown field ' + key);
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') v = v.trim();
  if (v === '') return '';
  switch (f.t) {
    case 'date': case 'datetime':
      var t = typeof v === 'number' ? v : new Date(v).getTime();
      if (isNaN(t)) throw new Error('Invalid date for ' + f.l);
      return t;
    case 'money':
      var n = Number(String(v).replace(/[,₹\s]/g, ''));
      if (isNaN(n)) throw new Error('Invalid amount for ' + f.l);
      return n;
    case 'int':
      var i = parseInt(v, 10);
      if (isNaN(i)) throw new Error('Invalid number for ' + f.l);
      return i;
    case 'cur':
      if (v !== 'USD' && v !== 'INR') throw new Error('Currency must be USD or INR.');
      return v;
    case 'select':
      if (DEF[f.opts || 'locations'].indexOf(String(v)) < 0) throw new Error('Pick a valid ' + f.l);
      return String(v);
    case 'file':
      v = String(v);
      if (!/^https:\/\/\S+$/.test(v)) throw new Error(f.l + ' must be an https:// link.'); // blocks javascript: links (stored XSS)
      return v;
    default:
      v = String(v);
      return f.up ? v.toUpperCase() : v;
  }
}
function same_(a, b) { return String(a === undefined ? '' : a) === String(b === undefined ? '' : b); }
function label_(c) { return c.containerNo || ('#' + c.seq + ' of ' + (c.numContainers || '?') + ' · ' + (c.bookingNo || '')); }

/**
 * The highest booking and container numbers already on the Containers tab.
 *
 * The next ids come from two counters (SEQ_B, SEQ_C) kept beside the data, not
 * in it. When the tab arrives without them — the sheet imported into a fresh
 * server, a backup of the tab restored — the counters start again from zero
 * and every new booking is handed an id an older container already has. Each
 * lookup by id then finds the OLDER container: a step saved on the new one
 * lands on the old one, or is refused as "This step is not open" when the old
 * one is finished. So a new id is always taken past both the counter and
 * whatever the tab already holds.
 */
function seqFloor_(list) {
  var b = 0, c = 0;
  (list || []).forEach(function (o) {
    var m = /^CT0*(\d+)$/.exec(String(o.id || ''));
    if (m && Number(m[1]) > c) c = Number(m[1]);
    m = /^B0*(\d+)$/.exec(String(o.bookingId || ''));
    if (m && Number(m[1]) > b) b = Number(m[1]);
  });
  return { b: b, c: c };
}

/**
 * Give every container an id of its own, and every booking a booking id of
 * its own. For the rows that came to share one while the counters were behind
 * the data (see seqFloor_).
 *
 * The EARLIER row keeps the id: it is the older container, the one links,
 * messages and the history already point at. Each later row with the same
 * Container ID is given the next free one. Rows that share a Booking ID but
 * not a booking number are two bookings: the later booking is given the next
 * free booking id, all its containers together.
 *
 * Only those two cells of those rows are written, straight to their row —
 * not through saveContainers_, which finds a row by its id and so cannot
 * tell two rows with one id apart. History, follow-ups and approvals that
 * carry the later booking's own number move to the new id with it; anything
 * else stays with the older container, which is what it was really done to.
 *
 * Safe to run at any time and as often as wanted: with nothing shared, it
 * reads the tab and changes nothing.
 */
function fixDuplicateIds_() {
  return withLock_(function () {
    var sh = sheet_(SH.C);
    if (!sh || sh.getLastRow() < 2) return { containers: [], bookings: [] };
    cacheDrop_('C'); _list = null;                       // the sheet itself, not a copy
    var list = loadContainers_(), hdr = headerKeys_(sh), idCol = 0, bCol = 0;
    hdr.forEach(function (c, i) { if (c && c[0] === 'id') idCol = i + 1; if (c && c[0] === 'bookingId') bCol = i + 1; });
    if (!idCol || !bCol) return { containers: [], bookings: [] };
    var P = PropertiesService.getScriptProperties(), floor = seqFloor_(list);
    var bSeq = Math.max(Number(P.getProperty('SEQ_B') || 0), floor.b), cSeq = Math.max(Number(P.getProperty('SEQ_C') || 0), floor.c);
    var movedC = [], movedB = [];

    var byBooking = {}, order = [];
    list.forEach(function (o) {
      if (!o.bookingId) return;
      if (!byBooking[o.bookingId]) { byBooking[o.bookingId] = []; order.push(o.bookingId); }
      byBooking[o.bookingId].push(o);
    });
    order.forEach(function (bid) {
      var rows = byBooking[bid], first = String(rows[0].bookingNo || ''), given = {};
      rows.forEach(function (o) {
        var no = String(o.bookingNo || '');
        if (no === first || !no) return;
        if (!given[no]) { bSeq++; given[no] = 'B' + ('00000' + bSeq).slice(-5); movedB.push({ from: bid, to: given[no], bookingNo: no }); }
        o.bookingId = given[no];
        sh.getRange(o._r, bCol).setValue(o.bookingId);
      });
    });

    var seen = {};
    list.forEach(function (o) {
      var id = String(o.id || '');
      if (!id) return;
      if (!seen[id]) { seen[id] = o; return; }
      cSeq++;
      var to = 'CT' + ('000000' + cSeq).slice(-6);
      movedC.push({ from: id, to: to, bookingNo: String(o.bookingNo || ''), other: String(seen[id].bookingNo || ''), since: Number(o.createdAt) || 0 });
      o.id = to;
      sh.getRange(o._r, idCol).setValue(to);
      log_('EDIT', o, null, 'Container ID changed from ' + id + ' to ' + to + ': an older container (booking ' + (seen[id].bookingNo || '?') + ') already had ' + id);
    });

    if (movedC.length) {
      /* What was written about the later container under the shared id: the
         rows that carry ITS booking number, from its creation on. */
      var relink = function (name, idAt, noAt, whenAt) {
        var t = sheet_(name);
        if (!t || t.getLastRow() < 2) return;
        var rows = t.getRange(2, 1, t.getLastRow() - 1, Math.max(idAt, noAt, whenAt)).getValues();
        rows.forEach(function (row, i) {
          var id = String(row[idAt - 1] || ''), no = String(row[noAt - 1] || '');
          if (!id || !no) return;
          var w = row[whenAt - 1], when = w instanceof Date ? w.getTime() : Number(w) || 0;
          movedC.forEach(function (m) {
            if (m.from === id && m.bookingNo && m.bookingNo === no && m.bookingNo !== m.other && (!when || when >= m.since - 60000)) {
              t.getRange(i + 2, idAt).setValue(m.to);
            }
          });
        });
      };
      relink(SH.L, LOG_COLS.indexOf('Container ID') + 1, LOG_COLS.indexOf('Booking No') + 1, LOG_COLS.indexOf('Timestamp') + 1);
      relink(SH.A, APPR_COLS.indexOf('containerId') + 1, APPR_COLS.indexOf('bookingNo') + 1, APPR_COLS.indexOf('createdAt') + 1);
      relink(SH.F, FU_COLS.indexOf('containerId') + 1, FU_COLS.indexOf('bookingNo') + 1, FU_COLS.indexOf('createdAt') + 1);
    }
    if (movedC.length || movedB.length || bSeq !== Number(P.getProperty('SEQ_B') || 0) || cSeq !== Number(P.getProperty('SEQ_C') || 0)) {
      P.setProperties({ SEQ_B: String(bSeq), SEQ_C: String(cSeq) });
    }
    if (movedC.length || movedB.length) reloadAll_();    // every phone takes a full fresh copy
    return { containers: movedC, bookings: movedB };
  });
}

/**
 * The "Current Step" column says where each container stands. The app writes
 * it whenever it saves a container. A value typed straight into the sheet
 * (Raw data, the Claude connector, an undo there) can change where a container
 * stands without the app saving it, and the column would go on saying what it
 * said before.
 *
 * This works the column out again for the given sheet rows (all rows when
 * none are given) and writes only the cells that differ. Nothing else of a
 * row is touched.
 */
function restage_(rows) {
  return withLock_(function () {
    var sh = sheet_(SH.C);
    if (!sh || sh.getLastRow() < 2) return { changed: 0 };
    cacheDrop_('C'); _list = null;                       // the sheet itself, not a copy
    var list = loadContainers_(), hdr = headerKeys_(sh), col = 0, rules = getRules_(), now = Date.now(), n = 0;
    hdr.forEach(function (c, i) { if (c && c[0] === 'stage') col = i + 1; });
    if (!col) return { changed: 0 };
    var only = null;
    if (rows && rows.length) { only = {}; rows.forEach(function (r) { only[Number(r)] = 1; }); }
    list.forEach(function (c) {
      if (only && !only[c._r]) return;
      var st = ctState(c, rules, now);
      var stage = c.status && c.status !== 'ACTIVE' ? c.status : (st.cur ? DEF.byN[st.cur].no + ' · ' + DEF.byN[st.cur].name : 'Pipeline complete');
      if (String(c.stage === undefined ? '' : c.stage) !== stage) { sh.getRange(c._r, col).setValue(stage); c.stage = stage; n++; }
    });
    if (n) reloadAll_();                                 // every phone takes the fresh copy
    return { changed: n };
  });
}

function createBooking(token, d, force) {
  var u = auth_(token);
  need_(can_(u, 'S1'), 'Only users assigned to “Booking Details” can create bookings.');
  var vals = {};
  DEF.byN[1].fields.forEach(function (k) { vals[k] = stepVal_(k, d[k], ''); }); // booking fields + S.I / gate-in cut-offs (future-only)
  need_(vals.numContainers >= 1 && vals.numContainers <= 200, 'No. of containers must be between 1 and 200.');
  return withLock_(function () {
    var list = loadContainers_();
    if (!force) {
      var dup = list.filter(function (c) { return c.bookingNo === vals.bookingNo && c.status !== 'CANCELLED'; });
      if (dup.length) return { confirm: 'Booking ' + vals.bookingNo + ' already exists with ' + dup.length + ' container(s). Create another booking with the same number?' };
    }
    var now = Date.now(), P = PropertiesService.getScriptProperties(), floor = seqFloor_(list);
    var bSeq = Math.max(Number(P.getProperty('SEQ_B') || 0), floor.b) + 1, cSeq = Math.max(Number(P.getProperty('SEQ_C') || 0), floor.c);
    var bookingId = 'B' + ('00000' + bSeq).slice(-5), made = [];
    for (var i = 1; i <= vals.numContainers; i++) {
      cSeq++;
      var c = { id: 'CT' + ('000000' + cSeq).slice(-6), bookingId: bookingId, seq: i, status: 'ACTIVE', createdAt: now, createdBy: u.name, s1_at: now, s1_by: u.name };
      Object.keys(vals).forEach(function (k) { c[k] = vals[k]; });
      made.push(c);
    }
    P.setProperties({ SEQ_B: String(bSeq), SEQ_C: String(cSeq) });
    saveContainers_(made);
    made.forEach(function (c) { log_('BOOKING', c, u, 'Booking created (' + c.seq + ' of ' + c.numContainers + ')'); });
    queueNext_(made);
    return { containers: made };
  });
}

/** Normalise one step value and enforce "required" + "not in the past" (shared by bookings and steps). */
function stepVal_(k, raw, prefix) {
  var v = norm_(k, raw), f = DEF.fields[k];
  if (f.req && v === '') throw new Error(prefix + f.l + ' is required.');
  if (v !== '' && !f.past && (f.t === 'date' || f.t === 'datetime')) { // today/future (date) or from now on (datetime, 10-min grace)
    var today = new Date(); today.setHours(0, 0, 0, 0);
    if (v < (f.t === 'date' ? today.getTime() : Date.now() - 600000)) throw new Error(prefix + f.l + ' cannot be in the past.');
  }
  return v;
}

/** "New task" to whoever owns each container's next open step. */
function queueNext_(cs) {
  var rules = getRules_(), now = Date.now(), by = {};
  cs.forEach(function (c) { var cur = ctState(c, rules, now).cur; if (cur) (by[cur] = by[cur] || []).push(c); });
  Object.keys(by).forEach(function (n) { queueTask_('S' + n, by[n]); });
}

function addContainer(token, bookingId) {
  var u = auth_(token);
  need_(can_(u, 'S1'));
  return withLock_(function () {
    var list = loadContainers_(), sib = list.filter(function (c) { return c.bookingId === bookingId; });
    need_(sib.length, 'Booking not found.');
    var P = PropertiesService.getScriptProperties(), now = Date.now();
    var cSeq = Math.max(Number(P.getProperty('SEQ_C') || 0), seqFloor_(loadContainers_()).c) + 1;
    var src = sib[0], n = sib.length + 1;
    var c = { id: 'CT' + ('000000' + cSeq).slice(-6), bookingId: bookingId, seq: n, status: 'ACTIVE', createdAt: now, createdBy: u.name, s1_at: now, s1_by: u.name };
    DEF.byN[1].fields.forEach(function (k) { if (src[k] !== undefined) c[k] = src[k]; });
    P.setProperty('SEQ_C', String(cSeq));
    sib.forEach(function (s) { s.numContainers = n; });
    c.numContainers = n;
    saveContainers_(sib.concat([c]));
    log_('BOOKING', c, u, 'Container added to booking (now ' + n + ')');
    queueNext_([c]);
    return { containers: sib.concat([c]) };
  });
}

function completeStep(token, id, n, values, applyBooking, force) {
  var u = auth_(token);
  n = Number(n);
  var step = DEF.byN[n];
  need_(step && !step.gone, 'Invalid step.');
  need_(can_(u, step.key), 'You are not assigned to “' + step.name + '”.');
  values = values || {};
  var vals = {};
  // step 1 here = an older container filling its missing S.I / gate-in cut-offs (the booking itself already exists)
  (n === 1 ? DEF.byN[4].moved : step.fields).forEach(function (k) { vals[k] = stepVal_(k, values[k], ''); });
  var conf = {};
  (step.confirm || []).forEach(function (k) { conf[k] = norm_(k, values[k]); });
  return withLock_(function () {
    var list = loadContainers_(), c = findContainer_(id), rules = getRules_(), now = Date.now();
    need_(c.status === 'ACTIVE', 'This container is ' + c.status + '.');
    var st = ctState(c, rules, now);
    need_(st.cur === n, 'This step is not open. Current step: ' + (st.cur ? DEF.byN[st.cur].name : 'none') + '.');
    (step.confirm || []).forEach(function (k) { // older containers that never had it must pick one now
      need_(conf[k] !== '' || (c[k] !== undefined && c[k] !== ''), DEF.fields[k].l + ' is required.');
    });
    if (vals.containerNo && !force) {
      var dup = list.filter(function (o) { return o.id !== c.id && o.containerNo === vals.containerNo && o.status === 'ACTIVE'; })[0];
      if (dup) return { confirm: 'Container ' + vals.containerNo + ' is already active under booking ' + dup.bookingNo + '. Save anyway?' };
    }
    var targets = [c];
    if (applyBooking && step.bulk) {
      list.forEach(function (o) {
        if (o.id !== c.id && o.bookingId === c.bookingId && o.status === 'ACTIVE' && ctState(o, rules, now).cur === n) targets.push(o);
      });
    }
    targets.forEach(function (t) {
      var due = ctDue(t, n, rules);
      Object.keys(vals).forEach(function (k) { if (vals[k] === '') delete t[k]; else t[k] = vals[k]; });
      // cut-offs filled after the booking → stamped where old step 4 kept them, so later deadlines count as before
      var at = n === 1 ? 4 : n; // the booking keeps its original timestamp
      t['s' + at + '_at'] = now; t['s' + at + '_by'] = u.name; if (due) t['s' + at + '_due'] = due;
      log_('STEP', t, u, 'Completed: ' + step.name + (due && now > due ? ' (LATE)' : ''), '', Object.keys(vals).filter(function (k) { return vals[k] !== ''; })
        .map(function (k) { return DEF.fields[k].l + ': ' + fmtVal_(vals[k], k); }).join(' | '));
    });
    saveContainers_(targets);
    // confirm fields (e.g. stuffing factory at step 6): unchanged → nothing; changed → correction via the normal
    // edit path (empty before → saved, filled → admin approval, admin → saved)
    var corr = {};
    (step.confirm || []).forEach(function (k) { if (conf[k] !== '' && !same_(conf[k], c[k])) corr[k] = conf[k]; });
    var made = Object.keys(corr).length ? saveFieldsLocked_(u, c.id, corr, 'Corrected at ' + step.name).approvals : [];
    queueNext_(targets);
    if (n === 10) { queueTask_('DOCS', targets); queueTask_('TRACK', targets); } // follow-on tasks open at gate-in
    return { containers: targets, approvals: made };
  });
}

/** Edit fields. Empty → saved directly. Already filled → sent to admin for approval (admins save directly). */
function saveFields(token, id, changes, reason) {
  var u = auth_(token);
  return withLock_(function () { return saveFieldsLocked_(u, id, changes, reason); });
}

function saveFieldsLocked_(u, id, changes, reason) {
  var list = loadContainers_(), c = findContainer_(id), changed = {}, made = [];
  var admin = isAdmin_(u), pend = loadApprovals_();
  need_(c.status === 'ACTIVE' || admin, 'This container is ' + c.status + ' — only admin can edit it.');
  Object.keys(changes || {}).forEach(function (k) {
    var f = DEF.fields[k];
    need_(f && !f.ro, 'Field cannot be edited: ' + k);
    need_(can_(u, f.own) || (f.also && can_(u, f.also)), 'You are not allowed to edit “' + f.l + '”.');
    var sn = /^S(\d+)$/.exec(f.own);
    if (sn && !admin) need_(c['s' + sn[1] + '_at'], 'Complete “' + DEF.byN[sn[1]].name + '” first.');
    var nv = norm_(k, changes[k]), ov = c[k] === undefined ? '' : c[k];
    if (same_(nv, ov)) return;
    if (ov === '' || admin) {
      var targets = f.own === 'S1' ? list.filter(function (o) { return o.bookingId === c.bookingId; }) : [c];
      targets.forEach(function (t) {
        var old = t[k] === undefined ? '' : t[k];
        if (nv === '') delete t[k]; else t[k] = nv;
        changed[t.id] = t;
        log_('EDIT', t, u, f.l + (admin && ov !== '' ? ' (admin edit)' : ''), old, nv, k);
      });
    } else {
      var a = pend.filter(function (x) { return x.status === 'PENDING' && x.containerId === c.id && x.field === k; })[0] || {};
      a.id = a.id || uid_('R');
      a.createdAt = Date.now(); a.containerId = c.id; a.containerLabel = label_(c); a.bookingNo = c.bookingNo || '';
      a.field = k; a.fieldLabel = f.l; a.oldValue = ov; a.newValue = nv; a.reason = reason || '';
      a.requestedBy = u.name; a.status = 'PENDING'; a.decidedBy = ''; a.decidedAt = ''; a.note = '';
      saveApproval_(a);
      made.push(a);
      log_('REQUEST', c, u, 'Change requested: ' + f.l + (reason ? ' — ' + reason : ''), ov, nv, k);
    }
  });
  // mark documents complete
  if (!c.docs_at && c.sbNo && c.sbPhoto && c.blNo && c.blPhoto) { c.docs_at = Date.now(); c.docs_by = u.name; changed[c.id] = c; log_('STEP', c, u, 'Shipping Bill & BL documents completed'); }
  var out = Object.keys(changed).map(function (k) { return changed[k]; });
  saveContainers_(out);
  if (made.length) queueApprovalNotice_(made, u);
  if (changed[c.id] && c.arrivalDate && changes.arrivalDate !== undefined && ctState(c, getRules_(), Date.now()).extra.some(function (x) { return x.k === 'CHARGES'; }))
    queueTask_('CHARGES', [c]); // Actual Arrival Date just filled → charges task opens
  return { containers: out, approvals: made };
}

/** Charges owner confirms there are no extra charges — closes the Charges task. Gone once any amount exists. */
function markNoCharges(token, id) {
  var u = auth_(token);
  need_(can_(u, 'CHARGES'), 'Only the person assigned to Charges & Expenses can mark this.');
  return withLock_(function () {
    var c = findContainer_(id);
    need_(c.status === 'ACTIVE', 'This container is ' + c.status + '.');
    need_(!DEF.moneyKeys.some(function (k) { return c[k] !== undefined && c[k] !== ''; }), 'Charges are already logged on this container.');
    need_(!c.chg_none_at, 'Already marked.');
    c.chg_none_at = Date.now(); c.chg_none_by = u.name;
    saveContainers_([c]);
    log_('STEP', c, u, 'Marked: no extra charges on this container');
    return { containers: [c] };
  });
}

function uploadFile(token, id, key, fileName, mime, b64, reason) {
  var u = auth_(token), f = DEF.fields[key];
  need_(f && f.t === 'file', 'Not a file field.');
  need_(can_(u, f.own), 'You are not allowed to upload “' + f.l + '”.');
  var c = findContainer_(id);
  var ext = (String(fileName).match(/\.(\w{1,5})$/) || [, mime === 'application/pdf' ? 'pdf' : 'jpg'])[1];
  var name = (c.containerNo || c.id) + '_' + key + '_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd_HHmmss') + '.' + ext;
  var file = uploadFolder_().createFile(Utilities.newBlob(Utilities.base64Decode(b64), mime || 'application/octet-stream', name));
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  var ch = {}; ch[key] = file.getUrl();
  return withLock_(function () { return saveFieldsLocked_(u, id, ch, reason); });
}

function getHistory(token, id) {
  auth_(token);
  return historyFor_(String(id));
}

/* ================================================================ approvals */

function decideApproval(token, apprId, approve, note) {
  var u = auth_(token);
  need_(isAdmin_(u), 'Only admin can approve changes.');
  return withLock_(function () {
    var a = loadApprovals_().filter(function (x) { return x.id === apprId; })[0];
    need_(a && a.status === 'PENDING', 'This request was already handled.');
    var out = [];
    if (approve) {
      var list = loadContainers_(), c = findContainer_(a.containerId), f = DEF.fields[a.field];
      var targets = f.own === 'S1' ? list.filter(function (o) { return o.bookingId === c.bookingId; }) : [c];
      targets.forEach(function (t) {
        var old = t[a.field];
        if (a.newValue === '' || a.newValue === null) delete t[a.field]; else t[a.field] = a.newValue;
        log_('APPROVED', t, u, f.l + ' change by ' + a.requestedBy + ' approved', old, a.newValue, a.field);
      });
      if (!c.docs_at && c.sbNo && c.sbPhoto && c.blNo && c.blPhoto) { c.docs_at = Date.now(); c.docs_by = a.requestedBy; }
      saveContainers_(targets);
      out = targets;
    } else {
      log_('REJECTED', findContainer_(a.containerId), u, a.fieldLabel + ' change by ' + a.requestedBy + ' rejected' + (note ? ' — ' + note : ''), a.oldValue, a.newValue, a.field);
    }
    a.status = approve ? 'APPROVED' : 'REJECTED'; a.decidedBy = u.name; a.decidedAt = Date.now(); a.note = note || '';
    saveApproval_(a);
    var req = loadUsers_().filter(function (x) { return x.name === a.requestedBy; })[0];
    if (req && req.telegramChatId) queueMsg_(req.telegramChatId, (approve ? '✅' : '❌') + ' Your change to <b>' + escH_(a.fieldLabel) + '</b> on ' + escH_(a.containerLabel) + ' was <b>' + a.status.toLowerCase() + '</b> by ' + escH_(u.name) + (note ? '\n“' + escH_(note) + '”' : ''));
    return { containers: out, approval: a };
  });
}

function withdrawApproval(token, apprId) {
  var u = auth_(token);
  return withLock_(function () {
    var a = loadApprovals_().filter(function (x) { return x.id === apprId; })[0];
    need_(a && a.status === 'PENDING', 'Request not pending.');
    need_(a.requestedBy === u.name || isAdmin_(u));
    a.status = 'WITHDRAWN'; a.decidedBy = u.name; a.decidedAt = Date.now();
    saveApproval_(a);
    return { approval: a };
  });
}

/* ================================================================ admin: container status */

function setStatus(token, id, status, note, force) {
  var u = auth_(token);
  need_(isAdmin_(u), 'Only admin can close or cancel a container.');
  need_(['ACTIVE', 'CLOSED', 'CANCELLED'].indexOf(status) >= 0, 'Bad status.');
  if (status === 'CANCELLED') need_(String(note || '').trim(), 'Give a reason for cancelling.');
  return withLock_(function () {
    var c = findContainer_(id);
    if (status === 'CLOSED' && !force) {
      var w = [];
      if (!c.s10_at) w.push('pipeline is not complete (no Gate-In)');
      if (!(c.sbNo && c.sbPhoto && c.blNo && c.blPhoto)) w.push('Shipping Bill / BL documents are incomplete');
      if (w.length) return { confirm: 'This container ' + w.join(' and ') + '. Close it anyway?' };
    }
    var old = c.status;
    c.status = status; c.statusAt = Date.now(); c.statusBy = u.name; c.statusNote = note || '';
    saveContainers_([c]);
    log_('STATUS', c, u, 'Status → ' + status + (note ? ' — ' + note : ''), old, status);
    if (status !== 'ACTIVE') PropertiesService.getScriptProperties().deleteProperty('NF_' + c.id);
    return { containers: [c] };
  });
}

/**
 * Admin: remove a whole booking (all its containers) from the Containers sheet — for bookings made by mistake.
 * History stays in the Log sheet; pending change requests on those containers are withdrawn. Every app reloads.
 */
function deleteBooking(token, bookingId, confirmNo) {
  var u = auth_(token);
  need_(isAdmin_(u), 'Only admin can delete a booking.');
  return withLock_(function () {
    var cs = loadContainers_().filter(function (c) { return c.bookingId === bookingId; });
    need_(cs.length, 'Booking not found — it may already be deleted.');
    need_(String(confirmNo || '').trim().toUpperCase() === String(cs[0].bookingNo).toUpperCase(), 'Booking number did not match — nothing was deleted.');
    var sh = sheet_(SH.C);
    fixRows_(sh, cs); // real rows right now, even if someone edited the sheet
    var rows = cs.map(function (c) { return c._r; }).sort(function (a, b) { return b - a; });
    for (var i = 0; i < rows.length;) { // delete bottom-up, contiguous runs in one call
      var j = i; while (j + 1 < rows.length && rows[j + 1] === rows[j] - 1) j++;
      sh.deleteRows(rows[j], j - i + 1);
      i = j + 1;
    }
    loadApprovals_().filter(function (a) { return a.status === 'PENDING' && cs.some(function (c) { return c.id === a.containerId; }); })
      .forEach(function (a) { a.status = 'WITHDRAWN'; a.decidedBy = u.name; a.decidedAt = Date.now(); a.note = 'Booking deleted'; saveApproval_(a); });
    cs.forEach(function (c) { log_('DELETED', c, u, 'Booking ' + c.bookingNo + ' deleted by admin (container ' + c.seq + ' of ' + cs.length + ')'); });
    reloadAll_();
    return { deleted: cs.map(function (c) { return c.id; }) };
  });
}

/* ================================================================ admin: users / workflow / settings */

function adminData(token) {
  var u = auth_(token);
  need_(isAdmin_(u));
  var P = PropertiesService.getScriptProperties();
  return {
    users: loadUsers_().map(function (x) {
      return { id: x.id, username: x.username, name: x.name, role: x.role, mobile: x.mobile, telegramChatId: x.telegramChatId, steps: x.steps, active: x.active, mustChange: x.mustChange };
    }),
    rules: getRules_(), settings: getSettings_(),
    tgSet: !!P.getProperty('TG_TOKEN'), url: appUrl_(),
    triggers: ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'cronTick'; }).length,
    sheetUrl: ss_().getUrl()
  };
}

function saveUserAdmin(token, d) {
  var me = auth_(token);
  need_(isAdmin_(me));
  return withLock_(function () {
    _users = null;
    var uname = String(d.username || '').toLowerCase().trim();
    need_(/^[a-z0-9._-]{3,}$/.test(uname), 'Username: at least 3 characters (letters, numbers, . _ -).');
    need_(String(d.name || '').trim(), 'Name is required.');
    need_(DEF.roles[d.role], 'Pick a role.');
    var clash = userByName_(uname);
    var u = d.id ? userById_(d.id) : null;
    if (clash && (!u || clash.id !== u.id)) throw new Error('Username already taken.');
    if (!u) {
      need_(String(d.password || '').length >= 6, 'Password must be at least 6 characters.');
      u = newUserObj_(uname, d.name, d.role, d.password, [], d.mobile);
    } else if (d.password) {
      need_(String(d.password).length >= 6, 'Password must be at least 6 characters.');
      u.salt = Utilities.getUuid().slice(0, 12); u.passHash = hash_(d.password, u.salt); u.mustChange = true;
    }
    if (u.id === me.id) { need_(d.role === 'admin' && d.active !== false, 'You cannot remove your own admin access.'); }
    u.username = uname; u.name = String(d.name).trim(); u.role = d.role;
    u.mobile = String(d.mobile || '').trim(); u.telegramChatId = String(d.telegramChatId || '').trim();
    var before = u.steps || [];
    u.steps = (d.steps || []).filter(function (s) { return DEF.stepKeys.indexOf(s) >= 0; });
    u.active = d.active !== false;
    saveUser_(u);
    queueAssigned_(u, u.steps.filter(function (s) { return before.indexOf(s) < 0; }));
    log_('ADMIN', null, me, 'User saved: ' + u.username + ' (' + u.role + ', steps: ' + u.steps.join(',') + ')');
    return adminData(token);
  });
}

function setStepAssignees(token, stepKey, userIds) {
  var me = auth_(token);
  need_(isAdmin_(me));
  need_(DEF.stepKeys.indexOf(stepKey) >= 0, 'Unknown step.');
  return withLock_(function () {
    _users = null;
    loadUsers_().forEach(function (u) {
      var has = u.steps.indexOf(stepKey) >= 0, want = userIds.indexOf(u.id) >= 0;
      if (has === want) return;
      u.steps = want ? u.steps.concat([stepKey]) : u.steps.filter(function (s) { return s !== stepKey; });
      saveUser_(u);
      if (want) queueAssigned_(u, [stepKey]);
    });
    log_('ADMIN', null, me, 'Assignees for ' + stepKey + ' set');
    return adminData(token);
  });
}

function saveRules(token, rules) {
  var me = auth_(token);
  need_(isAdmin_(me));
  var out = {};
  Object.keys(DEF.defaultRules).forEach(function (k) {
    var r = rules[k] || DEF.defaultRules[k];
    var src = r.src === 'field' && !DEF.side[k] ? 'field' : 'after';
    if (src === 'field') need_(DEF.deadlineFields.indexOf(r.field) >= 0, 'Pick a date field for ' + k);
    out[k] = { src: src, field: src === 'field' ? r.field : '', hours: Number(r.hours) || 0 };
  });
  return withLock_(function () {
    setCfg_('rules', out);
    bumpVersion_();
    PropertiesService.getScriptProperties().setProperty('FULL', String(Date.now()));
    log_('ADMIN', null, me, 'Deadline rules updated');
    return adminData(token);
  });
}

function saveSettings(token, s, tgToken) {
  var me = auth_(token);
  need_(isAdmin_(me));
  return withLock_(function () {
    var cur = loadCfg_().settings || {};
    ['remindBeforeHours', 'escalateRepeatHours', 'quietStart', 'quietEnd'].forEach(function (k) { if (s[k] !== undefined && s[k] !== '') cur[k] = Number(s[k]); });
    ['notifyAdminOnDelay', 'nudgeAssigneeOnOverdue'].forEach(function (k) { if (s[k] !== undefined) cur[k] = !!s[k]; });
    /* The bot token is set in the admin panel now (server/src/reports/bot.ts). */
    tgToken = '';
    if (tgToken) {
      var res = JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + tgToken + '/getMe', { muteHttpExceptions: true }).getContentText());
      need_(res.ok, 'Telegram rejected this bot token.');
      PropertiesService.getScriptProperties().setProperty('TG_TOKEN', tgToken);
      try { UrlFetchApp.fetch('https://api.telegram.org/bot' + tgToken + '/deleteWebhook', { muteHttpExceptions: true }); } catch (e) {}
      cur.botUsername = res.result.username;
    }
    setCfg_('settings', cur);
    bumpVersion_();
    log_('ADMIN', null, me, 'Settings updated');
    return adminData(token);
  });
}

function testTelegram(token, chatId) {
  var u = auth_(token);
  var id = (isAdmin_(u) && chatId) || u.telegramChatId; // non-admins can only test their own chat
  need_(id, 'No Telegram chat linked.');
  var r = tgSend_(id, '✅ <b>Container Tracker</b> test message for ' + escH_(u.name) + '.');
  need_(r && r.ok, 'Telegram error: ' + (r && r.description || 'bot token not set'));
  return true;
}

function adminInstallTriggers(token) { need_(isAdmin_(auth_(token))); installTriggers_(); return adminData(token); }
function adminRunCheck(token) { need_(isAdmin_(auth_(token))); return cronTick(true); }
function adminClearCache(token) {
  need_(isAdmin_(auth_(token)));
  reloadAll_();
  return true;
}

function getVisits(token, days) {
  var me = auth_(token);
  need_(me.role === 'admin' || me.role === 'pc');
  days = Math.min(Number(days) || 14, 60);
  var P = PropertiesService.getScriptProperties().getProperties(), out = [];
  for (var i = days - 1; i >= 0; i--) {
    var d = Utilities.formatDate(new Date(Date.now() - i * 864e5), TZ, 'yyyy-MM-dd');
    out.push({ d: d, v: JSON.parse(P['VIS_' + d] || '{}') });
  }
  return out;
}

/* ================================================================ profile */

function changePassword(token, oldPw, newPw) {
  var u = auth_(token);
  need_(hash_(String(oldPw || ''), u.salt) === u.passHash, 'Current password is wrong.');
  need_(String(newPw || '').length >= 6, 'New password must be at least 6 characters.');
  return withLock_(function () {
    _users = null;
    var x = userById_(u.id);
    x.salt = Utilities.getUuid().slice(0, 12); x.passHash = hash_(newPw, x.salt); x.mustChange = false;
    saveUser_(x);
    return { token: makeToken_(x) };
  });
}

function tgLinkCode(token) {
  var u = auth_(token), s = getSettings_();
  need_(s.botUsername, 'Admin has not connected a Telegram bot yet.');
  return withLock_(function () {
    _users = null;
    var x = userById_(u.id);
    x.linkCode = String(Math.floor(100000 + Math.random() * 900000));
    saveUser_(x);
    return { bot: s.botUsername, code: x.linkCode, url: 'https://t.me/' + s.botUsername + '?start=' + x.linkCode };
  });
}

/**
 * At sign-in: does Telegram need a step from this person? Not linked, or
 * linked but the bot cannot message them (they never pressed Start on it, for
 * instance when they connected through another app). Cached reach check.
 */
function tgNudge(token) {
  var u = auth_(token), s = getSettings_(), x = userById_(u.id);
  var ready = !!(s.botUsername && tgToken_());
  if (!ready) return { ready: false };
  if (!x.telegramChatId) return { ready: true, bot: s.botUsername, linked: false };
  var c = CacheService.getScriptCache(), k = 'tgreach_' + x.telegramChatId, hit = c.get(k), ok;
  if (hit) ok = hit === '1';
  else {
    ok = true;
    try {
      var r = JSON.parse(UrlFetchApp.fetch('https://api.telegram.org/bot' + tgToken_() + '/getChat?chat_id=' + encodeURIComponent(x.telegramChatId), { muteHttpExceptions: true }).getContentText());
      ok = !!(r && r.ok);
    } catch (e) { ok = true; }
    c.put(k, ok ? '1' : '0', ok ? 3600 : 300);
  }
  return { ready: true, bot: s.botUsername, linked: true, reach: ok };
}

function tgCheck(token) {
  var u = auth_(token);
  pollTelegram_();
  _users = null; cacheDrop_('U');
  return { linked: !!userById_(u.id).telegramChatId };
}

/* ================================================================ reminders (self reminders) */

function listReminders(token) {
  var u = auth_(token);
  return (loadCfg_().reminders || []).filter(function (r) { return r.owner === u.id; });
}
function saveReminder(token, r) {
  var u = auth_(token);
  need_(String(r.text || '').trim(), 'Write what to remind you about.');
  var at = Number(r.at);
  need_(at > 0, 'Pick a date & time.');
  return withLock_(function () { upsertReminder_(u, r, at); return listReminders(token); });
}
/** Inside a lock. Shared by the Reminders page and follow-ups. */
function upsertReminder_(u, r, at) {
  _cfg = null; cacheDrop_('G');
  var all = loadCfg_().reminders || [];
  var ex = r.id ? all.filter(function (x) { return x.id === r.id && x.owner === u.id; })[0] : null;
  var o = ex || { id: uid_('M'), owner: u.id, createdAt: Date.now() };
  o.text = String(r.text).trim(); o.at = at; o.repeat = ['none', 'daily', 'weekly'].indexOf(r.repeat) >= 0 ? r.repeat : 'none';
  o.containerId = r.containerId || ''; o.active = true;
  if (!ex) all.push(o);
  setCfg_('reminders', all.filter(function (x) { return x.active || (x.lastSent || 0) > Date.now() - 30 * 864e5; }));
  return o;
}

/* ================================================================ PC follow-ups (admin + PC only) */

function isPC_(u) { return u.role === 'pc' || u.role === 'admin'; }

function logFollowup(token, d) {
  var u = auth_(token);
  need_(isPC_(u), 'Only the process coordinator can log follow-ups.');
  need_(DEF.stepKeys.indexOf(d.step) >= 0, 'Pick the step this follow-up is for.');
  var said = String(d.said || '').trim(), remAt = Number(d.remindAt) || 0, remText = String(d.remindText || '').trim();
  need_(said, 'Write what they said.');
  if (remAt) need_(remText, 'Write what you have to do when the reminder arrives.');
  return withLock_(function () {
    var c = findContainer_(d.containerId);
    var f = { id: uid_('F'), createdAt: Date.now(), byId: u.id, byName: u.name, containerId: c.id,
      bookingNo: c.bookingNo || '', containerLabel: label_(c), step: d.step, person: String(d.person || '').trim(), said: said,
      remindAt: remAt || '', remindText: remAt ? remText : '' };
    addFollowup_(f);
    if (remAt) upsertReminder_(u, { text: remText + ' (follow-up: ' + f.containerLabel + ')', repeat: 'none', containerId: c.id }, remAt);
    return f;
  });
}

/* ================================================================ Notify: PC / admin → user (admin + PC only) */

function listNotices(token) {
  var u = auth_(token);
  need_(isPC_(u), 'Only admin and process coordinator can send notifications.');
  return loadNotices_().filter(function (n) { return isAdmin_(u) || n.byId === u.id; });
}

function saveNotice(token, d) {
  var u = auth_(token);
  need_(isPC_(u), 'Only admin and process coordinator can send notifications.');
  var to = userById_(String(d.toId || '')), text = String(d.text || '').trim(), kind = d.kind;
  need_(to && to.active, 'Pick who to notify.');
  need_(to.telegramChatId, to.name + ' has not linked Telegram yet — ask them to link it from their profile.');
  need_(text, 'Type the message.');
  need_(text.length <= 2000, 'Message is too long (max 2000 characters).');
  need_(['direct', 'scheduled', 'auto'].indexOf(kind) >= 0, 'Pick a notification type.');
  return withLock_(function () {
    cacheDrop_('N');
    var now = Date.now(), n = d.id ? loadNotices_().filter(function (x) { return x.id === d.id; })[0] : null;
    if (n) {
      need_(n.active && n.kind !== 'direct', 'This notification is already completed.');
      need_(n.byId === u.id || isAdmin_(u), 'You can only edit your own notifications.');
    } else n = { id: uid_('N'), createdAt: now, byId: u.id, byName: u.name, byRole: u.role, sentCount: 0, lastSent: '', note: '' };
    n.toId = to.id; n.toName = to.name; n.text = text; n.kind = kind; n.freq = ''; n.days = ''; n.dom = ''; n.time = '';
    if (kind === 'scheduled') {
      n.at = Number(d.at) || 0;
      need_(n.at > now - 60000, 'Pick a time in the future.');
    } else if (kind === 'auto') {
      need_(['daily', 'weekly', 'monthly'].indexOf(d.freq) >= 0, 'Pick how often.');
      need_(/^\d{1,2}:\d{2}$/.test(String(d.time || '')), 'Pick a time.');
      n.freq = d.freq; n.time = String(d.time);
      if (d.freq === 'weekly') { n.days = (d.days || []).map(Number).filter(function (x) { return x >= 0 && x <= 6; }).join(','); need_(n.days, 'Pick at least one day of the week.'); }
      if (d.freq === 'monthly') { n.dom = Number(d.dom); need_(n.dom >= 1 && n.dom <= 31, 'Pick a date of the month.'); }
      n.at = nextAt_(n, now);
    }
    n.active = kind !== 'direct';
    if (kind === 'direct') { // goes out right now, while the user waits, so failures are reported
      var r = tgSend_(to.telegramChatId, noticeText_(n));
      need_(r && r.ok, 'Telegram did not accept the message: ' + ((r && r.description) || 'bot token not set'));
      n.at = n.lastSent = now; n.sentCount = 1;
    }
    saveNotice_(n);
    return listNotices(token);
  });
}

function stopNotice(token, id) {
  var u = auth_(token);
  need_(isPC_(u));
  return withLock_(function () {
    cacheDrop_('N');
    var n = loadNotices_().filter(function (x) { return x.id === id; })[0];
    need_(n && n.active, 'Already completed.');
    need_(n.byId === u.id || isAdmin_(u), 'You can only stop your own notifications.');
    n.active = false; n.note = 'Stopped by ' + u.name + ' on ' + fmtT_(Date.now());
    saveNotice_(n);
    return listNotices(token);
  });
}

function listFollowups(token) {
  need_(isPC_(auth_(token)), 'Follow-ups are visible to admin and process coordinator only.');
  return loadFollowups_();
}
function deleteReminder(token, id) {
  var u = auth_(token);
  return withLock_(function () {
    _cfg = null; cacheDrop_('G');
    setCfg_('reminders', (loadCfg_().reminders || []).filter(function (x) { return !(x.id === id && x.owner === u.id); }));
    return listReminders(token);
  });
}

/** Called by the browser right after a save so Telegram sends never slow down the save itself. */
function flushNotify(token) { auth_(token); flushQueue_(); return true; }

/** Unique id: time + random, so two saves in the same millisecond never share an id. */
function uid_(prefix) { return prefix + Date.now().toString(36).toUpperCase() + Utilities.getUuid().slice(0, 6).toUpperCase(); }
