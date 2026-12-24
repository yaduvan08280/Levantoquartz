// ============================================================
//  Mono Scripts — RSA signatures for Utilities.computeRsaSha256Signature
//  ------------------------------------------------------------
//  RSASSA-PKCS1-v1_5 (RFC 8017) with SHA-1 or SHA-256, from a PEM private
//  key (PKCS#8 "BEGIN PRIVATE KEY" or PKCS#1 "BEGIN RSA PRIVATE KEY") - what
//  scripts use to sign service-account JWTs. Synchronous like Apps Script,
//  with BigInt and the CRT. Checked against Node's crypto in tests.
// ============================================================
import { digest } from './hash.js';

const PREFIX = {
  SHA_1: [0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14],
  SHA_256: [0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20],
};
function der(bytes, pos = 0) {
  const tag = bytes[pos]; let len = bytes[pos + 1]; let p = pos + 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + bytes[p + i]; p += n; }
  return { tag, start: p, end: p + len };
}
function children(bytes, node) { const out = []; let p = node.start; while (p < node.end) { const c = der(bytes, p); out.push(c); p = c.end; } return out; }
const toBig = (bytes, node) => { let h = ''; for (let i = node.start; i < node.end; i++) h += bytes[i].toString(16).padStart(2, '0'); return BigInt('0x' + (h || '0')); };
function b64(s) { const bin = typeof atob === 'function' ? atob(s) : Buffer.from(s, 'base64').toString('binary'); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }

export function parsePrivateKey(pem) {
  const m = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]*?)-----END (RSA )?PRIVATE KEY-----/.exec(String(pem).replace(/\\n/g, '\n'));
  if (!m) throw new Error('Invalid argument: key (expected a PEM private key)');
  let bytes = b64(m[2].replace(/\s+/g, ''));
  let seq = der(bytes);
  if (!m[1]) {                                         // PKCS#8: unwrap the OCTET STRING
    const parts = children(bytes, seq); const oct = parts[2];
    if (!oct || oct.tag !== 0x04) throw new Error('Invalid argument: key');
    bytes = bytes.subarray(oct.start, oct.end); seq = der(bytes);
  }
  const f = children(bytes, seq).map((n) => toBig(bytes, n));
  const [, n, e, d, p, q, dp, dq, qi] = f;
  return { n, e, d, p, q, dp, dq, qi, bytes: (n.toString(16).length + 1) >> 1 };
}
function modpow(b, e, m) { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }

/** Signature bytes (unsigned) of `data` (Uint8Array) with `algorithm` 'SHA_1' | 'SHA_256'. */
export function rsaSign(algorithm, data, pem) {
  const k = parsePrivateKey(pem);
  const h = digest(algorithm, data);
  const t = [...PREFIX[algorithm], ...h];
  if (k.bytes < t.length + 11) throw new Error('Invalid argument: key too short');
  const em = new Uint8Array(k.bytes); em[0] = 0; em[1] = 1; em.fill(0xff, 2, k.bytes - t.length - 1); em[k.bytes - t.length - 1] = 0; em.set(t, k.bytes - t.length);
  let m = 0n; for (const x of em) m = (m << 8n) | BigInt(x);
  const m1 = modpow(m, k.dp, k.p), m2 = modpow(m, k.dq, k.q);
  const hh = (k.qi * ((m1 - m2) % k.p + k.p)) % k.p;
  const s = m2 + hh * k.q;
  let hex = s.toString(16); hex = hex.padStart(k.bytes * 2, '0');
  const out = new Uint8Array(k.bytes); for (let i = 0; i < k.bytes; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
