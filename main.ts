// Squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// For every input image it tries the exact representations PNG allows —
// palette (colour type 3), grey (0), grey+alpha (4), RGB (2) and RGBA (6),
// with a tRNS key instead of an alpha channel when the image's transparency
// is a single fully transparent value — filters each candidate's rows
// several ways, weighs every candidate with a fast zlib pass, and writes the
// winner with the best of a few level-9 encodings. Every step is decided by
// byte counts alone, never by the clock, so two runs write identical files.
//
// Run contract (program/v1): node main.ts reads /input/<id>/image.png (or
// $MAKEFUN_INPUT_DIR) and writes /output/<id>/image.png (or
// $MAKEFUN_OUTPUT_DIR), creating each output directory itself.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG writing: CRC-32, chunks, and the file assembled from a chosen form.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(name, data) {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function pngFile(width, height, form, zlibStream) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth 8, always: the checker reads nothing else
  ihdr[9] = form.colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  let overhead = 8 + 25 + 12 + 12; // signature, IHDR chunk, IDAT header/CRC, IEND chunk
  if (form.plte !== null) {
    parts.push(chunk('PLTE', form.plte));
    overhead += form.plte.length + 12;
  }
  if (form.trns !== null) {
    parts.push(chunk('tRNS', form.trns));
    overhead += form.trns.length + 12;
  }
  parts.push(chunk('IDAT', zlibStream), chunk('IEND', new Uint8Array(0)));
  const file = new Uint8Array(overhead + zlibStream.length);
  let at = 0;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

// ---------------------------------------------------------------------------
// PNG reading: enough of a decoder for the stored RGBA inputs (and, for
// safety, any non-interlaced 8-bit PNG the checker itself would accept).
// ---------------------------------------------------------------------------

function paeth(left, up, upLeft) {
  const p = left + up - upLeft;
  const pl = Math.abs(p - left);
  const pu = Math.abs(p - up);
  const pul = Math.abs(p - upLeft);
  if (pl <= pu && pl <= pul) return left;
  return pu <= pul ? up : upLeft;
}

function decodePng(bytes) {
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  for (let at = 8; at + 8 <= bytes.length;) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at).getUint32(0);
    const name = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (name === 'IHDR') {
      const v = new DataView(bytes.buffer, bytes.byteOffset + at + 8);
      width = v.getUint32(0);
      height = v.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG: need 8-bit, non-interlaced');
      colourType = data[9];
    } else if (name === 'PLTE') plte = data;
    else if (name === 'tRNS') trns = data;
    else if (name === 'IDAT') idat.push(Buffer.from(data));
    at += 12 + len;
    if (name === 'IEND') break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = rows.subarray(y * stride, (y + 1) * stride);
    const up = y === 0 ? null : rows.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? dst[x - channels] : 0;
      const above = up === null ? 0 : up[x];
      const corner = up === null || x < channels ? 0 : up[x - channels];
      let v = src[x];
      if (type === 1) v += left;
      else if (type === 2) v += above;
      else if (type === 3) v += (left + above) >> 1;
      else if (type === 4) v += paeth(left, above, corner);
      dst[x] = v & 0xff;
    }
  }
  // Expand whatever came in to plain RGBA, which every later step speaks.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(rows);
    return { width, height, rgba };
  }
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += channels, d += 4) {
    if (colourType === 3) {
      const idx = rows[s];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    } else if (colourType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[s];
      const key = trns === null ? -1 : (trns[0] << 8) | trns[1];
      rgba[d + 3] = rows[s] === key ? 0 : 255;
    } else if (colourType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[s];
      rgba[d + 3] = rows[s + 1];
    } else {
      rgba[d] = rows[s];
      rgba[d + 1] = rows[s + 1];
      rgba[d + 2] = rows[s + 2];
      rgba[d + 3] = 255;
      if (trns !== null && rows[s] === trns[1] && rows[s + 1] === trns[3] && rows[s + 2] === trns[5]) rgba[d + 3] = 0;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// What representations can hold this image exactly?
// ---------------------------------------------------------------------------

function survey(rgba) {
  const pixels = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let overflow = false;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!overflow) {
      const word = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
      const n = counts.get(word);
      if (n === undefined) {
        if (counts.size === 256) overflow = true;
        else counts.set(word, 1);
      } else counts.set(word, n + 1);
    }
  }
  const colours = overflow
    ? null
    : [...counts.entries()].map(([word, count]) => ({
        word,
        count,
        r: word & 0xff,
        g: (word >>> 8) & 0xff,
        b: (word >>> 16) & 0xff,
        a: (word >>> 24) & 0xff,
      }));
  return { opaque, grey, colours };
}

// The single fully transparent colour a tRNS chunk can key out, if there is
// one: every non-opaque pixel is that exact colour at alpha 0, and no opaque
// pixel shares the colour. Returned as a grey level or an RGB triple number.
function keyColour(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function channelSamples(rgba, colourType) {
  const pixels = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(pixels * ch);
  for (let i = 0, d = 0, s = 0; i < pixels; i++, d += 4, s += ch) {
    out[s] = rgba[d];
    if (ch >= 2) out[s + 1] = colourType === 4 ? rgba[d + 3] : rgba[d + 1];
    if (ch === 3) out[s + 2] = rgba[d + 2];
  }
  return out;
}

// A palette form: transparent entries first (so tRNS stays short), the rest
// by frequency or by luminance — the two orders compress differently enough
// to both be worth a screen.
function paletteForm(rgba, colours, byLuminance) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const xt = x.a === 255 ? 1 : 0;
    const yt = y.a === 255 ? 1 : 0;
    if (xt !== yt) return xt - yt;
    if (xt === 0 && x.a !== y.a) return x.a - y.a;
    if (byLuminance) return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i + 1;
  });
  const trns =
    lastTransparent === 0 ? null : Uint8Array.from(entries.slice(0, lastTransparent), (c) => c.a);
  const indexOf = new Map(entries.map((c, i) => [c.word, i]));
  const samples = new Uint8Array(rgba.length >>> 2);
  for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
    const word = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
    samples[i] = indexOf.get(word);
  }
  return { colourType: 3, bpp: 1, samples, plte, trns };
}

function candidateForms(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push({ ...paletteForm(rgba, info.colours, false), choices: ['fixed0'] });
    forms.push({ ...paletteForm(rgba, info.colours, true), choices: ['fixed0', 'minsum', 'greedy'] });
    if (!info.grey) return forms; // a palette already holds it in a byte a pixel
  }
  const key = info.opaque ? null : keyColour(rgba, info.grey);
  let colourType;
  let trns = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: channelSamples(rgba, colourType),
    plte: null,
    trns,
    choices: ['fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4', 'minsum', 'pairs', 'greedy'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: one row at a time, five ways, and whole-image strategies that
// pick a filter per row by a cheap cost model.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  for (let x = 0; x < cur.length; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev === null ? 0 : prev[x];
    const corner = prev === null || x < bpp ? 0 : prev[x - bpp];
    let predictor = 0;
    if (type === 1) predictor = left;
    else if (type === 2) predictor = up;
    else if (type === 3) predictor = (left + up) >> 1;
    else if (type === 4) predictor = paeth(left, up, corner);
    out[x] = (cur[x] - predictor) & 0xff;
  }
}

function signedMagnitude(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) sum += row[i] < 128 ? row[i] : 256 - row[i];
  return sum;
}

function distinctPairs(row, seen, stamp) {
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

// Build the filtered byte stream for one strategy: a fixed filter for every
// row, or a per-row pick by minimum signed sum ('minsum'), fewest distinct
// byte pairs ('pairs'), or a trial deflate of the row against the previous
// 32 KiB of output ('greedy' — the most faithful cost, and the priciest).
function filteredData(samples, width, height, bpp, strategy) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (strategy.startsWith('fixed')) {
      const type = strategy.charCodeAt(5) - 48;
      raw[at] = type;
      filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trials[t][0] = t;
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (strategy === 'minsum') cost = signedMagnitude(trials[t].subarray(1));
      else if (strategy === 'pairs') cost = distinctPairs(trials[t].subarray(1), seen, ++stamp);
      else {
        const context = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(trials[t], {
          level: 4,
          memLevel: 9,
          ...(context.length === 0 ? {} : { dictionary: context }),
        }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trials[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Encodings: the screen (one level-6 pass to rank candidates) and the final
// level-9 variants, including streams flushed in blocks, which reset the
// match search often enough to win on images with shifting local structure.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8 };

function deflateInBlocks(data, blockBytes, options) {
  return new Promise((resolve, reject) => {
    const stream = createDeflate({ memLevel: 9, ...options });
    const parts = [];
    stream.on('data', (part) => parts.push(part));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(parts)));
    for (let at = 0; at < data.length; at += blockBytes) {
      stream.write(data.subarray(at, Math.min(data.length, at + blockBytes)));
      if (at + blockBytes < data.length) stream.flush(constants.Z_SYNC_FLUSH);
    }
    stream.end();
  });
}

async function finalEncodings(data) {
  const variants = [
    deflateSync(data, { level: 9, memLevel: 9 }),
    deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
    await deflateInBlocks(data, 256 * 1024, { level: 9 }),
    await deflateInBlocks(data, 64 * 1024, { level: 9 }),
    await deflateInBlocks(data, 128 * 1024, { level: 9, strategy: constants.Z_FILTERED }),
  ];
  let best = null;
  for (const v of variants) {
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.length);
    if (best === null || bytes.length < best.length) best = bytes;
  }
  return best;
}

function formOverhead(form) {
  return (form.plte === null ? 0 : form.plte.length + 12) + (form.trns === null ? 0 : form.trns.length + 12);
}

async function squeeze(image) {
  const { width, height, rgba } = image;
  const forms = candidateForms(rgba, survey(rgba));
  // Screen: every (form, strategy) weighed once at level 6, PLTE and tRNS
  // chunk bytes counted, so the ranking is by true file size.
  const screened = [];
  for (const form of forms) {
    let winner = null;
    for (const strategy of form.choices) {
      const data = filteredData(form.samples, width, height, form.bpp, strategy);
      const weight = deflateSync(data, SCREEN_OPTS).length + formOverhead(form);
      if (winner === null || weight < winner.weight) winner = { form, data, weight };
    }
    screened.push(winner);
  }
  screened.sort((a, b) => a.weight - b.weight);
  // Final: level-9 encodings of the leading form, and of any other form
  // whose screen weight is within a tenth of it — level 9 occasionally
  // reverses a close level-6 ranking, never a distant one.
  let best = null;
  for (const candidate of screened) {
    if (best !== null && candidate.weight > best.screenWeight * 1.1) break;
    const stream = await finalEncodings(candidate.data);
    const total = stream.length + formOverhead(candidate.form);
    if (best === null || total < best.total) {
      best = { form: candidate.form, stream, total, screenWeight: candidate.weight };
    }
  }
  return pngFile(width, height, best.form, best.stream);
}

// ---------------------------------------------------------------------------
// The run itself.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), await squeeze(image));
}
