// squeeze-png: a lossless PNG re-encoder that writes 1280x720 RGBA screenshots in as
// few bytes as it can. It decodes the stored input, works out what the picture
// actually holds (few colours? all grey? a single transparent colour?), picks the
// cheapest colour form for it, chooses a filter for every row by actually weighing
// each candidate with zlib, and writes the winner with zlib at its hardest setting.
//
// Usage: node main.ts  (reads /input/<id>/image.png, writes /output/<id>/image.png)
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the two directories, which is
//   how the kit's practice set is graded locally.
// Only Node's built-ins are used, and nothing about the run varies: no clock, no
// randomness, so the same input always produces the same bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk assembly, and a small decoder.
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    out.set(chunkBytes(type, data), at);
    at += 12 + data.length;
  }
  return out;
}

function ihdrBytes(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

// Decode a PNG file into RGBA bytes. Handles the colour types the contest
// allows (0, 2, 3, 4, 6) at bit depth 8, non-interlaced.
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType] as number;
  const stride = width * channels;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (filter === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (filter === 2) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (filter === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] =
          raw[src + i] +
          (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + predictPaeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = (palette as Uint8Array)[e * 3];
      rgba[d + 1] = (palette as Uint8Array)[e * 3 + 1];
      rgba[d + 2] = (palette as Uint8Array)[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// PNG row filters.
// ---------------------------------------------------------------------------

function predictPaeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  return pb <= pc ? up : upLeft;
}

function filterOneRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - predictPaeth(a, b, c);
    }
  }
}

// The minimum-sum cost of a filtered row: bytes read as signed values, summed
// by magnitude. Small values mean the row is mostly flat after filtering.
function signedMagnitudeSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// The fewest-distinct-pairs cost of a filtered row: how many different pairs of
// neighbouring bytes it holds. A row whose filtered bytes repeat a small set of
// pairs is one zlib can match cheaply, so this often picks better than minsum.
function distinctPairs(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// What the picture holds.
// ---------------------------------------------------------------------------

interface ColourInfo {
  r: number;
  g: number;
  b: number;
  a: number;
  word: number;
  count: number;
}

interface PictureFacts {
  opaque: boolean;
  grey: boolean;
  colours: ColourInfo[] | null; // null when more than 256 distinct colours
  key: number; // transparent-key value, or -1 when the picture has none
}

function analysePicture(rgba: Uint8Array): PictureFacts {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  let colours: ColourInfo[] | null = null;
  if (!tooMany) {
    colours = [];
    for (const [w, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(w).buffer);
      colours.push({ r: b[0], g: b[1], b: b[2], a: b[3], word: w, count });
    }
  }
  // One fully transparent value that no opaque pixel shares: the picture can
  // then drop its alpha channel and name that value in a tRNS chunk instead.
  let key = -1;
  if (!opaque) {
    let candidate = -1;
    let ok = true;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) {
        ok = false;
        break;
      }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (candidate === -1) candidate = v;
      else if (candidate !== v) {
        ok = false;
        break;
      }
    }
    if (ok && candidate !== -1) {
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === candidate) {
          ok = false;
          break;
        }
      }
      if (ok) key = candidate;
    }
  }
  return { opaque, grey, colours, key };
}

// ---------------------------------------------------------------------------
// The colour forms an image can be written in.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  // Filter choices this form is screened with: a fixed type, 'minsum', 'pairs',
  // or 'brute' (each row weighed by zlib itself).
  choices: Array<number | 'minsum' | 'pairs' | 'brute'>;
}

function luminanceOf(c: ColourInfo): number {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

// Order palette entries: transparent ones first (short tRNS), then by the
// given rule. A deterministic tie-break on the raw word keeps runs identical.
function orderPalette(colours: ColourInfo[], rule: 'count' | 'luminance'): ColourInfo[] {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (rule === 'luminance') return luminanceOf(x) - luminanceOf(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba: Uint8Array, colours: ColourInfo[], rule: 'count' | 'luminance'): Form {
  const entries = orderPalette(colours, rule);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i + 1;
  });
  const trns =
    lastTransparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, lastTransparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]) as number;
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    choices: [0, 'minsum', 'pairs', 'brute'],
  };
}

function channelSamples(rgba: Uint8Array, colourType: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function formsOf(rgba: Uint8Array, facts: PictureFacts): Form[] {
  const forms: Form[] = [];
  if (facts.colours !== null) {
    forms.push(paletteForm(rgba, facts.colours, 'count'));
    forms.push(paletteForm(rgba, facts.colours, 'luminance'));
    if (!facts.grey) return forms;
  }
  const key = facts.opaque ? -1 : facts.key;
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (facts.grey) {
    colourType = facts.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    colourType = facts.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType] as number;
  forms.push({
    colourType,
    bpp,
    samples: channelSamples(rgba, colourType),
    plte: null,
    trns,
    choices: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering a whole image by one choice.
// ---------------------------------------------------------------------------

// How much filtered data brute force keeps as the dictionary for a row's trials.
const BRUTE_CONTEXT = 32768;
// The zlib level brute force weighs a row's trials at. Level 6 costs about the
// same as level 4 here and judges the trials slightly more faithfully.
const BRUTE_LEVEL = 6;

function filterImage(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | 'minsum' | 'pairs' | 'brute',
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterOneRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterOneRow(t, cur, prev, bpp, trials[t]);
      let cost: number;
      if (choice === 'minsum') {
        cost = signedMagnitudeSum(trials[t]);
      } else if (choice === 'pairs') {
        cost = distinctPairs(trials[t], seen, ++stamp);
      } else {
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(trials[t], 1);
        cost = deflateSync(row, {
          level: BRUTE_LEVEL,
          memLevel: 9,
          ...(before.length === 0 ? {} : { dictionary: before }),
        }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening: weigh every form and filter choice with zlib, keep the smallest.
// ---------------------------------------------------------------------------

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY });

interface Candidate {
  form: Form;
  raw: Uint8Array;
  bytes: number;
}

// Weigh every form and filter choice with zlib, and keep the two smallest:
// the order at the screening level is not always the order at the hardest
// level, so the runner-up gets a final chance below.
function screenCandidates(rgba: Uint8Array, width: number, height: number): Candidate[] {
  const ranked: Candidate[] = [];
  for (const form of formsOf(rgba, analysePicture(rgba))) {
    const overhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.choices) {
      const raw = filterImage(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(raw, SCREEN);
      const bytes = z.length + overhead;
      ranked.push({ form, raw, bytes });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked.slice(0, 2);
}

// ---------------------------------------------------------------------------
// Writing the answer.
// ---------------------------------------------------------------------------

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const finalists = screenCandidates(rgba, width, height);
  // Re-compress each finalist at the hardest setting several ways: zlib's
  // memory level and strategy both move the result a little either way, and
  // which way wins depends on the picture, so weigh them and keep the best.
  const settings = [
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED },
  ];
  let bestForm: Form | null = null;
  let bestIdat: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (const c of finalists) {
    const overhead = (c.form.plte === null ? 0 : 12 + c.form.plte.length) + (c.form.trns === null ? 0 : 12 + c.form.trns.length);
    for (const s of settings) {
      const z = deflateSync(c.raw, s);
      if (z.length + overhead < bestBytes) {
        bestBytes = z.length + overhead;
        bestForm = c.form;
        bestIdat = new Uint8Array(z);
      }
    }
  }
  const form = bestForm as Form;
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrBytes(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', bestIdat as Uint8Array]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), encodeImage(rgba, width, height));
}
