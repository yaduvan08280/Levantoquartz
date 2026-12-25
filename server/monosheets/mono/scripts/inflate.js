import { crc32 } from './crc32.js';
// ============================================================
//  Mono Scripts — synchronous DEFLATE for Utilities.zip/unzip/gzip/ungzip
//  ------------------------------------------------------------
//  Apps Script's Utilities are synchronous; the browser's
//  (De)CompressionStream is not. inflate() follows RFC 1951 (structure as
//  in zlib's reference "puff"); deflate() writes fixed-Huffman blocks with
//  a simple LZ77 hash matcher - a valid stream every inflater reads.
//  Checked against Node's zlib in tests/scriptServices.test.js.
// ============================================================
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function huffman(lengths, n) {
  const count = new Uint16Array(16), symbol = new Uint16Array(n);
  for (let i = 0; i < n; i++) count[lengths[i]]++;
  count[0] = 0;
  const offs = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + count[i - 1];
  for (let i = 0; i < n; i++) if (lengths[i]) symbol[offs[lengths[i]]++] = i;
  return { count, symbol };
}

/** Raw DEFLATE -> bytes. */
export function inflateRaw(input) {
  const src = input instanceof Uint8Array ? input : Uint8Array.from(input);
  let pos = 0, bitbuf = 0, bitcnt = 0;
  let out = new Uint8Array(Math.max(1024, src.length * 4)), outLen = 0;
  const need = (n) => { if (outLen + n > out.length) { let sz = out.length * 2; while (sz < outLen + n) sz *= 2; const o = new Uint8Array(sz); o.set(out.subarray(0, outLen)); out = o; } };
  const bits = (n) => {
    let v = bitbuf;
    while (bitcnt < n) { if (pos >= src.length) throw new Error('Unexpected end of compressed data'); v |= src[pos++] << bitcnt; bitcnt += 8; }
    bitbuf = v >>> n; bitcnt -= n;
    return v & ((1 << n) - 1);
  };
  const decode = (h) => {
    let code = 0, first = 0, index = 0;
    for (let len = 1; len < 16; len++) {
      code |= bits(1);
      const count = h.count[len];
      if (code - count < first) return h.symbol[index + (code - first)];
      index += count; first += count; first <<= 1; code <<= 1;
    }
    throw new Error('Invalid compressed data (bad code)');
  };
  const codes = (lencode, distcode) => {
    for (;;) {
      let sym = decode(lencode);
      if (sym < 256) { need(1); out[outLen++] = sym; continue; }
      if (sym === 256) return;
      sym -= 257;
      if (sym >= 29) throw new Error('Invalid compressed data (bad length)');
      const len = LBASE[sym] + bits(LEXT[sym]);
      const ds = decode(distcode);
      if (ds >= 30) throw new Error('Invalid compressed data (bad distance)');
      const dist = DBASE[ds] + bits(DEXT[ds]);
      if (dist > outLen) throw new Error('Invalid compressed data (distance too far back)');
      need(len);
      for (let i = 0; i < len; i++) { out[outLen] = out[outLen - dist]; outLen++; }
    }
  };
  let fixedL = null, fixedD = null;
  let last;
  do {
    last = bits(1);
    const type = bits(2);
    if (type === 0) {
      bitbuf = 0; bitcnt = 0;
      if (pos + 4 > src.length) throw new Error('Unexpected end of compressed data');
      const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8); pos += 4;
      if (len !== (~nlen & 0xffff)) throw new Error('Invalid compressed data (stored length)');
      need(len); out.set(src.subarray(pos, pos + len), outLen); outLen += len; pos += len;
    } else if (type === 1) {
      if (!fixedL) {
        const l = new Uint8Array(288); for (let i = 0; i < 144; i++) l[i] = 8; for (let i = 144; i < 256; i++) l[i] = 9; for (let i = 256; i < 280; i++) l[i] = 7; for (let i = 280; i < 288; i++) l[i] = 8;
        fixedL = huffman(l, 288); const d = new Uint8Array(30).fill(5); fixedD = huffman(d, 30);
      }
      codes(fixedL, fixedD);
    } else if (type === 2) {
      const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
      const lengths = new Uint8Array(320);
      for (let i = 0; i < ncode; i++) lengths[ORDER[i]] = bits(3);
      const lencode = huffman(lengths, 19);
      let i = 0; const all = new Uint8Array(nlen + ndist);
      while (i < nlen + ndist) {
        const sym = decode(lencode);
        if (sym < 16) all[i++] = sym;
        else {
          let len = 0, rep;
          if (sym === 16) { if (!i) throw new Error('Invalid compressed data (repeat with no first length)'); len = all[i - 1]; rep = 3 + bits(2); }
          else if (sym === 17) rep = 3 + bits(3); else rep = 11 + bits(7);
          if (i + rep > nlen + ndist) throw new Error('Invalid compressed data (too many lengths)');
          while (rep--) all[i++] = len;
        }
      }
      codes(huffman(all.subarray(0, nlen), nlen), huffman(all.subarray(nlen), ndist));
    } else throw new Error('Invalid compressed data (block type 3)');
  } while (!last);
  return out.slice(0, outLen);
}

/** Bytes -> raw DEFLATE (fixed Huffman, greedy LZ77 with a 3-byte hash). */
export function deflateRaw(input) {
  const src = input instanceof Uint8Array ? input : Uint8Array.from(input);
  const out = []; let bitbuf = 0, bitcnt = 0;
  const put = (v, n) => { bitbuf |= v << bitcnt; bitcnt += n; while (bitcnt >= 8) { out.push(bitbuf & 255); bitbuf >>>= 8; bitcnt -= 8; } };
  const rev = (v, n) => { let r = 0; for (let i = 0; i < n; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r; };
  const lit = (s) => { if (s < 144) put(rev(0x30 + s, 8), 8); else if (s < 256) put(rev(0x190 + s - 144, 9), 9); else if (s < 280) put(rev(s - 256, 7), 7); else put(rev(0xc0 + s - 280, 8), 8); };
  put(1, 1); put(1, 2);                                   // final block, fixed Huffman
  const head = new Int32Array(1 << 15).fill(-1), prev = new Int32Array(src.length);
  const h3 = (i) => ((src[i] << 10) ^ (src[i + 1] << 5) ^ src[i + 2]) & 0x7fff;
  let i = 0;
  while (i < src.length) {
    let best = 0, bestD = 0;
    if (i + 2 < src.length) {
      const h = h3(i); let j = head[h], tries = 64;
      while (j >= 0 && i - j <= 32768 && tries--) {
        let l = 0; while (l < 258 && i + l < src.length && src[j + l] === src[i + l]) l++;
        if (l > best) { best = l; bestD = i - j; if (l === 258) break; }
        j = prev[j];
      }
      prev[i] = head[h]; head[h] = i;
    }
    if (best >= 3) {
      let s = 0; while (s < 28 && LBASE[s + 1] <= best) s++;
      lit(257 + s); if (LEXT[s]) put(best - LBASE[s], LEXT[s]);
      let d = 0; while (d < 29 && DBASE[d + 1] <= bestD) d++;
      put(rev(d, 5), 5); if (DEXT[d]) put(bestD - DBASE[d], DEXT[d]);
      for (let k = 1; k < best; k++) { const p = i + k; if (p + 2 < src.length) { const h = h3(p); prev[p] = head[h]; head[h] = p; } }
      i += best;
    } else { lit(src[i]); i++; }
  }
  lit(256);
  if (bitcnt) out.push(bitbuf & 255);
  return Uint8Array.from(out);
}

/** gzip framing around deflateRaw (RFC 1952). */
export function gzip(bytes, name) {
  const body = deflateRaw(bytes); const nm = name ? new TextEncoder().encode(name) : null;
  const head = [0x1f, 0x8b, 8, nm ? 8 : 0, 0, 0, 0, 0, 0, 255];
  const tail = new Uint8Array(8); const dv = new DataView(tail.buffer); dv.setUint32(0, crc32(bytes), true); dv.setUint32(4, bytes.length >>> 0, true);
  const parts = [Uint8Array.from(head), ...(nm ? [nm, Uint8Array.of(0)] : []), body, tail];
  const all = new Uint8Array(parts.reduce((a, b) => a + b.length, 0)); let p = 0; for (const b of parts) { all.set(b, p); p += b.length; }
  return all;
}
export function gunzip(bytes) {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8) throw new Error('Could not decompress gzip.');
  const flg = bytes[3]; let p = 10; let name = null;
  if (flg & 4) { const x = bytes[p] | (bytes[p + 1] << 8); p += 2 + x; }
  if (flg & 8) { const s = p; while (bytes[p]) p++; name = new TextDecoder().decode(bytes.subarray(s, p)); p++; }
  if (flg & 16) { while (bytes[p]) p++; p++; }
  if (flg & 2) p += 2;
  const data = inflateRaw(bytes.subarray(p, bytes.length - 8));
  const dv = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 8, 8);
  if (dv.getUint32(0, true) !== crc32(data)) throw new Error('Could not decompress gzip: checksum mismatch.');
  return { data, name };
}
