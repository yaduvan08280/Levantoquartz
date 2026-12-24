// ============================================================
//  Mono Scripts — Google bridges (Phase 7)
//  ------------------------------------------------------------
//  GmailApp, CalendarApp, DriveApp, DocumentApp, SlidesApp, FormApp with
//  Apps Script's names, each method a call to Google's REST API through
//  host.google(service, request). The server attaches the user's own
//  Google token (src/google/oauth.js); this code never sees it.
//  Coverage is the commonly used core of each service; the rest say
//  "not available in Mono yet".
// ============================================================
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = (s) => { const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/')); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
const isDate = (d) => d instanceof Date || Object.prototype.toString.call(d) === '[object Date]';
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ');
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + b64(enc.encode(s)) + '?=');
const addr = (v) => (Array.isArray(v) ? v.join(',') : String(v ?? '')).split(',').map((x) => x.trim()).filter(Boolean);
const dq = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";       // Drive query string

export function buildGoogle(host, fill, R, makeBlob) {
  const call = (service, req) => {
    if (R.readOnly) throw new Error('Google services cannot be used from a custom function.');
    // onOpen and onEdit run for EVERYONE who opens or edits the workbook, with
    // code any editor may have written. Letting them use Google would hand
    // that editor the Gmail, Drive and Calendar of each person who opens it.
    // Apps Script has the same rule: simple triggers cannot use services that
    // need authorization. An installable trigger runs as whoever created it.
    if (R.simple) throw new Error('You do not have permission to call ' + service + ' from the simple trigger ' + R.fn + '(). Use an installable trigger instead (Triggers > Add trigger): it runs as the person who created it.');
    if (!host.google) throw new Error('Google services need the Mono server.');
    return host.google(service, req);
  };
  const J = (service, method, path, extra = {}) => call(service, { method, path, ...extra }).json;

  /* ---------------- GmailApp ---------------- */
  const mime = (o) => {
    const to = addr(o.to), cc = addr(o.cc), bcc = addr(o.bcc);
    const boundary = 'mono' + Math.random().toString(36).slice(2), alt = 'alt' + Math.random().toString(36).slice(2);
    const head = [...(to.length ? ['To: ' + to.join(', ')] : []), ...(cc.length ? ['Cc: ' + cc.join(', ')] : []), ...(bcc.length ? ['Bcc: ' + bcc.join(', ')] : []),
      ...(o.name ? ['From: "' + encWord(oneLine(o.name).replace(/"/g, "'")) + '" <me>'] : []), ...(o.replyTo ? ['Reply-To: ' + addr(o.replyTo).join(', ')] : []),
      ...(o.inReplyTo ? ['In-Reply-To: ' + oneLine(o.inReplyTo), 'References: ' + oneLine(o.inReplyTo)] : []),
      'Subject: ' + encWord(oneLine(o.subject)), 'MIME-Version: 1.0'];
    const part = (type, text) => ['Content-Type: ' + type + '; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(enc.encode(String(text ?? '')))].join('\r\n');
    let body = o.htmlBody != null ? ['Content-Type: multipart/alternative; boundary="' + alt + '"', '', '--' + alt, part('text/plain', o.body), '--' + alt, part('text/html', o.htmlBody), '--' + alt + '--'].join('\r\n') : part('text/plain', o.body);
    const atts = (o.attachments || []).map((a) => { const bl = a.getBlob ? a.getBlob() : a; return { name: bl.getName() || 'attachment', type: bl.getContentType() || 'application/octet-stream', bytes: bl._bytes ? bl._bytes() : Uint8Array.from(bl.getBytes(), (x) => x & 255) }; });
    if (atts.length) body = ['Content-Type: multipart/mixed; boundary="' + boundary + '"', '', '--' + boundary, body, ...atts.flatMap((a) => ['--' + boundary, ['Content-Type: ' + oneLine(a.type) + '; name="' + encWord(oneLine(a.name)) + '"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="' + encWord(oneLine(a.name)) + '"', '', b64(a.bytes)].join('\r\n')]), '--' + boundary + '--'].join('\r\n');
    return b64url(enc.encode(head.join('\r\n') + '\r\n' + body));
  };
  const header = (m, name) => { const h = ((m.payload && m.payload.headers) || []).find((x) => x.name.toLowerCase() === name.toLowerCase()); return h ? h.value : ''; };
  const textOf = (part, type) => {
    if (!part) return '';
    if (part.mimeType === type && part.body && part.body.data) return dec.decode(fromB64(part.body.data));
    for (const p of part.parts || []) { const t = textOf(p, type); if (t) return t; }
    return '';
  };
  function GmailMessage(m) {
    const full = () => (m.payload ? m : (m = J('gmail', 'GET', 'users/me/messages/' + m.id, { query: { format: 'full' } })));
    const self = fill({
      getId: () => m.id, getThread: () => GmailThread({ id: full().threadId }),
      getSubject: () => header(full(), 'Subject'), getFrom: () => header(full(), 'From'), getTo: () => header(full(), 'To'), getCc: () => header(full(), 'Cc'), getBcc: () => header(full(), 'Bcc'), getReplyTo: () => header(full(), 'Reply-To'),
      getDate: () => new Date(Number(full().internalDate)), getHeader: (n) => header(full(), n),
      getPlainBody: () => textOf(full().payload, 'text/plain') || textOf(full().payload, 'text/html').replace(/<[^>]+>/g, ''),
      getBody: () => textOf(full().payload, 'text/html') || textOf(full().payload, 'text/plain'),
      getSnippet: () => full().snippet, isUnread: () => (full().labelIds || []).includes('UNREAD'), isStarred: () => (full().labelIds || []).includes('STARRED'), isInTrash: () => (full().labelIds || []).includes('TRASH'),
      markRead: () => { J('gmail', 'POST', 'users/me/messages/' + m.id + '/modify', { body: { removeLabelIds: ['UNREAD'] } }); m = { id: m.id }; return self; },
      markUnread: () => { J('gmail', 'POST', 'users/me/messages/' + m.id + '/modify', { body: { addLabelIds: ['UNREAD'] } }); m = { id: m.id }; return self; },
      star: () => { J('gmail', 'POST', 'users/me/messages/' + m.id + '/modify', { body: { addLabelIds: ['STARRED'] } }); m = { id: m.id }; return self; },
      moveToTrash: () => { J('gmail', 'POST', 'users/me/messages/' + m.id + '/trash'); return self; },
      getAttachments: () => {
        const out = []; const walk = (p) => { if (!p) return; if (p.filename && p.body && p.body.attachmentId) { const d = J('gmail', 'GET', 'users/me/messages/' + m.id + '/attachments/' + p.body.attachmentId); out.push(makeBlob(fromB64(d.data), p.mimeType, p.filename)); } (p.parts || []).forEach(walk); };
        walk(full().payload); return out;
      },
      reply: (body, opts = {}) => { const subj = header(full(), 'Subject'); J('gmail', 'POST', 'users/me/messages/send', { body: { threadId: full().threadId, raw: mime({ ...opts, to: header(full(), 'Reply-To') || header(full(), 'From'), subject: /^re:/i.test(subj) ? subj : 'Re: ' + subj, body, inReplyTo: header(full(), 'Message-ID') }) } }); return self; },
    }, 'GmailMessage', 'gmail');
    return self;
  }
  function GmailThread(t) {
    const full = () => (t.messages ? t : (t = J('gmail', 'GET', 'users/me/threads/' + t.id, { query: { format: 'full' } })));
    const msgs = () => (full().messages || []).map((m) => GmailMessage(m));
    const label = (add, remove) => { J('gmail', 'POST', 'users/me/threads/' + t.id + '/modify', { body: { addLabelIds: add, removeLabelIds: remove } }); t = { id: t.id }; };
    const self = fill({
      getId: () => t.id, getMessages: msgs, getMessageCount: () => (full().messages || []).length,
      getFirstMessageSubject: () => { const m = msgs()[0]; return m ? m.getSubject() : ''; },
      getLastMessageDate: () => { const ms = full().messages || []; return ms.length ? new Date(Number(ms[ms.length - 1].internalDate)) : null; },
      isUnread: () => (full().messages || []).some((m) => (m.labelIds || []).includes('UNREAD')), isInInbox: () => (full().messages || []).some((m) => (m.labelIds || []).includes('INBOX')),
      markRead: () => { label([], ['UNREAD']); return self; }, markUnread: () => { label(['UNREAD'], []); return self; },
      moveToArchive: () => { label([], ['INBOX']); return self; }, moveToInbox: () => { label(['INBOX'], []); return self; },
      moveToTrash: () => { J('gmail', 'POST', 'users/me/threads/' + t.id + '/trash'); return self; },
      getPermalink: () => 'https://mail.google.com/mail/#all/' + t.id,
      reply: (body, opts) => { const ms = msgs(); ms[ms.length - 1].reply(body, opts); return self; },
    }, 'GmailThread', 'gmail');
    return self;
  }
  const threads = (q, start = 0, max = 100) => {
    const want = Math.max(0, Number(start) || 0) + Math.min(500, Math.max(1, Number(max) || 100)); const out = []; let page;
    do { const r = J('gmail', 'GET', 'users/me/threads', { query: { q, maxResults: Math.min(500, want - out.length), pageToken: page } }); out.push(...(r.threads || [])); page = r.nextPageToken; } while (page && out.length < want);
    return out.slice(Number(start) || 0, want).map((x) => GmailThread({ id: x.id }));
  };
  const gmailSend = (to, subject, body, options) => {
    if (to && typeof to === 'object' && !Array.isArray(to)) return gmailSend(to.to, to.subject, to.body, to);
    if (!addr(to).length && !addr(options && options.cc).length) throw new Error('Invalid argument: recipient');
    J('gmail', 'POST', 'users/me/messages/send', { body: { raw: mime({ ...(options || {}), to, subject, body }) } });
  };
  const GmailApp = fill({
    sendEmail: (to, subject, body, options) => { gmailSend(to, subject, body, options); return GmailApp; },
    createDraft: (to, subject, body, options) => { const d = J('gmail', 'POST', 'users/me/drafts', { body: { message: { raw: mime({ ...(options || {}), to, subject, body }) } } }); return fill({ getId: () => d.id, getMessage: () => GmailMessage({ id: d.message.id }), send: () => { const m = J('gmail', 'POST', 'users/me/drafts/send', { body: { id: d.id } }); return GmailMessage({ id: m.id }); }, deleteDraft: () => { J('gmail', 'DELETE', 'users/me/drafts/' + d.id); } }, 'GmailDraft', 'gmail'); },
    search: (q, start, max) => threads(String(q), start, max),
    getInboxThreads: (start, max) => threads('in:inbox', start, max),
    getStarredThreads: (start, max) => threads('is:starred', start, max),
    getSpamThreads: (start, max) => threads('in:spam', start, max),
    getInboxUnreadCount: () => (J('gmail', 'GET', 'users/me/labels/INBOX').threadsUnread || 0),
    getMessageById: (id) => GmailMessage({ id: String(id) }), getThreadById: (id) => GmailThread({ id: String(id) }),
    getAliases: () => (J('gmail', 'GET', 'users/me/settings/sendAs').sendAs || []).filter((a) => !a.isPrimary).map((a) => a.sendAsEmail),
    markThreadsRead: (ts) => { ts.forEach((t) => t.markRead()); return GmailApp; },
  }, 'GmailApp', 'gmail');

  /* ---------------- CalendarApp ---------------- */
  const iso = (d) => { if (!isDate(d)) throw new Error('Invalid argument: date'); return d.toISOString(); };
  const dayOf = (d) => { if (!isDate(d)) throw new Error('Invalid argument: date'); const y = d.getFullYear(), m = d.getMonth() + 1, dd = d.getDate(); return y + '-' + String(m).padStart(2, '0') + '-' + String(dd).padStart(2, '0'); };
  function CalendarEvent(calId, e) {
    const patch = (body) => { e = J('calendar', 'PATCH', 'calendars/' + encodeURIComponent(calId) + '/events/' + encodeURIComponent(e.id), { body }); return self; };
    const self = fill({
      getId: () => e.id, getTitle: () => e.summary || '', setTitle: (t) => patch({ summary: String(t) }),
      getDescription: () => e.description || '', setDescription: (t) => patch({ description: String(t) }),
      getLocation: () => e.location || '', setLocation: (t) => patch({ location: String(t) }),
      isAllDayEvent: () => !!(e.start && e.start.date),
      getStartTime: () => new Date(e.start.dateTime || e.start.date + 'T00:00:00'), getEndTime: () => new Date(e.end.dateTime || e.end.date + 'T00:00:00'),
      getAllDayStartDate: () => new Date(e.start.date + 'T00:00:00'), getAllDayEndDate: () => new Date(e.end.date + 'T00:00:00'),
      setTime: (start, end) => patch({ start: { dateTime: iso(start) }, end: { dateTime: iso(end) } }),
      getGuestList: () => (e.attendees || []).map((a) => fill({ getEmail: () => a.email, getName: () => a.displayName || '', getGuestStatus: () => a.responseStatus }, 'EventGuest', 'calendar')),
      addGuest: (email) => patch({ attendees: [...(e.attendees || []), { email: String(email) }] }),
      getCreators: () => (e.creator ? [e.creator.email] : []), getOriginalCalendarId: () => calId, getHtmlLink: () => e.htmlLink,
      deleteEvent: () => { call('calendar', { method: 'DELETE', path: 'calendars/' + encodeURIComponent(calId) + '/events/' + encodeURIComponent(e.id) }); },
    }, 'CalendarEvent', 'calendar');
    return self;
  }
  function Calendar(id) {
    const P = 'calendars/' + encodeURIComponent(id);
    const info = () => J('calendar', 'GET', P);
    const create = (body, opts = {}) => CalendarEvent(id, J('calendar', 'POST', P + '/events', { query: { sendUpdates: opts.sendInvites ? 'all' : 'none' }, body: { ...body, ...(opts.description ? { description: String(opts.description) } : {}), ...(opts.location ? { location: String(opts.location) } : {}), ...(opts.guests ? { attendees: addr(opts.guests).map((email) => ({ email })) } : {}) } }));
    const self = fill({
      getId: () => id, getName: () => info().summary, getTimeZone: () => info().timeZone, getDescription: () => info().description || '',
      createEvent: (title, start, end, opts) => create({ summary: String(title), start: { dateTime: iso(start) }, end: { dateTime: iso(end) } }, opts),
      createAllDayEvent: (title, date, b, c) => { const endDate = isDate(b) ? b : new Date(date.getTime() + 86400000); return create({ summary: String(title), start: { date: dayOf(date) }, end: { date: dayOf(endDate) } }, isDate(b) ? c : b); },
      getEvents: (start, end, opts = {}) => {
        const out = []; let page;
        do { const r = J('calendar', 'GET', P + '/events', { query: { timeMin: iso(start), timeMax: iso(end), singleEvents: 'true', orderBy: 'startTime', q: opts.search, maxResults: Math.min(2500, opts.max || 2500), pageToken: page } }); out.push(...(r.items || [])); page = r.nextPageToken; } while (page && (!opts.max || out.length < opts.max));
        return out.slice(0, opts.max || out.length).map((e) => CalendarEvent(id, e));
      },
      getEventsForDay: (date, opts) => { const s = new Date(date.getFullYear(), date.getMonth(), date.getDate()); return self.getEvents(s, new Date(s.getTime() + 86400000), opts); },
      getEventById: (eid) => { try { return CalendarEvent(id, J('calendar', 'GET', P + '/events/' + encodeURIComponent(eid))); } catch { return null; } },
    }, 'Calendar', 'calendar');
    return self;
  }
  const CalendarApp = fill({
    getDefaultCalendar: () => Calendar('primary'), getCalendarById: (id) => Calendar(String(id)),
    getAllCalendars: () => (J('calendar', 'GET', 'users/me/calendarList').items || []).map((c) => Calendar(c.id)),
    getCalendarsByName: (name) => (J('calendar', 'GET', 'users/me/calendarList').items || []).filter((c) => c.summary === name).map((c) => Calendar(c.id)),
    createEvent: (...a) => Calendar('primary').createEvent(...a), createAllDayEvent: (...a) => Calendar('primary').createAllDayEvent(...a),
    getEvents: (...a) => Calendar('primary').getEvents(...a), getEventsForDay: (...a) => Calendar('primary').getEventsForDay(...a), getEventById: (id) => Calendar('primary').getEventById(id),
    getTimeZone: () => Calendar('primary').getTimeZone(), getName: () => Calendar('primary').getName(), getId: () => 'primary',
  }, 'CalendarApp', 'calendar');

  /* ---------------- DriveApp ---------------- */
  const FIELDS = 'id,name,mimeType,size,webViewLink,webContentLink,createdTime,modifiedTime,trashed,parents,description';
  const GOOGLE_TYPES = { 'application/vnd.google-apps.document': 'application/pdf', 'application/vnd.google-apps.spreadsheet': 'application/pdf', 'application/vnd.google-apps.presentation': 'application/pdf' };
  function iterator(cls, q, make) {
    let buf = [], page = null, done = false;
    const fetchMore = () => { const r = J('drive', 'GET', 'files', { query: { q, pageSize: 100, pageToken: page || undefined, fields: 'nextPageToken,files(' + FIELDS + ')' } }); buf.push(...(r.files || [])); page = r.nextPageToken || null; done = !page; };
    const it = fill({ hasNext: () => { if (!buf.length && !done) fetchMore(); return buf.length > 0; }, next: () => { if (!it.hasNext()) throw new Error('Cannot retrieve the next object: iterator has reached the end.'); return make(buf.shift()); }, getContinuationToken: () => page }, cls, 'drive');
    return it;
  }
  const multipart = (meta, bytes, type) => { const bnd = 'mono' + Math.random().toString(36).slice(2); const head = enc.encode('--' + bnd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n--' + bnd + '\r\nContent-Type: ' + type + '\r\n\r\n'); const tail = enc.encode('\r\n--' + bnd + '--'); const all = new Uint8Array(head.length + bytes.length + tail.length); all.set(head); all.set(bytes, head.length); all.set(tail, head.length + bytes.length); return { bodyBase64: b64(all), mediaType: 'multipart/related; boundary=' + bnd }; };
  const createFile = (parent, a, content, type) => {
    let name, bytes, mt;
    if (a && (a.getBytes || a.getBlob)) { const bl = a.getBlob ? a.getBlob() : a; name = bl.getName() || 'Untitled'; bytes = bl._bytes ? bl._bytes() : Uint8Array.from(bl.getBytes(), (x) => x & 255); mt = bl.getContentType() || 'application/octet-stream'; }
    else { name = String(a); bytes = enc.encode(String(content ?? '')); mt = type ? String(type) : 'text/plain'; }
    const meta = { name, ...(parent ? { parents: [parent] } : {}) };
    const r = call('drive', { method: 'POST', upload: true, path: 'files', query: { uploadType: 'multipart', fields: FIELDS }, body: true, ...multipart(meta, bytes, mt) });
    return DriveFile(r.json);
  };
  function DriveFile(f) {
    const update = (body) => { f = J('drive', 'PATCH', 'files/' + f.id, { query: { fields: FIELDS }, body }); return self; };
    const self = fill({
      getId: () => f.id, getName: () => f.name, setName: (n) => update({ name: String(n) }), getMimeType: () => f.mimeType, getSize: () => Number(f.size || 0),
      getUrl: () => f.webViewLink, getDownloadUrl: () => f.webContentLink || null, getDescription: () => f.description || null, setDescription: (d) => update({ description: String(d) }),
      getDateCreated: () => new Date(f.createdTime), getLastUpdated: () => new Date(f.modifiedTime),
      isTrashed: () => !!f.trashed, setTrashed: (t) => update({ trashed: !!t }),
      getBlob: () => { const r = GOOGLE_TYPES[f.mimeType] ? call('drive', { method: 'GET', path: 'files/' + f.id + '/export', query: { mimeType: GOOGLE_TYPES[f.mimeType] }, raw: true }) : call('drive', { method: 'GET', path: 'files/' + f.id, query: { alt: 'media' }, raw: true }); return makeBlob(fromB64(r.base64), r.type.split(';')[0] || f.mimeType, f.name); },
      getAs: (type) => { const r = call('drive', { method: 'GET', path: 'files/' + f.id + '/export', query: { mimeType: String(type) }, raw: true }); return makeBlob(fromB64(r.base64), String(type), f.name); },
      setContent: (text) => { f = call('drive', { method: 'PATCH', upload: true, path: 'files/' + f.id, query: { uploadType: 'media', fields: FIELDS }, body: true, bodyBase64: b64(enc.encode(String(text))), mediaType: f.mimeType || 'text/plain' }).json; return self; },
      getParents: () => listOf('FolderIterator', (f.parents || []).map((id) => DriveFolder(J('drive', 'GET', 'files/' + id, { query: { fields: FIELDS } })))),
      moveTo: (folder) => { f = J('drive', 'PATCH', 'files/' + f.id, { query: { addParents: folder.getId(), removeParents: (f.parents || []).join(','), fields: FIELDS }, body: {} }); return self; },
      makeCopy: (name, folder) => DriveFile(J('drive', 'POST', 'files/' + f.id + '/copy', { query: { fields: FIELDS }, body: { ...(name != null ? { name: String(name) } : {}), ...(folder ? { parents: [folder.getId()] } : {}) } })),
      addEditor: (email) => { J('drive', 'POST', 'files/' + f.id + '/permissions', { body: { role: 'writer', type: 'user', emailAddress: String(email) } }); return self; },
      addViewer: (email) => { J('drive', 'POST', 'files/' + f.id + '/permissions', { body: { role: 'reader', type: 'user', emailAddress: String(email) } }); return self; },
    }, 'File', 'drive');
    return self;
  }
  const listOf = (cls, items) => { let i = 0; return fill({ hasNext: () => i < items.length, next: () => { if (i >= items.length) throw new Error('Cannot retrieve the next object: iterator has reached the end.'); return items[i++]; }, getContinuationToken: () => null }, cls, 'drive'); };
  function DriveFolder(f) {
    const self = fill({
      getId: () => f.id, getName: () => f.name, getUrl: () => f.webViewLink, getDateCreated: () => new Date(f.createdTime),
      setName: (n) => { f = J('drive', 'PATCH', 'files/' + f.id, { query: { fields: FIELDS }, body: { name: String(n) } }); return self; },
      setTrashed: (t) => { f = J('drive', 'PATCH', 'files/' + f.id, { query: { fields: FIELDS }, body: { trashed: !!t } }); return self; },
      getFiles: () => iterator('FileIterator', dq(f.id) + " in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'", DriveFile),
      getFolders: () => iterator('FolderIterator', dq(f.id) + " in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder'", DriveFolder),
      getFilesByName: (n) => iterator('FileIterator', dq(f.id) + ' in parents and trashed = false and name = ' + dq(n), DriveFile),
      getFoldersByName: (n) => iterator('FolderIterator', dq(f.id) + " in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = " + dq(n), DriveFolder),
      createFile: (a, c, t) => createFile(f.id, a, c, t),
      createFolder: (n) => DriveFolder(J('drive', 'POST', 'files', { query: { fields: FIELDS }, body: { name: String(n), mimeType: 'application/vnd.google-apps.folder', parents: [f.id] } })),
    }, 'Folder', 'drive');
    return self;
  }
  const DriveApp = fill({
    getFileById: (id) => DriveFile(J('drive', 'GET', 'files/' + encodeURIComponent(id), { query: { fields: FIELDS } })),
    getFolderById: (id) => DriveFolder(J('drive', 'GET', 'files/' + encodeURIComponent(id), { query: { fields: FIELDS } })),
    getRootFolder: () => DriveFolder(J('drive', 'GET', 'files/root', { query: { fields: FIELDS } })),
    getFiles: () => iterator('FileIterator', "trashed = false and mimeType != 'application/vnd.google-apps.folder'", DriveFile),
    getFilesByName: (n) => iterator('FileIterator', 'trashed = false and name = ' + dq(n), DriveFile),
    getFolders: () => iterator('FolderIterator', "trashed = false and mimeType = 'application/vnd.google-apps.folder'", DriveFolder),
    getFoldersByName: (n) => iterator('FolderIterator', "trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = " + dq(n), DriveFolder),
    searchFiles: (q) => iterator('FileIterator', String(q), DriveFile), searchFolders: (q) => iterator('FolderIterator', String(q) + " and mimeType = 'application/vnd.google-apps.folder'", DriveFolder),
    createFile: (a, c, t) => createFile(null, a, c, t),
    createFolder: (n) => DriveFolder(J('drive', 'POST', 'files', { query: { fields: FIELDS }, body: { name: String(n), mimeType: 'application/vnd.google-apps.folder' } })),
  }, 'DriveApp', 'drive');

  /* ---------------- DocumentApp ---------------- */
  function Doc(d) {
    const id = d.documentId; const load = () => (d = J('docs', 'GET', 'documents/' + id));
    const batch = (requests) => J('docs', 'POST', 'documents/' + id + ':batchUpdate', { body: { requests } });
    const paragraphs = () => (load().body.content || []).filter((c) => c.paragraph).map((c) => (c.paragraph.elements || []).map((e) => (e.textRun ? e.textRun.content : '')).join('').replace(/\n$/, ''));
    const endIndex = () => { const c = load().body.content || []; return c.length ? c[c.length - 1].endIndex - 1 : 1; };
    const Body = fill({
      getText: () => paragraphs().join('\n'),
      getParagraphs: () => paragraphs().map((t) => fill({ getText: () => t }, 'Paragraph', 'document')),
      appendParagraph: (text) => { batch([{ insertText: { location: { index: endIndex() }, text: '\n' + String(text) } }]); return fill({ getText: () => String(text) }, 'Paragraph', 'document'); },
      replaceText: (search, rep) => { batch([{ replaceAllText: { containsText: { text: String(search), matchCase: true }, replaceText: String(rep) } }]); return Body; },
      clear: () => { const e = endIndex(); if (e > 1) batch([{ deleteContentRange: { range: { startIndex: 1, endIndex: e } } }]); return Body; },
    }, 'Body', 'document');
    return fill({
      getId: () => id, getName: () => d.title, getUrl: () => 'https://docs.google.com/document/d/' + id + '/edit',
      getBody: () => Body, saveAndClose: () => {}, getAs: (type) => DriveFile({ id, name: d.title, mimeType: 'application/vnd.google-apps.document' }).getAs(type),
    }, 'Document', 'document');
  }
  const DocumentApp = fill({
    create: (name) => Doc(J('docs', 'POST', 'documents', { body: { title: String(name) } })),
    openById: (id) => Doc(J('docs', 'GET', 'documents/' + encodeURIComponent(id))),
    openByUrl: (url) => { const m = /\/d\/([\w-]+)/.exec(String(url)); if (!m) throw new Error('Invalid argument: url'); return DocumentApp.openById(m[1]); },
  }, 'DocumentApp', 'document');

  /* ---------------- SlidesApp ---------------- */
  function Deck(p) {
    const id = p.presentationId; const batch = (requests) => J('slides', 'POST', 'presentations/' + id + ':batchUpdate', { body: { requests } });
    const self = fill({
      getId: () => id, getName: () => p.title, getUrl: () => 'https://docs.google.com/presentation/d/' + id + '/edit',
      getSlides: () => ((p = J('slides', 'GET', 'presentations/' + id)).slides || []).map((s) => fill({ getObjectId: () => s.objectId }, 'Slide', 'slides')),
      appendSlide: () => { const r = batch([{ createSlide: {} }]); const sid = r.replies && r.replies[0] && r.replies[0].createSlide && r.replies[0].createSlide.objectId; return fill({ getObjectId: () => sid }, 'Slide', 'slides'); },
      replaceAllText: (find, rep) => { const r = batch([{ replaceAllText: { containsText: { text: String(find), matchCase: true }, replaceText: String(rep) } }]); return (r.replies && r.replies[0] && r.replies[0].replaceAllText && r.replies[0].replaceAllText.occurrencesChanged) || 0; },
      saveAndClose: () => {},
    }, 'Presentation', 'slides');
    return self;
  }
  const SlidesApp = fill({
    create: (name) => Deck(J('slides', 'POST', 'presentations', { body: { title: String(name) } })),
    openById: (id) => Deck(J('slides', 'GET', 'presentations/' + encodeURIComponent(id))),
    openByUrl: (url) => { const m = /\/d\/([\w-]+)/.exec(String(url)); if (!m) throw new Error('Invalid argument: url'); return SlidesApp.openById(m[1]); },
  }, 'SlidesApp', 'slides');

  /* ---------------- FormApp ---------------- */
  function Form(f) {
    const id = f.formId; const batch = (requests) => J('forms', 'POST', 'forms/' + id + ':batchUpdate', { body: { requests, includeFormInResponse: true } });
    const reload = () => (f = J('forms', 'GET', 'forms/' + id));
    const item = (kind, extra) => {
      const index = (reload().items || []).length;
      const question = kind === 'text' ? { textQuestion: { paragraph: false } } : kind === 'paragraph' ? { textQuestion: { paragraph: true } } : { choiceQuestion: { type: kind === 'checkbox' ? 'CHECKBOX' : kind === 'list' ? 'DROP_DOWN' : 'RADIO', options: [{ value: 'Option 1' }] } };
      const r = batch([{ createItem: { item: { title: '', questionItem: { question: { required: false, ...question } } }, location: { index } } }]);
      const itemId = r.replies[0].createItem.itemId; let cur = { title: '', questionItem: { question: { required: false, ...question } } };
      const upd = (mask) => { batch([{ updateItem: { item: { itemId, ...cur }, location: { index }, updateMask: mask } }]); return it; };
      const it = fill({
        getId: () => itemId, getTitle: () => cur.title, getIndex: () => index,
        setTitle: (t) => { cur.title = String(t); return upd('title'); },
        setHelpText: (t) => { cur.description = String(t); return upd('description'); },
        setRequired: (b) => { cur.questionItem.question.required = !!b; return upd('questionItem.question.required'); },
        setChoiceValues: (vals) => { if (!cur.questionItem.question.choiceQuestion) throw new Error('Only choice items have choices.'); cur.questionItem.question.choiceQuestion.options = vals.map((v) => ({ value: String(v) })); return upd('questionItem.question.choiceQuestion.options'); },
        ...extra,
      }, 'Item', 'forms');
      return it;
    };
    const self = fill({
      getId: () => id, getTitle: () => (f.info && f.info.title) || '', getDescription: () => (f.info && f.info.description) || '',
      setTitle: (t) => { batch([{ updateFormInfo: { info: { title: String(t) }, updateMask: 'title' } }]); reload(); return self; },
      setDescription: (t) => { batch([{ updateFormInfo: { info: { description: String(t) }, updateMask: 'description' } }]); reload(); return self; },
      getPublishedUrl: () => f.responderUri || reload().responderUri, getEditUrl: () => 'https://docs.google.com/forms/d/' + id + '/edit',
      addTextItem: () => item('text'), addParagraphTextItem: () => item('paragraph'), addMultipleChoiceItem: () => item('radio'), addCheckboxItem: () => item('checkbox'), addListItem: () => item('list'),
      getItems: () => (reload().items || []).map((x) => fill({ getId: () => x.itemId, getTitle: () => x.title || '' }, 'Item', 'forms')),
      getResponses: () => {
        const titles = new Map(((reload().items) || []).filter((x) => x.questionItem).map((x) => [x.questionItem.question.questionId, x.title]));
        return (J('forms', 'GET', 'forms/' + id + '/responses').responses || []).map((r) => fill({
          getId: () => r.responseId, getTimestamp: () => new Date(r.lastSubmittedTime || r.createTime), getRespondentEmail: () => r.respondentEmail || '',
          getItemResponses: () => Object.entries(r.answers || {}).map(([qid, a]) => fill({ getItem: () => fill({ getTitle: () => titles.get(qid) || '' }, 'Item', 'forms'), getResponse: () => { const v = (a.textAnswers && a.textAnswers.answers || []).map((x) => x.value); return v.length > 1 ? v : v[0] || ''; } }, 'ItemResponse', 'forms')),
        }, 'FormResponse', 'forms'));
      },
    }, 'Form', 'forms');
    return self;
  }
  const FormApp = fill({
    create: (title) => Form(J('forms', 'POST', 'forms', { body: { info: { title: String(title), documentTitle: String(title) } } })),
    openById: (id) => Form(J('forms', 'GET', 'forms/' + encodeURIComponent(id))),
    openByUrl: (url) => { const m = /\/d\/(?:e\/)?([\w-]+)/.exec(String(url)); if (!m) throw new Error('Invalid argument: url'); return FormApp.openById(m[1]); },
  }, 'FormApp', 'forms');

  return { GmailApp, CalendarApp, DriveApp, DocumentApp, SlidesApp, FormApp };
}
