import { Bank, BANKS, bankFrames, loopFrames } from './types';
import { checkpoint, fits, notify, project } from './store';
import { encodeWav, quantize16, resample, reversed } from './dsp';
import { getContext, stopBank } from './engine';

export class FullError extends Error {}

export function newBank(name: string, data: Float32Array[], rate: number): Bank {
  const n = data[0].length;
  return {
    name: name.slice(0, 24), data, rate, start: 0, length: n, loopMode: 'oneshot', loopLength: n,
    transpose: 0, tune: 0, level: 100, release: 0, monoTrigger: false, priority: 1, beat: 4, newTempo: null,
  };
}

/** Store audio in a bank (16 bit quantised). Throws FullError when it does not fit. */
export function putSample(i: number, name: string, data: Float32Array[], rate: number): void {
  const q = data.map(quantize16);
  if (!fits(q.length * q[0].length * 2, i)) throw new FullError('FULL – not enough memory. Erase a bank, resample lower, or pick a bigger memory size.');
  checkpoint();
  stopBank(i, 0.004);
  project.banks[i] = newBank(name, q, rate);
  notify({ bank: i, data: true });
}

export function erase(i: number): void {
  if (!project.banks[i]) return;
  checkpoint();
  stopBank(i, 0.004);
  project.banks[i] = null;
  notify({ bank: i, data: true });
}

/** DISCARD: drop everything outside the played region (and the loop region). */
export function discard(i: number): void {
  const b = project.banks[i];
  if (!b) return;
  const end = b.start + b.length;
  const keepFrom = Math.max(0, Math.min(b.start, end - loopFrames(b)));
  if (keepFrom === 0 && end === bankFrames(b)) return;
  checkpoint();
  stopBank(i, 0.004);
  project.banks[i] = { ...b, data: b.data.map((ch) => ch.slice(keepFrom, end)), start: b.start - keepFrom };
  notify({ bank: i, data: true });
}

/** REVERSE: reverse the sample data (and mirror the trim/loop positions). */
export function reverseData(i: number): void {
  const b = project.banks[i];
  if (!b) return;
  checkpoint();
  stopBank(i, 0.004);
  const N = bankFrames(b);
  const end = b.start + b.length;
  project.banks[i] = { ...b, data: b.data.map(reversed), start: N - end };
  notify({ bank: i, data: true });
}

export function copyBank(from: number, to: number): void {
  const b = project.banks[from];
  if (!b || from === to) return;
  if (!fits(b.data.length * bankFrames(b) * 2, to)) throw new FullError('FULL – not enough memory to copy.');
  checkpoint();
  stopBank(to, 0.004);
  project.banks[to] = { ...b, name: b.name };
  notify({ bank: to, data: true });
}

/** Replace a bank's sample with an effect-processed version (may be longer because of the tail). */
export function applyFx(i: number, data: Float32Array[]): void {
  const b = project.banks[i];
  if (!b) return;
  const q = data.map(quantize16);
  if (!fits(q.length * q[0].length * 2, i)) throw new FullError('FULL – the processed sample (with tail) does not fit. Erase a bank, resample lower, or pick a bigger memory size.');
  checkpoint();
  stopBank(i, 0.004);
  const oldN = b.data[0].length, n = q[0].length;
  const length = b.start + b.length >= oldN ? n - b.start : b.length; // trim end was at the end: include the tail
  project.banks[i] = { ...b, data: q, length: Math.max(1, length) };
  notify({ bank: i, data: true });
}

/** NORMALIZE: one common gain for all channels so the loudest sample peaks at `dB` (default -1 dBFS). Returns the gain applied in dB, or null if silent. */
export function normalizeBank(i: number, dB = -1): number | null {
  const b = project.banks[i];
  if (!b) return null;
  let peak = 0;
  for (const ch of b.data) for (let k = 0; k < ch.length; k++) { const a = Math.abs(ch[k]); if (a > peak) peak = a; }
  if (peak === 0) return null;
  const g = 10 ** (dB / 20) / peak;
  if (Math.abs(g - 1) < 0.0005) return 0;
  checkpoint();
  stopBank(i, 0.004);
  project.banks[i] = { ...b, data: b.data.map((ch) => quantize16(ch.map((x) => x * g))) };
  notify({ bank: i, data: true });
  return 20 * Math.log10(g);
}

/** RESAMPLE: re-render at a lower rate to save memory (and darken the sound). */
export function resampleBank(i: number, to: number): void {
  const b = project.banks[i];
  if (!b || to === b.rate) return;
  checkpoint();
  stopBank(i, 0.004);
  const k = to / b.rate;
  const data = b.data.map((ch) => quantize16(resample(ch, b.rate, to)));
  const n = data[0].length;
  const start = Math.min(n - 1, Math.round(b.start * k));
  project.banks[i] = {
    ...b, data, rate: to, start,
    length: Math.max(1, Math.min(n - start, Math.round(b.length * k))),
    loopLength: Math.max(1, Math.min(n, Math.round(b.loopLength * k))),
  };
  notify({ bank: i, data: true });
}

export async function importFile(i: number, file: File): Promise<void> {
  const ctx = getContext();
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const chs: Float32Array[] = [];
  for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) chs.push(buf.getChannelData(c).slice());
  putSample(i, file.name.replace(/\.[^.]+$/, ''), chs, buf.sampleRate);
}

export function exportWav(i: number): void {
  const b = project.banks[i];
  if (!b) return;
  // exports the trimmed region
  const blob = encodeWav(b.data.map((ch) => ch.subarray(b.start, b.start + b.length)), b.rate);
  download(blob, `${b.name || 'bank' + (i + 1)}.wav`);
}

export function download(blob: Blob, name: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

export const firstFreeBank = () => project.banks.findIndex((b) => !b) >= 0 ? project.banks.findIndex((b) => !b) : -1;
export const bankCount = () => Math.min(BANKS, project.banks.length);
