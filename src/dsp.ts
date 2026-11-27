/** Offline helpers: resampling, 16-bit quantising, reversing, peaks and WAV encoding. */

export function quantize16(x: Float32Array): Float32Array {
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const v = x[i] < -1 ? -1 : x[i] > 1 ? 1 : x[i];
    out[i] = Math.round(v * 32767) / 32767;
  }
  return out;
}

/** Two cascaded biquad low-passes (4th order) as anti-alias filter, in place. */
function lowpass4(x: Float32Array, fc: number, fs: number): void {
  const w0 = (2 * Math.PI * fc) / fs;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * 0.7071);
  const a0 = 1 + alpha;
  const b0 = (1 - cos) / 2 / a0;
  const b1 = (1 - cos) / a0;
  const b2 = b0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  for (let pass = 0; pass < 2; pass++) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = y;
      x[i] = y;
    }
  }
}

export type Character = 'clean' | 'gritty' | 'raw';
export const CHARACTERS: [Character, string][] = [
  ['clean', 'Clean (steep filter)'],
  ['gritty', 'Gritty (gentle filter)'],
  ['raw', 'Raw (no filter, aliasing)'],
];
let character: Character = 'clean';
try { const c = localStorage.getItem('digiphrase-character'); if (c === 'gritty' || c === 'raw') character = c; } catch { /* ignore */ }
export const getCharacter = (): Character => character;
export function setCharacter(c: Character): void {
  character = c;
  try { localStorage.setItem('digiphrase-character', c); } catch { /* ignore */ }
}

/** One-pole low-pass (6 dB/oct), in place. */
function lowpass1(x: Float32Array, fc: number, fs: number): void {
  const a = 1 - Math.exp((-2 * Math.PI * fc) / fs);
  let y = 0;
  for (let i = 0; i < x.length; i++) { y += a * (x[i] - y); x[i] = y; }
}

/** Sample rate conversion. Going down, the active Character decides how much is filtered away. */
export function resample(src: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return src;
  let s = src;
  if (to < from && character !== 'raw') {
    s = new Float32Array(src);
    if (character === 'clean') lowpass4(s, to * 0.45, from);
    else lowpass1(s, to * 0.5, from);
  }
  const n = Math.max(1, Math.floor((src.length * to) / from));
  const out = new Float32Array(n);
  const step = from / to;
  const nearest = character === 'raw' && to < from;
  for (let i = 0; i < n; i++) {
    const p = i * step;
    const i0 = Math.floor(p);
    if (nearest) { out[i] = s[i0] ?? 0; continue; }
    const f = p - i0;
    const a = s[i0] ?? 0;
    const b = s[i0 + 1] ?? a;
    out[i] = a + (b - a) * f;
  }
  return out;
}

export function reversed(x: Float32Array): Float32Array {
  const out = new Float32Array(x.length);
  for (let i = 0, j = x.length - 1; j >= 0; i++, j--) out[i] = x[j];
  return out;
}

/** Min/max per pixel column for [from, to). Samples at most ~64 points per column. */
export function columnPeaks(x: Float32Array, from: number, to: number, width: number): Float32Array {
  const out = new Float32Array(width * 2);
  const span = to - from;
  for (let c = 0; c < width; c++) {
    const a = Math.floor(from + (c * span) / width);
    const b = Math.max(a + 1, Math.floor(from + ((c + 1) * span) / width));
    const step = Math.max(1, Math.floor((b - a) / 64));
    let lo = 1, hi = -1;
    for (let i = a; i < b && i < x.length; i += step) {
      const v = x[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo > hi) { lo = 0; hi = 0; }
    out[c * 2] = lo;
    out[c * 2 + 1] = hi;
  }
  return out;
}

export function encodeWav(chans: Float32Array[], rate: number): Blob {
  const n = chans[0].length;
  const nc = chans.length;
  const buf = new ArrayBuffer(44 + n * nc * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * nc * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nc, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * nc * 2, true); v.setUint16(32, nc * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * nc * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nc; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]));
      v.setInt16(o, Math.round(s * 32767), true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}
