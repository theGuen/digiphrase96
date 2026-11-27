export type LoopMode = 'on' | 'off' | 'hold' | 'oneshot';

/** One sampler bank. `data` arrays are treated as immutable: edits replace them (cheap undo). */
export interface Bank {
  name: string;
  data: Float32Array[]; // 1 (mono) or 2 (stereo) channels
  rate: number; // sample rate of `data`
  start: number; // frames
  length: number; // frames, end = start + length
  loopMode: LoopMode;
  loopLength: number; // frames, loop = [end - loopLength, end)
  transpose: number; // semitones
  tune: number; // cents
  level: number; // 0..100
  release: number; // 0..100 (100 = sustain until stopped)
  monoTrigger: boolean;
  priority: 0 | 1 | 2; // 2 = HIGH
  beat: number; // beats contained in the loop
  newTempo: number | null; // BPM, null = original tempo
}

export interface SeqEvent {
  t: number; // seconds from sequence start (free timing, no grid)
  k: 'down' | 'up' | 'stop' | 'allstop' | 'flip'; // flip = REVERSE pressed while playing (b is -1: all playing voices)
  b: number; // bank
  hold?: boolean;
  rev?: boolean;
}
export interface SeqTrack { ev: SeqEvent[]; len: number; mute: boolean }
export const SEQ_TRACKS = 4;
export const SEQ_MAX_EVENTS = 30000;

export interface Project {
  name: string;
  banks: (Bank | null)[];
  seq: SeqTrack[];
  seqEnd: number | null; // fixed sequence length in seconds; null = longest track
  masterTempo: number; // percent, -13.6 .. +15.8
  volume: number; // 0..100
  memoryMB: 1 | 4 | 16;
}

export const BANKS = 16;
export const MAX_VOICES = 8;

/** Seconds of 32 kHz mono audio the original machine holds per memory size. */
export const MEMORY_SECONDS: Record<number, number> = { 1: 14, 4: 79.5, 16: 262.1 };
export const BYTES_PER_SEC_32K_MONO = 32000 * 2;

export const RESAMPLE_RATES = [32000, 22050, 16000, 11025, 8000] as const;

export function bankFrames(b: Bank): number {
  return b.data[0].length;
}
export function bankBytes(b: Bank): number {
  return b.data.length * b.data[0].length * 2; // stored as 16 bit
}
/** Loop length actually used: never longer than the trimmed region, so the loop start can't lie before START. */
export const loopFrames = (b: Bank): number => Math.max(1, Math.min(b.loopLength, b.length));
export function sampleTempo(b: Bank): number {
  return (60 * b.beat) / (loopFrames(b) / b.rate);
}
