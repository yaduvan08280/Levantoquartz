// ============================================================
//  Mono Scripts — XmlService
//  ------------------------------------------------------------
//  Apps Script's XmlService is a thin layer over JDOM, and scripts depend on
//  JDOM's behaviour more than on the XML specification. The parts that
//  matter, because they are where a script that works on Google quietly
//  breaks elsewhere:
//
//   * getChild('entry') finds only an <entry> in NO namespace. In a feed
//     with a default namespace (every Atom feed) it returns null until the
//     namespace is passed: getChild('entry', atom). That is JDOM, and it is
//     the first thing every script that reads Atom has to work around - so
//     Mono must return null there too, or the workaround breaks.
//   * xmlns and xmlns:p are namespace declarations, not attributes:
//     getAttributes() never lists them.
//   * getText() is the element's own text and CDATA; getValue() is all the
//     text beneath it.
//   * White space between elements is kept as Text content; getChildren()
//     is unaffected by it.
//   * getPrettyFormat() indents by two spaces, ends lines with \r\n, trims
//     text, writes <a /> for an empty element, and puts the XML declaration
//     first. Compact format normalises white space; raw format keeps it.
//
//  The parser is written here rather than borrowed from the browser
//  (DOMParser), because scripts also run on the Mono server in Node, and a
//  script must behave the same in both.
// ============================================================

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const NAME_START = /[A-Za-z_:\u00C0-\uFFFF]/, NAME_CHAR = /[A-Za-z0-9_:.\-\u00B7\u00C0-\uFFFF]/;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const escText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');

export function buildXmlService(fill, makeEnum) {
  const fx = (obj, cls) => fill(obj, cls, 'xml-service');
  const ContentTypes = makeEnum('ContentTypes', ['CDATA', 'COMMENT', 'DOCTYPE', 'ELEMENT', 'ENTITYREF', 'PROCESSINGINSTRUCTION', 'TEXT']);

  /* ---------- namespaces ---------- */
  const nsCache = new Map();
  const namespace = (prefix, uri) => {
    const key = prefix + '\u0000' + uri;
    let n = nsCache.get(key);
    if (!n) { n = fx({ getPrefix: () => prefix, getURI: () => uri, toString: () => '[Namespace: prefix "' + prefix + '" is mapped to URI "' + uri + '"]', _p: prefix, _u: uri }, 'Namespace'); nsCache.set(key, n); }
    return n;
  };
  const NO_NS = namespace('', '');
  const nsArg = (ns) => (ns == null ? NO_NS : ns);
  const sameNs = (a, b) => a._u === b._u;

  /* ---------- content ---------- */
  // Every node is one object, created once: scripts compare them and hold on
  // to them, as they do with JDOM's.
  const KIND = { CDATA: 'asCdata', COMMENT: 'asComment', DOCTYPE: 'asDocType', ELEMENT: 'asElement', ENTITYREF: 'asEntityRef', PROCESSINGINSTRUCTION: 'asProcessingInstruction', TEXT: 'asText' };
  const base = (self, type, cls, valueOf) => {
    self._type = type; self._parent = null;
    self.getType = () => ContentTypes[type];
    self.getValue = () => valueOf();
    self.getParentElement = () => (self._parent && self._parent._type === 'ELEMENT' ? self._parent : null);
    self.detach = () => { const p = self._parent; if (p) { p._kids.splice(p._kids.indexOf(self), 1); self._parent = null; } return self; };
    for (const [t, as] of Object.entries(KIND)) self[as] = () => (t === type ? self : null);
    return fx(self, cls);
  };
  const text = (value, cdata = false) => {
    let v = String(value ?? '');
    const self = { getText: () => v, setText: (t) => { v = String(t ?? ''); return self; }, append: (t) => { v += String(t ?? ''); return self; }, toString: () => v, _v: () => v };
    return base(self, cdata ? 'CDATA' : 'TEXT', cdata ? 'Cdata' : 'Text', () => v);
  };
  const comment = (value) => {
    let v = String(value ?? '');
    const self = { getText: () => v, setText: (t) => { v = String(t ?? ''); return self; }, _v: () => v };
    return base(self, 'COMMENT', 'Comment', () => v);
  };
  const pi = (target, data) => {
    const self = { getTarget: () => target, getData: () => data, _v: () => data };
    return base(self, 'PROCESSINGINSTRUCTION', 'ProcessingInstruction', () => data);
  };
  const entityRef = (name) => {
    let n = name, pub = null, sys = null;
    const self = { getName: () => n, setName: (x) => { n = String(x); return self; }, getPublicId: () => pub, setPublicId: (x) => { pub = x; return self; }, getSystemId: () => sys, setSystemId: (x) => { sys = x; return self; } };
    return base(self, 'ENTITYREF', 'EntityRef', () => '');
  };
  const docType = (elementName, publicId = null, systemId = null, subset = null) => {
    let e = elementName, p = publicId, s = systemId, i = subset;
    const self = {
      getElementName: () => e, setElementName: (x) => { e = String(x); return self; },
      getPublicId: () => p, setPublicId: (x) => { p = x == null ? null : String(x); return self; },
      getSystemId: () => s, setSystemId: (x) => { s = x == null ? null : String(x); return self; },
      getInternalSubset: () => i, setInternalSubset: (x) => { i = x == null ? null : String(x); return self; },
    };
    return base(self, 'DOCTYPE', 'DocType', () => '');
  };

  const adopt = (parent, node) => {
    if (!node || !node._type) throw new Error('Invalid argument: content');
    if (node._parent) throw new Error('The Content already has an existing parent "' + (node._parent.getQualifiedName ? node._parent.getQualifiedName() : 'document') + '"');
    for (let a = parent; a; a = a._parent) if (a === node) throw new Error('The Element cannot be added as a descendent of itself');
    node._parent = parent; return node;
  };
  const cloneNode = (n) => {
    switch (n._type) {
      case 'TEXT': return text(n._v());
      case 'CDATA': return text(n._v(), true);
      case 'COMMENT': return comment(n._v());
      case 'PROCESSINGINSTRUCTION': return pi(n.getTarget(), n.getData());
      case 'ENTITYREF': return entityRef(n.getName());
      case 'DOCTYPE': return docType(n.getElementName(), n.getPublicId(), n.getSystemId(), n.getInternalSubset());
      default: {
        const c = element(n.getName(), n.getNamespace());
        for (const a of n._attrs) c._attrs.push(attribute(a.getName(), a.getValue(), a.getNamespace(), c));
        c._decls = n._decls.slice();
        for (const k of n._kids) c._kids.push(adopt(c, cloneNode(k)));
        return c;
      }
    }
  };
  const descendants = (node, out = []) => { for (const k of node._kids) { out.push(k); if (k._type === 'ELEMENT') descendants(k, out); } return out; };
  // The content methods a Document and an Element share.
  const container = (self) => {
    self._kids = [];
    self.getAllContent = () => self._kids.slice();
    self.getContentSize = () => self._kids.length;
    self.getContent = (i) => { if (i === undefined) return self._kids.slice(); const n = self._kids[i]; if (!n) throw new Error('Index: ' + i + ', Size: ' + self._kids.length); return n; };
    self.cloneContent = () => self._kids.map(cloneNode);
    self.getDescendants = () => descendants(self);
    self.removeContent = (a) => {
      if (a === undefined) { const all = self._kids.slice(); for (const k of all) k._parent = null; self._kids = []; return all; }
      if (typeof a === 'number') { const n = self._kids[a]; if (!n) return null; self._kids.splice(a, 1); n._parent = null; return n; }
      const at = self._kids.indexOf(a); if (at < 0) return false; self._kids.splice(at, 1); a._parent = null; return true;
    };
    return self;
  };

  /* ---------- attributes ---------- */
  const attribute = (name, value, ns, owner = null) => {
    let n = String(name), v = String(value ?? ''), s = nsArg(ns);
    const self = {
      getName: () => n, setName: (x) => { n = String(x); return self; },
      getValue: () => v, setValue: (x) => { v = String(x ?? ''); return self; },
      getNamespace: () => s, setNamespace: (x) => { s = nsArg(x); return self; },
      _owner: owner, _q: () => (s._p ? s._p + ':' + n : n),
    };
    return fx(self, 'Attribute');
  };

  /* ---------- elements ---------- */
  const checkName = (name) => { const s = String(name ?? ''); if (!s || !NAME_START.test(s[0]) || s.includes(':') || [...s].some((ch) => !NAME_CHAR.test(ch))) throw new Error('The name "' + s + '" is not legal for JDOM/XML elements'); return s; };
  function element(name, ns) {
    let nm = checkName(name), space = nsArg(ns);
    const self = container({ _attrs: [], _decls: [] });        // _decls: extra xmlns declarations found on this element
    const kidsEl = () => self._kids.filter((k) => k._type === 'ELEMENT');
    const match = (cn, cns) => (k) => k.getName() === String(cn) && sameNs(k.getNamespace(), nsArg(cns));
    const findAttr = (an, ans) => self._attrs.find((a) => a.getName() === String(an) && sameNs(a.getNamespace(), nsArg(ans))) || null;
    Object.assign(self, {
      getName: () => nm, setName: (x) => { nm = checkName(x); return self; },
      // getNamespace(prefix) looks the prefix up as it is in scope here.
      getNamespace: (prefix) => {
        if (prefix === undefined) return space;
        for (let e = self; e && e._type === 'ELEMENT'; e = e._parent) {
          if (e.getNamespace()._p === prefix) return e.getNamespace();
          const d = e._decls.find((x) => x._p === prefix); if (d) return d;
          const a = e._attrs.find((x) => x.getNamespace()._p === prefix && prefix); if (a) return a.getNamespace();
        }
        return prefix === 'xml' ? namespace('xml', XML_NS) : null;
      },
      setNamespace: (x) => { space = nsArg(x); return self; },
      getQualifiedName: () => (space._p ? space._p + ':' + nm : nm),
      getDocument: () => { let p = self; while (p._parent) p = p._parent; return p._type === 'DOCUMENT' ? p : null; },
      isRootElement: () => !!self._parent && self._parent._type === 'DOCUMENT',
      isAncestorOf: (other) => { for (let p = other && other._parent; p; p = p._parent) if (p === self) return true; return false; },
      // Without a namespace argument these look in NO namespace - see the header.
      getChild: (cn, cns) => kidsEl().find(match(cn, cns)) || null,
      getChildren: (cn, cns) => (cn === undefined ? kidsEl() : kidsEl().filter(match(cn, cns))),
      getChildText: (cn, cns) => { const c = kidsEl().find(match(cn, cns)); return c ? c.getText() : null; },
      getText: () => self._kids.filter((k) => k._type === 'TEXT' || k._type === 'CDATA').map((k) => k._v()).join(''),
      setText: (t) => { for (const k of self._kids) k._parent = null; self._kids = []; if (t != null && String(t) !== '') self._kids.push(adopt(self, text(t))); return self; },
      addContent: (a, b) => {
        const node = b === undefined ? a : b; const n = typeof node === 'string' ? text(node) : node;
        if (n._type === 'DOCTYPE') throw new Error('A DocType is not allowed except at the document level');
        adopt(self, n);
        if (b === undefined) self._kids.push(n); else self._kids.splice(Number(a), 0, n);
        return self;
      },
      getAttribute: (an, ans) => findAttr(an, ans),
      getAttributes: () => self._attrs.slice(),
      setAttribute: (a, b, c) => {
        const an = typeof a === 'string' ? a : a.getName(), av = typeof a === 'string' ? b : a.getValue(), ans = typeof a === 'string' ? c : a.getNamespace();
        const cur = findAttr(an, ans);
        if (cur) cur.setValue(av); else self._attrs.push(attribute(an, av, ans, self));
        return self;
      },
      removeAttribute: (a, ans) => {
        const cur = typeof a === 'string' ? findAttr(a, ans) : self._attrs.find((x) => x === a || (x.getName() === a.getName() && sameNs(x.getNamespace(), a.getNamespace())));
        if (!cur) return false; self._attrs.splice(self._attrs.indexOf(cur), 1); return true;
      },
    });
    return base(self, 'ELEMENT', 'Element', () => descendants(self).filter((k) => k._type === 'TEXT' || k._type === 'CDATA').map((k) => k._v()).join(''));
  }

  /* ---------- documents ---------- */
  function documentOf(root) {
    const self = container({ _type: 'DOCUMENT', _parent: null });
    const rootAt = () => self._kids.findIndex((k) => k._type === 'ELEMENT');
    const dtAt = () => self._kids.findIndex((k) => k._type === 'DOCTYPE');
    Object.assign(self, {
      hasRootElement: () => rootAt() >= 0,
      getRootElement: () => { const i = rootAt(); if (i < 0) throw new Error('Root element not set'); return self._kids[i]; },
      setRootElement: (el) => { const i = rootAt(); adopt(self, el); if (i >= 0) { self._kids[i]._parent = null; self._kids[i] = el; } else self._kids.push(el); return self; },
      detachRootElement: () => { const i = rootAt(); if (i < 0) return null; const el = self._kids[i]; self._kids.splice(i, 1); el._parent = null; return el; },
      getDocType: () => { const i = dtAt(); return i < 0 ? null : self._kids[i]; },
      setDocType: (dt) => { const i = dtAt(); if (i >= 0) { self._kids[i]._parent = null; self._kids.splice(i, 1); } if (dt) { adopt(self, dt); const r = rootAt(); self._kids.splice(r < 0 ? self._kids.length : r, 0, dt); } return self; },
      addContent: (a, b) => {
        const n = b === undefined ? a : b;
        if (n._type === 'ELEMENT' && rootAt() >= 0) throw new Error('Cannot add a second root element, only one is allowed');
        if (n._type === 'DOCTYPE' && dtAt() >= 0) throw new Error('Cannot add a second doctype, only one is allowed');
        if (n._type === 'TEXT' || n._type === 'CDATA' || n._type === 'ENTITYREF') throw new Error('A ' + (n._type === 'TEXT' ? 'Text' : n._type === 'CDATA' ? 'CDATA' : 'EntityRef') + ' is not allowed at the document root');
        adopt(self, n);
        if (b === undefined) self._kids.push(n); else self._kids.splice(Number(a), 0, n);
        return self;
      },
    });
    if (root) self.setRootElement(root);
    return fx(self, 'Document');
  }

  /* ---------- parsing ---------- */
  function parse(xml) {
    const src = String(xml ?? '').replace(/^\uFEFF/, '');
    let i = 0; const n = src.length;
    const fail = (msg, at = i) => { const upTo = src.slice(0, at); const line = upTo.split('\n').length; throw new Error('Error on line ' + line + ': ' + msg); };
    const ws = () => { while (i < n && /\s/.test(src[i])) i++; };
    const name = () => { const s = i; if (i >= n || !NAME_START.test(src[i])) fail('The markup in the document is not well-formed: a name was expected.'); i++; while (i < n && NAME_CHAR.test(src[i])) i++; return src.slice(s, i); };
    const until = (end, what) => { const k = src.indexOf(end, i); if (k < 0) fail('XML document structures must start and end within the same entity: unterminated ' + what + '.'); const out = src.slice(i, k); i = k + end.length; return out; };
    // Text with character and predefined entity references resolved. An unknown
    // named entity is kept as an EntityRef node, as JDOM does without a DTD.
    const decode = (raw, into) => {
      let buf = '';
      const flush = () => { if (buf) { into(buf, null); buf = ''; } };
      for (let k = 0; k < raw.length; k++) {
        if (raw[k] !== '&') { buf += raw[k]; continue; }
        const semi = raw.indexOf(';', k); if (semi < 0) fail('The entity name must immediately follow the \'&\' in the entity reference.');
        const ref = raw.slice(k + 1, semi); k = semi;
        if (ref[0] === '#') { const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10); if (!Number.isFinite(code)) fail('Invalid character reference "&' + ref + ';".'); buf += String.fromCodePoint(code); }
        else if (ref in ENTITIES) buf += ENTITIES[ref];
        else if (into.entity) { flush(); into(null, ref); }
        else fail('The entity "' + ref + '" was referenced, but not declared.');
      }
      flush();
    };
    const attrValue = (raw) => { let out = ''; decode(raw, (s) => { out += s; }); return out; };

    const doc = documentOf(null);
    const scopes = [new Map([['xml', XML_NS], ['', '']])];     // prefix -> uri, innermost last
    const lookup = (prefix, at) => { for (let k = scopes.length - 1; k >= 0; k--) if (scopes[k].has(prefix)) return scopes[k].get(prefix); return fail('The prefix "' + prefix + '" is not bound.', at); };
    const stack = [];                                          // open elements
    const parent = () => (stack.length ? stack[stack.length - 1] : doc);
    const push = (node) => { const p = parent(); node._parent = p; p._kids.push(node); };

    if (src.startsWith('<?xml', i) && /\s/.test(src[i + 5] || '')) { i += 5; until('?>', 'XML declaration'); }
    while (i < n) {
      if (src[i] !== '<') {
        const k = src.indexOf('<', i); const raw = src.slice(i, k < 0 ? n : k); i = k < 0 ? n : k;
        if (!stack.length) { if (raw.trim()) fail('Content is not allowed in ' + (doc.hasRootElement() ? 'trailing section.' : 'prolog.'), i - raw.length); continue; }
        const add = (s, ref) => push(ref ? entityRef(ref) : text(s)); add.entity = true;
        decode(raw, add);
        continue;
      }
      if (src.startsWith('<!--', i)) { i += 4; const c = until('-->', 'comment'); push(comment(c)); continue; }
      if (src.startsWith('<![CDATA[', i)) { if (!stack.length) fail('Content is not allowed in prolog.'); i += 9; push(text(until(']]>', 'CDATA section'), true)); continue; }
      if (src.startsWith('<?', i)) { i += 2; const target = name(); const data = until('?>', 'processing instruction').replace(/^\s+/, ''); push(pi(target, data)); continue; }
      if (src.startsWith('<!DOCTYPE', i)) {
        if (stack.length || doc.hasRootElement()) fail('Already seen doctype.');
        i += 9; ws(); const en = name(); ws();
        let pub = null, sys = null, subset = null;
        const lit = () => { const q = src[i]; if (q !== '"' && q !== "'") fail('The system identifier must begin with either a single or double quote character.'); i++; return until(q, 'DOCTYPE'); };
        if (src.startsWith('PUBLIC', i)) { i += 6; ws(); pub = lit(); ws(); sys = lit(); ws(); }
        else if (src.startsWith('SYSTEM', i)) { i += 6; ws(); sys = lit(); ws(); }
        if (src[i] === '[') { i++; subset = until(']', 'DOCTYPE').trim(); ws(); }
        if (src[i] !== '>') fail('The document type declaration must end with \'>\'.');
        i++; push(docType(en, pub, sys, subset)); continue;
      }
      if (src[i + 1] === '/') {
        const at = i; i += 2; const q = name(); ws();
        if (src[i] !== '>') fail('The end-tag for element type "' + q + '" must end with a \'>\' delimiter.');
        i++;
        const open = stack.pop();
        if (!open) fail('The markup in the document following the root element must be well-formed.', at);
        if (open._q !== q) fail('The element type "' + open._q + '" must be terminated by the matching end-tag "</' + open._q + '>".', at);
        scopes.pop(); continue;
      }
      // a start tag
      const at = i; i++;
      if (!stack.length && doc.hasRootElement()) fail('The markup in the document following the root element must be well-formed.', at);
      const q = name(); const attrs = []; const scope = new Map(); let empty = false;
      for (;;) {
        const hadWs = /\s/.test(src[i] || ''); ws();
        if (src[i] === '>') { i++; break; }
        if (src[i] === '/' && src[i + 1] === '>') { i += 2; empty = true; break; }
        if (i >= n) fail('XML document structures must start and end within the same entity.', at);
        if (!hadWs) fail('Element type "' + q + '" must be followed by either attribute specifications, ">" or "/>".');
        const an = name(); ws();
        if (src[i] !== '=') fail('Attribute name "' + an + '" associated with an element type "' + q + '" must be followed by the \' = \' character.');
        i++; ws();
        const quote = src[i]; if (quote !== '"' && quote !== "'") fail('Open quote is expected for attribute "' + an + '" associated with an element type "' + q + '".');
        i++; const rawV = until(quote, 'attribute value');
        if (rawV.includes('<')) fail('The value of attribute "' + an + '" associated with an element type "' + q + '" must not contain the \'<\' character.');
        const v = attrValue(rawV);
        if (an === 'xmlns') scope.set('', v);
        else if (an.startsWith('xmlns:')) scope.set(an.slice(6), v);
        else { if (attrs.some((a) => a.q === an)) fail('Attribute "' + an + '" was already specified for element "' + q + '".'); attrs.push({ q: an, v }); }
      }
      scopes.push(scope);
      const split = (qn) => { const c = qn.indexOf(':'); return c < 0 ? ['', qn] : [qn.slice(0, c), qn.slice(c + 1)]; };
      const [ep, en] = split(q);
      const el = element(en, namespace(ep, lookup(ep, at)));
      el._q = q;
      for (const [p, u] of scope) if (!(p === ep)) el._decls.push(namespace(p, u));
      for (const a of attrs) { const [ap, an] = split(a.q); el._attrs.push(attribute(an, a.v, ap ? namespace(ap, lookup(ap, at)) : NO_NS, el)); }   // an unprefixed attribute is in no namespace
      push(el);
      if (empty) scopes.pop(); else stack.push(el);
    }
    if (stack.length) fail('XML document structures must start and end within the same entity.');
    if (!doc.hasRootElement()) fail('Premature end of file.');
    return doc;
  }

  /* ---------- output ---------- */
  function format(mode) {
    let indent = mode === 'pretty' ? '  ' : null, eol = '\r\n', encoding = 'UTF-8', omitDecl = false, omitEnc = false;
    const textOf = (s) => (mode === 'pretty' ? s.trim() : mode === 'compact' ? s.replace(/\s+/g, ' ').trim() : s);
    const self = {
      setIndent: (s) => { indent = s == null ? null : String(s); return self; },
      setLineSeparator: (s) => { eol = String(s ?? ''); return self; },
      setEncoding: (e) => { encoding = String(e); return self; },
      setOmitDeclaration: (b) => { omitDecl = !!b; return self; },
      setOmitEncoding: (b) => { omitEnc = !!b; return self; },
      format: (target) => {
        if (!target || !target._type) throw new Error('Invalid argument: document');
        const out = [];
        const nl = (depth) => { if (indent != null) out.push(eol + indent.repeat(depth)); };
        const write = (node, depth, inScope) => {
          switch (node._type) {
            case 'TEXT': out.push(escText(textOf(node._v()))); return;
            case 'CDATA': out.push('<![CDATA[' + node._v() + ']]>'); return;
            case 'COMMENT': out.push('<!--' + node._v() + '-->'); return;
            case 'PROCESSINGINSTRUCTION': out.push('<?' + node.getTarget() + (node.getData() ? ' ' + node.getData() : '') + '?>'); return;
            case 'ENTITYREF': out.push('&' + node.getName() + ';'); return;
            case 'DOCTYPE': {
              const p = node.getPublicId(), s = node.getSystemId(), sub = node.getInternalSubset();
              out.push('<!DOCTYPE ' + node.getElementName() + (p != null ? ' PUBLIC "' + p + '" "' + (s ?? '') + '"' : s != null ? ' SYSTEM "' + s + '"' : '') + (sub ? ' [' + eol + sub + ']' : '') + '>'); return;
            }
            default: {
              const scope = new Map(inScope);
              const ns = node.getNamespace();
              let head = '<' + node.getQualifiedName();
              // Declare a namespace where it first comes into use, as JDOM's outputter does.
              const declare = (x) => { if (x._p === 'xml') return; if (scope.get(x._p) === x._u) return; if (!x._p && !x._u && !scope.get('')) return; scope.set(x._p, x._u); head += ' xmlns' + (x._p ? ':' + x._p : '') + '="' + escAttr(x._u) + '"'; };
              declare(ns);
              for (const d of node._decls) declare(d);
              for (const a of node._attrs) if (a.getNamespace()._p) declare(a.getNamespace());
              for (const a of node._attrs) head += ' ' + a._q() + '="' + escAttr(a.getValue()) + '"';
              // What is actually written inside: white-space-only text disappears when trimming.
              const kids = node._kids.filter((k) => !(k._type === 'TEXT' && mode !== 'raw' && !textOf(k._v())));
              if (!kids.length) { out.push(head + ' />'); return; }
              out.push(head + '>');
              const onlyText = kids.every((k) => k._type === 'TEXT' || k._type === 'CDATA' || k._type === 'ENTITYREF');
              const breaks = indent != null && !onlyText;
              for (const k of kids) { if (breaks) nl(depth + 1); write(k, depth + 1, scope); }
              if (breaks) nl(depth);
              out.push('</' + node.getQualifiedName() + '>');
            }
          }
        };
        if (target._type === 'DOCUMENT') {
          if (!omitDecl) out.push('<?xml version="1.0"' + (omitEnc ? '' : ' encoding="' + encoding + '"') + '?>' + eol);
          for (const k of target._kids) { write(k, 0, new Map([['', '']])); out.push(eol); }
        } else write(target, 0, new Map([['', '']]));
        return out.join('');
      },
    };
    return fx(self, 'Format');
  }

  return fx({
    ContentTypes,
    parse,
    createDocument: (root) => documentOf(root || null),
    createElement: (name, ns) => element(name, ns),
    createText: (t) => text(t),
    createCdata: (t) => text(t, true),
    createComment: (t) => comment(t),
    createDocType: (elementName, a, b) => (b !== undefined ? docType(String(elementName), String(a), String(b)) : a !== undefined ? docType(String(elementName), null, String(a)) : docType(String(elementName))),
    getNamespace: (a, b) => (b === undefined ? namespace('', String(a)) : namespace(String(a), String(b))),
    getNoNamespace: () => NO_NS,
    getXmlNamespace: () => namespace('xml', XML_NS),
    getPrettyFormat: () => format('pretty'),
    getCompactFormat: () => format('compact'),
    getRawFormat: () => format('raw'),
  }, 'XmlService');
}
