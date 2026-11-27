// png-squeeze: lossless PNG re-encoder for the make.fun png-squeeze bounty.
// Reads each 1280x720 RGBA screenshot from the input directory, reduces its
// colour type where that is exact (palette / grey / grey+alpha / RGB / RGBA),
// picks a filter per row, and writes the smallest PNG it can with its own
// optimal-parsing DEFLATE (zopfli-style: bounded hash-chain matching, a
// shortest-path parse under iterated Huffman cost tables, greedy block
// splitting). The filtered stream is also compressed with zlib level 9 and
// the shorter of the two streams is written, so a pathological input can
// never do worse than zlib's own best effort. One run answers the whole set;
// the work per image is fixed by the data, never by the clock, so two runs
// write byte-identical files. Plain JavaScript, Node built-ins only.
'use strict';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 and PNG framing ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; d[9] = colourType; // bit depth 8; compression, filter and interlace 0
  return d;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------- PNG decode (general colour types, any filter) ----------
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const dataAt = at + 8;
    const data = bytes.subarray(dataAt, dataAt + len);
    at += 12 + len;
    if (type === 'IHDR') header = { w: view.getUint32(dataAt), h: view.getUint32(dataAt + 4), ct: bytes[dataAt + 9] };
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { w, h, ct } = header;
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = w * ch;
  const raw = inflateSync(Buffer.concat(idat));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= ch ? samples[o + i - ch] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= ch ? samples[o + i - ch] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= ch ? samples[o + i - ch] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= ch ? samples[p + i - ch] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  const n = w * h, rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; }
  else if (ct === 0) for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = 255; }
  else if (ct === 4) for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  return { width: w, height: h, rgba };
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev === null ? 0 : prev[i], c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// ---------- image analysis: opacity, greyness, colour census ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
// A single fully transparent colour shared by every transparent pixel, never
// used by an opaque pixel, can move to a tRNS key instead of an alpha channel.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
// Palette orderings: 'count' | 'luminance' | 'nn' (greedy nearest-neighbour
// in RGBA space, transparent entries first, so neighbouring indices hold
// neighbouring colours and the filtered stream repeats).
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  let entries;
  if (order === 'nn') {
    const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaque = colours.filter((c) => c.rgba[3] === 255);
    const used = new Uint8Array(opaque.length);
    const seq = [];
    let cur = 0, best = -1;
    for (let i = 0; i < opaque.length; i++) if (opaque[i].count > best) { best = opaque[i].count; cur = i; }
    for (let k = 0; k < opaque.length; k++) {
      seq.push(opaque[cur]); used[cur] = 1;
      if (k === opaque.length - 1) break;
      const cr = opaque[cur].rgba;
      let bi = -1, bd = Infinity;
      for (let i = 0; i < opaque.length; i++) {
        if (used[i]) continue;
        const o = opaque[i].rgba;
        const dr = cr[0] - o[0], dg = cr[1] - o[1], db = cr[2] - o[2];
        const d = dr * dr * 3 + dg * dg * 6 + db * db + (cr[3] - o[3]) * (cr[3] - o[3]);
        if (d < bd) { bd = d; bi = i; }
      }
      cur = bi;
    }
    entries = [...transparent, ...seq];
  } else {
    entries = [...colours].sort((x, y) => {
      const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
      if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
      return y.count - x.count || x.word - y.word;
    });
  }
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'nn']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, name: 'pal-' + order });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, name: 'ct' + ct });
  return forms;
}

// ---------- per-row filter choice ----------
// choice: 0..4 (one filter for every row), 'minsum' (smallest signed sum per
// row), 'pairs' (fewest new byte pairs per row), 'brute' (each row tried
// under zlib level 1 with the previous 32 KiB as dictionary, cheapest wins).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      const rowBuf = new Uint8Array(stride + 1);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        rowBuf[0] = t; rowBuf.set(trial[t], 1);
        const cost = deflateSync(rowBuf, before.length === 0 ? { level: 1, memLevel: 9 } : { level: 1, memLevel: 9, dictionary: before }).length;
        if (cost < best) { best = cost; type = t; }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        let cost;
        if (choice === 'minsum') cost = signedSum(trial[t]);
        else { // pairs
          cost = 0; stamp++;
          for (let i = 1; i < trial[t].length; i++) {
            const pair = (trial[t][i - 1] << 8) | trial[t][i];
            if (seen[pair] !== stamp) { seen[pair] = stamp; cost++; }
          }
        }
        if (cost < best) { best = cost; type = t; }
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// ---------- DEFLATE tables ----------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l < (c === 28 ? 259 : LEN_BASE[c + 1]); l++) LEN_CODE[l] = c;
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DIST_CODE = new Uint8Array(32769);
for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d < (c === 29 ? 32769 : DIST_BASE[c + 1]); d++) DIST_CODE[d] = c;

// For a longest-match length L, the (length, length-code) options worth
// trying: one length per length code (the longest length that code covers).
const LEN_OPTS = [];
for (let L = 0; L < 259; L++) {
  const opts = [];
  for (let c = 0; c < 29; c++) {
    if (LEN_BASE[c] > L) break;
    const maxLen = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
    opts.push([Math.min(L, maxLen), c]);
  }
  LEN_OPTS.push(opts);
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

// ---------- Huffman lengths from frequencies (heap tree + length cap) ----------
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  let syms = 0;
  let only = -1;
  for (let i = 0; i < n; i++) if (freq[i] > 0) { syms++; only = i; }
  if (syms === 0) return len;
  if (syms === 1) { len[only] = 1; return len; }
  const nf = [], nl = [], nr = [];
  for (let i = 0; i < n; i++) { nf.push(freq[i]); nl.push(-1); nr.push(-1); }
  const heap = [];
  const less = (a, b) => nf[a] < nf[b] || (nf[a] === nf[b] && a < b);
  const push = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i]; heap[i] = heap[p]; heap[p] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i]; heap[i] = heap[m]; heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push(i);
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    nf.push(nf[a] + nf[b]); nl.push(a); nr.push(b);
    push(next++);
  }
  const root = pop();
  const stack = [[root, 0]];
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) { if (freq[node] > 0) len[node] = d; continue; }
    stack.push([nl[node], d + 1]);
    stack.push([nr[node], d + 1]);
  }
  // Length cap: move over-long codes into the max bucket, then rebalance
  // until the Kraft sum is exactly 2^maxBits.
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (len[i] > maxLen) maxLen = len[i];
  if (maxLen > maxBits) {
    const bl = new Uint32Array(maxBits + 2);
    for (let i = 0; i < n; i++) if (len[i] > 0) bl[Math.min(len[i], maxBits)]++;
    let total = 0;
    for (let d = 1; d <= maxBits; d++) total += bl[d] << (maxBits - d);
    const target = 1 << maxBits;
    while (total !== target) {
      bl[maxBits]--;
      let i = maxBits - 1;
      while (bl[i] === 0) i--;
      bl[i]--;
      bl[i + 1] += 2;
      total--;
    }
    const order = [];
    for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
    order.sort((a, b) => freq[b] - freq[a] || a - b);
    len.fill(0);
    let k = 0;
    for (let d = 1; d <= maxBits; d++) for (let j = 0; j < bl[d]; j++) len[order[k++]] = d;
  }
  return len;
}

// Canonical codes from lengths; returned codes are bit-reversed, ready for
// LSB-first emission.
function canonicalCodes(len) {
  const n = len.length;
  const maxBits = Math.max(1, ...len);
  const blCount = new Uint32Array(maxBits + 1);
  for (let i = 0; i < n; i++) if (len[i] > 0) blCount[len[i]]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const l = len[i];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let r = 0;
    for (let b = 0; b < l; b++) r = (r << 1) | ((c >> b) & 1);
    rev[i] = r;
  }
  return rev;
}

// ---------- LZ77 match finding (hash chains, bounded) ----------
// For each position, keeps the longest match and the nearest (most recent)
// match. The chain walk stops early once a match of 96+ is found after a
// few candidates: a longer match deep in the chain is rarely worth the walk.
function findMatches(data, maxChain) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Uint16Array(n);
  const nLen = new Uint16Array(n);
  const nDist = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(32768).fill(-1);
  const hashAt = (i) => (Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 0x9e3779b1) >>> 17) & 32767;
  for (let i = 0; i + 3 <= n; i++) {
    const h = hashAt(i);
    let p = head[h];
    let best = 0, bestD = 0, near = 0, nearD = 0;
    let walked = 0;
    while (p >= 0 && i - p <= 32768 && walked < maxChain) {
      const d = i - p;
      if (walked === 0) { nearD = d; }
      // Only a match longer than `best` can improve best; check the byte at
      // offset best first, so a candidate that cannot beat it is skipped.
      if (best === 0 || (i + best < n && data[p + best] === data[i + best])) {
        let l = 0;
        const maxL = Math.min(258, n - i);
        while (l < maxL && data[p + l] === data[i + l]) l++;
        if (walked === 0) near = l;
        if (l > best) {
          best = l; bestD = d;
          if (l >= 258) break;
          if (l >= 96 && walked >= 4) break;
        }
      }
      p = prev[p & 32767];
      walked++;
    }
    if (best >= 3) { mLen[i] = best; mDist[i] = bestD; }
    if (near >= 3) { nLen[i] = near; nDist[i] = nearD; }
    prev[i & 32767] = head[h];
    head[h] = i;
  }
  return { mLen, mDist, nLen, nDist };
}

// ---------- cost tables from Huffman lengths ----------
function costTables(litLen, distLen) {
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i];
  const lenCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) lenCost[c] = litLen[257 + c] + LEN_EXTRA[c];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_CODE[d]] + DIST_EXTRA[DIST_CODE[d]];
  return { litCost, lenCost, distCost };
}
// Cost tables from a parse's frequencies. Symbols the parse never used get a
// pseudocount of 1: without it their cost would be 0 and the next parse
// would exploit them as free codes, producing a parse far worse than
// estimated.
function costTablesFromFreqs(litF, distF) {
  const lf = Int32Array.from(litF);
  const df = Int32Array.from(distF);
  for (let i = 0; i < 288; i++) if (lf[i] === 0) lf[i] = 1;
  for (let i = 0; i < 30; i++) if (df[i] === 0) df[i] = 1;
  return costTables(huffmanLengths(lf, 15), huffmanLengths(df, 15));
}

// ---------- optimal parse ----------
// sLit[i] = literal byte (0..255) or -1 for a match; sLen[i] = match length
// (0 for a literal); sDist[i] = match distance. Returns the symbol stream
// and its estimated bit cost under the given tables.
function optimalParse(data, m, litCost, lenCost, distCost) {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(n + 1); // 0 = literal, else match length
  const chDist = new Int32Array(n + 1);
  const { mLen, mDist, nLen, nDist } = m;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choice[i + 1] = 0; }
    const L = mLen[i];
    if (L >= 3) {
      const D = mDist[i];
      const dc = distCost[D];
      const opts = LEN_OPTS[L];
      for (let k = 0; k < opts.length; k++) {
        const len = opts[k][0];
        const nc = ci + lenCost[opts[k][1]] + dc;
        if (nc < cost[i + len]) { cost[i + len] = nc; choice[i + len] = len; chDist[i + len] = D; }
      }
    }
    const NL = nLen[i];
    if (NL >= 3 && nDist[i] !== mDist[i]) {
      const D = nDist[i];
      const dc = distCost[D];
      const opts = LEN_OPTS[NL];
      for (let k = 0; k < opts.length; k++) {
        const len = opts[k][0];
        const nc = ci + lenCost[opts[k][1]] + dc;
        if (nc < cost[i + len]) { cost[i + len] = nc; choice[i + len] = len; chDist[i + len] = D; }
      }
    }
  }
  // Reconstruct backwards (choice[x] describes the symbol ending at x).
  const revLit = [], revLen = [], revDist = [], revPos = [];
  let x = n;
  while (x > 0) {
    const c = choice[x];
    if (c === 0) {
      revLit.push(data[x - 1]); revLen.push(0); revDist.push(0); revPos.push(x - 1);
      x -= 1;
    } else {
      revLit.push(-1); revLen.push(c); revDist.push(chDist[x]); revPos.push(x - c);
      x -= c;
    }
  }
  revLit.reverse(); revLen.reverse(); revDist.reverse(); revPos.reverse();
  return { sLit: Int32Array.from(revLit), sLen: Int32Array.from(revLen), sDist: Int32Array.from(revDist), sPos: Int32Array.from(revPos), estBits: cost[n] };
}

function symbolFreqs(sym) {
  const litF = new Int32Array(288);
  const distF = new Int32Array(30);
  const { sLit, sLen, sDist } = sym;
  for (let i = 0; i < sLit.length; i++) {
    if (sLit[i] >= 0) litF[sLit[i]]++;
    else { litF[257 + LEN_CODE[sLen[i]]]++; distF[DIST_CODE[sDist[i]]]++; }
  }
  litF[256]++; // end of block
  distF[0]++; // always at least one dist code
  return { litF, distF };
}

// RLE of the lit/dist code lengths into code-length-code symbols.
function rleLengths2(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const seq = [];
  const clFreq = new Int32Array(19);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push(18, take - 11); clFreq[18]++; r -= take; }
      if (r >= 3) { seq.push(17, r - 3); clFreq[17]++; r = 0; }
      while (r > 0) { seq.push(0); clFreq[0]++; r--; }
    } else {
      seq.push(v); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push(16, take - 3); clFreq[16]++; r -= take; }
      while (r > 0) { seq.push(v); clFreq[v]++; r--; }
    }
    i += run;
  }
  return { seq, clFreq, hlit, hdist };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function dynHeaderBits(litLen, distLen) {
  const { seq, clFreq, hlit, hdist } = rleLengths2(litLen, distLen);
  const clLen = huffmanLengths(clFreq, 7);
  let clUsed = 0;
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) clUsed++;
  if (clUsed < 2) return Infinity; // a single-symbol code-length code is invalid
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + hclen * 3;
  for (let i = 0; i < seq.length;) {
    const s = seq[i++];
    bits += clLen[s];
    if (s === 16) { bits += 2; i++; }
    else if (s === 17) { bits += 3; i++; }
    else if (s === 18) { bits += 7; i++; }
  }
  return bits;
}

// Block cost: the cheaper of a dynamic-Huffman block and a fixed-Huffman
// block, including the header bits and the length/distance extra bits.
function blockCost(litF, distF) {
  const litLen = huffmanLengths(litF, 15);
  const distLen = huffmanLengths(distF, 15);
  let dyn = dynHeaderBits(litLen, distLen);
  if (dyn !== Infinity) {
    let s = dyn;
    for (let i = 0; i < 288; i++) s += litF[i] * (litLen[i] + (i >= 257 && i <= 285 ? LEN_EXTRA[i - 257] : 0));
    for (let i = 0; i < 30; i++) s += distF[i] * (distLen[i] + DIST_EXTRA[i]);
    dyn = s;
  }
  let fix = 3;
  for (let i = 0; i < 288; i++) fix += litF[i] * (FIXED_LIT_LEN[i] + (i >= 257 && i <= 285 ? LEN_EXTRA[i - 257] : 0));
  for (let i = 0; i < 30; i++) fix += distF[i] * (5 + DIST_EXTRA[i]);
  return Math.min(dyn, fix);
}

// ---------- bit writer ----------
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
  }
  write(value, count) {
    this.bitbuf |= (value << this.bitcnt) >>> 0;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  align() {
    if (this.bitcnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.pos); }
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- encode one block of symbols ----------
function writeBlock(w, sym, from, to, isLast, litLen, distLen, useFixed) {
  w.write(isLast ? 1 : 0, 1);
  let lLen, dLen, lCode, dCode;
  if (useFixed) {
    w.write(1, 2); // BTYPE 01
    lLen = FIXED_LIT_LEN; dLen = new Uint8Array(30).fill(5);
    lCode = canonicalCodes(lLen); dCode = canonicalCodes(dLen);
  } else {
    w.write(2, 2); // BTYPE 10
    lLen = litLen; dLen = distLen;
    const { seq, clFreq, hlit, hdist } = rleLengths2(litLen, distLen);
    const clLen = huffmanLengths(clFreq, 7);
    const clCode = canonicalCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.write(clLen[CL_ORDER[i]], 3);
    for (let i = 0; i < seq.length;) {
      const s = seq[i++];
      w.write(clCode[s], clLen[s]);
      if (s === 16) w.write(seq[i++], 2);
      else if (s === 17) w.write(seq[i++], 3);
      else if (s === 18) w.write(seq[i++], 7);
    }
    lCode = canonicalCodes(lLen); dCode = canonicalCodes(dLen);
  }
  const { sLit, sLen, sDist } = sym;
  for (let i = from; i < to; i++) {
    if (sLit[i] >= 0) {
      w.write(lCode[sLit[i]], lLen[sLit[i]]);
    } else {
      const lc = LEN_CODE[sLen[i]];
      w.write(lCode[257 + lc], lLen[257 + lc]);
      w.write(sLen[i] - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = DIST_CODE[sDist[i]];
      w.write(dCode[dc], dLen[dc]);
      w.write(sDist[i] - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.write(lCode[256], lLen[256]); // end of block
}

// ---------- block planning: 64 KiB blocks, then greedy merge ----------
function planBlocks(sym, doSplit) {
  const bounds = [0];
  let nextSplit = doSplit ? 65536 : Infinity;
  for (let i = 0; i < sym.sPos.length; i++) {
    if (sym.sPos[i] >= nextSplit) { bounds.push(i); nextSplit += 65536; }
  }
  bounds.push(sym.sLit.length);
  const blocks = [];
  for (let b = 0; b < bounds.length - 1; b++) {
    const lf = new Int32Array(288), df = new Int32Array(30);
    for (let i = bounds[b]; i < bounds[b + 1]; i++) {
      if (sym.sLit[i] >= 0) lf[sym.sLit[i]]++;
      else { lf[257 + LEN_CODE[sym.sLen[i]]]++; df[DIST_CODE[sym.sDist[i]]]++; }
    }
    lf[256]++; df[0]++;
    blocks.push({ from: bounds[b], to: bounds[b + 1], lf, df, cost: blockCost(lf, df) });
  }
  for (;;) {
    let merged = false;
    for (let b = 0; b < blocks.length - 1; b++) {
      const A = blocks[b], B = blocks[b + 1];
      const lf = new Int32Array(288), df = new Int32Array(30);
      for (let i = 0; i < 288; i++) lf[i] = A.lf[i] + B.lf[i] - (i === 256 ? 1 : 0); // one EOB, not two
      for (let i = 0; i < 30; i++) df[i] = A.df[i] + B.df[i] - (i === 0 ? 1 : 0);
      const mc = blockCost(lf, df);
      if (mc < A.cost + B.cost) {
        A.to = B.to; A.lf = lf; A.df = df; A.cost = mc;
        blocks.splice(b + 1, 1);
        merged = true;
      }
    }
    if (!merged) break;
  }
  return blocks;
}
const planBits = (blocks) => blocks.reduce((s, b) => s + b.cost, 0);

// ---------- optimal deflate of `data` -> a zlib stream ----------
// Two starting points for the cost model are tried: fixed Huffman costs
// (which favour matches) and a histogram seed (a byte frequent in the data
// is cheap as a literal, which favours literals). Either can settle in a
// bad basin on its own; the first pass from each is compared and the better
// basin is iterated. The best encoding across all passes is kept.
function deflateOptimal(data) {
  const passes = 3;
  const n = data.length;
  // Small filtered streams (1 byte/pixel forms) afford a deep chain walk;
  // large streams use a shallow one: long chains rarely improve them, and
  // the walk is where the time goes. The shallow chain keeps a run near
  // 35 s of CPU on a single core, well inside the 60 s wall even if the
  // grader's core is slower than this machine's.
  const maxChain = data.length <= 1048576 ? 1024 : 64;
  const matches = findMatches(data, maxChain);
  const histF = new Int32Array(288);
  for (let i = 0; i < n; i++) histF[data[i]]++;
  histF[256] = 1; // end of block
  for (let c = 0; c < 29; c++) histF[257 + c] = 1; // length codes: pseudocount
  const histD = new Int32Array(30).fill(1);
  const seeds = [
    costTables(FIXED_LIT_LEN, new Uint8Array(30).fill(5)),
    costTablesFromFreqs(histF, histD),
  ];
  let bestSym = null, bestBlocks = null, bestBits = Infinity;
  const firsts = [];
  for (const seed of seeds) {
    const sym = optimalParse(data, matches, seed.litCost, seed.lenCost, seed.distCost);
    const blocks = planBlocks(sym, true);
    const bits = planBits(blocks);
    firsts.push({ sym, blocks, bits });
    if (bits < bestBits) { bestBits = bits; bestSym = sym; bestBlocks = blocks; }
  }
  const winner = firsts[0].bits <= firsts[1].bits ? firsts[0] : firsts[1];
  const wf = symbolFreqs(winner.sym);
  let ct = costTablesFromFreqs(wf.litF, wf.distF);
  for (let pass = 1; pass < passes; pass++) {
    const sym = optimalParse(data, matches, ct.litCost, ct.lenCost, ct.distCost);
    const blocks = planBlocks(sym, true);
    const bits = planBits(blocks);
    if (bits < bestBits) { bestBits = bits; bestSym = sym; bestBlocks = blocks; }
    const { litF, distF } = symbolFreqs(sym);
    ct = costTablesFromFreqs(litF, distF);
  }
  const sym = bestSym, blocks = bestBlocks;

  const w = new BitWriter(n + 65536);
  w.write(0x78, 8); w.write(0x9c, 8); // zlib header 0x78 0x9C
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    const ll = huffmanLengths(blk.lf, 15);
    const dl = huffmanLengths(blk.df, 15);
    let dyn = dynHeaderBits(ll, dl);
    if (dyn !== Infinity) {
      let s = dyn;
      for (let i = 0; i < 288; i++) s += blk.lf[i] * (ll[i] + (i >= 257 && i <= 285 ? LEN_EXTRA[i - 257] : 0));
      for (let i = 0; i < 30; i++) s += blk.df[i] * (dl[i] + DIST_EXTRA[i]);
      dyn = s;
    }
    let fix = 3;
    for (let i = 0; i < 288; i++) fix += blk.lf[i] * (FIXED_LIT_LEN[i] + (i >= 257 && i <= 285 ? LEN_EXTRA[i - 257] : 0));
    for (let i = 0; i < 30; i++) fix += blk.df[i] * (5 + DIST_EXTRA[i]);
    const useFixed = fix <= dyn;
    writeBlock(w, sym, blk.from, blk.to, b === blocks.length - 1, ll, dl, useFixed);
  }
  w.align();
  const ad = adler32(data);
  const out = new Uint8Array(w.pos + 4);
  out.set(w.bytes(), 0);
  out[w.pos] = (ad >>> 24) & 0xff; out[w.pos + 1] = (ad >>> 16) & 0xff; out[w.pos + 2] = (ad >>> 8) & 0xff; out[w.pos + 3] = ad & 0xff;
  return out;
}

// ---------- per-image pipeline ----------
// Screen the candidate forms and filters with zlib level 6, trying the
// expensive per-row 'brute' filter only on the winning form, then compress
// the winner's filtered stream with the optimal deflate and with zlib level
// 9, keeping whichever stream is shorter.
function encodeOne(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const choices = form.colourType === 3 ? [0, 'minsum'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  const brute = filtered(best.form.samples, width, height, best.form.bpp, 'brute');
  const bruteZlib = deflateSync(brute, SCREEN);
  if (bruteZlib.length + chunkBytes(best.form) < best.bytes) best = { form: best.form, data: brute, bytes: bruteZlib.length + chunkBytes(best.form) };

  const opt = deflateOptimal(best.data);
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  const idat = opt.length <= z9.length ? opt : z9;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------- main: answer every instance in the input directory ----------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const { width, height, rgba } = decodePng(new Uint8Array(bytes));
  const png = encodeOne(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
