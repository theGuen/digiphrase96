import { SEQ_MAX_EVENTS, SeqEvent } from './types';
import { checkpoint, notify, project } from './store';
import { release, reversePlaying, stopAll, stopBank, trigger } from './engine';

export type SeqState = 'idle' | 'armed' | 'recording' | 'playing';

/**
 * 4-track performance sequencer: records pad operations with free timing (no grid, no quantise)
 * and plays them back. Recording overdubs while the other tracks play.
 */
let state: SeqState = 'idle';
let recTrack = 0;
let t0 = 0; // performance.now() at (virtual) sequence start
let timer = 0;
let fresh: SeqEvent[] = [];
let idx: number[] = [];
let activeTracks: number[] = [];
let loop = false;
let loopLen = 0;
let full = false;

export const seqState = () => state;
export const setLoop = (v: boolean) => { loop = v; };
export const lastRecordFull = () => full;
let onState: (s: SeqState) => void = () => {};
export const onSeqState = (fn: (s: SeqState) => void) => { onState = fn; };
const set = (s: SeqState) => { state = s; onState(s); };

export const eventCount = () => project.seq.reduce((n, t) => n + t.ev.length, 0);
export const contentLength = () => project.seq.reduce((m, t) => Math.max(m, t.len, t.ev.length ? t.ev[t.ev.length - 1].t : 0), 0);
/** Sequence length: the fixed end if set, else the longest track. */
export const seqLength = () => project.seqEnd ?? contentLength();
export function setEnd(v: number | null): void {
  project.seqEnd = v !== null && v > 0 ? Math.round(v * 1000) / 1000 : null;
  notify({});
}
let heldFn: () => number[] = () => [];
export const setHeldProvider = (fn: () => number[]) => { heldFn = fn; };
/** Seconds into the sequence while playing / recording, else null. */
export const seqPosition = (): number | null => (state === 'playing' || state === 'recording' ? (performance.now() - t0) / 1000 : null);

// ---- recording -----------------------------------------------------------
export function arm(track: number): void {
  if (state === 'recording') return;
  halt();
  recTrack = track;
  fresh = [];
  full = false;
  set('armed');
}

export function cancelArm(): void { if (state === 'armed') set('idle'); }

/** Start recording now (first pad operation or PLAY). Other tracks play along. */
export function startRecording(): void {
  if (state !== 'armed') return;
  t0 = performance.now();
  fresh = [];
  startPlayers(project.seq.map((_, i) => i).filter((i) => i !== recTrack));
  set('recording');
}

export function record(e: Omit<SeqEvent, 't'>): void {
  if (state === 'armed') startRecording();
  if (state !== 'recording') return;
  if (eventCount() + fresh.length >= SEQ_MAX_EVENTS) { full = true; stopRecording([]); return; }
  fresh.push({ t: Math.round(performance.now() - t0) / 1000, ...e });
}

/** `held` = banks whose pad is still down; they get a release so nothing sticks. */
export function stopRecording(held: number[]): void {
  if (state !== 'recording') return;
  const elapsed = (performance.now() - t0) / 1000;
  const len = project.seqEnd ?? elapsed;
  held.forEach((b) => fresh.push({ t: Math.min(elapsed, len), k: 'up', b }));
  checkpoint();
  const tr = project.seq[recTrack];
  project.seq[recTrack] = { ...tr, ev: [...tr.ev, ...fresh].sort((a, b) => a.t - b.t), len: Math.max(tr.len, len) };
  fresh = [];
  halt();
  stopAll();
  set('idle');
  notify({});
}

// ---- playback ------------------------------------------------------------
export function play(only?: number): void {
  if (state === 'armed') { startRecording(); return; }
  if (state === 'recording') return;
  halt();
  const tracks = (only === undefined ? project.seq.map((_, i) => i) : [only]).filter((i) => project.seq[i].ev.length);
  if (!tracks.length) return;
  t0 = performance.now();
  loopLen = playLength(tracks);
  startPlayers(tracks);
  set('playing');
}

function playLength(tracks: number[]): number {
  return project.seqEnd ?? Math.max(...tracks.map((i) => Math.max(project.seq[i].len, project.seq[i].ev.length ? project.seq[i].ev[project.seq[i].ev.length - 1].t : 0)));
}

function startPlayers(tracks: number[]): void {
  activeTracks = tracks;
  idx = project.seq.map(() => 0);
  window.clearInterval(timer);
  timer = window.setInterval(tick, 4);
}

function fire(e: SeqEvent): void {
  if (e.k === 'down') trigger(e.b, { hold: !!e.hold, reverse: !!e.rev });
  else if (e.k === 'up') release(e.b);
  else if (e.k === 'stop') stopBank(e.b);
  else if (e.k === 'flip') reversePlaying();
  else stopAll();
}

function tick(): void {
  const now = (performance.now() - t0) / 1000;
  for (const i of activeTracks) {
    const tr = project.seq[i];
    const ev = tr.ev;
    // a muted track keeps its position (so unmuting picks up in time) but fires nothing
    while (idx[i] < ev.length && ev[idx[i]].t <= now) { const e = ev[idx[i]++]; if (!tr.mute) fire(e); }
  }
  if (state === 'recording' && project.seqEnd !== null && now >= project.seqEnd) {
    if (loop) { // loop-overdub: wrap, other tracks start over
      t0 += project.seqEnd * 1000;
      idx = project.seq.map(() => 0);
    } else stopRecording(heldFn());
  }
  if (state === 'playing') {
    loopLen = playLength(activeTracks);
    if (now >= loopLen) {
      if (loop) { t0 += loopLen * 1000; idx = project.seq.map(() => 0); } // keeps the groove drift-free
      else { halt(); stopAll(); set('idle'); }
    }
  }
}

function halt(): void {
  window.clearInterval(timer);
  timer = 0;
}

export function stop(held: number[] = []): void {
  if (state === 'recording') stopRecording(held);
  else if (state === 'playing') { halt(); stopAll(); set('idle'); }
  else if (state === 'armed') set('idle');
}

// ---- erase ---------------------------------------------------------------
export function eraseTrack(i: number): void {
  if (!project.seq[i].ev.length && !project.seq[i].len) return;
  checkpoint();
  project.seq[i] = { ...project.seq[i], ev: [], len: 0 };
  notify({});
}
/** Remove all events of one bank from a track. */
export function eraseBankInTrack(i: number, bank: number): void {
  const tr = project.seq[i];
  if (!tr.ev.some((e) => e.b === bank && e.k !== 'allstop')) return;
  checkpoint();
  project.seq[i] = { ...tr, ev: tr.ev.filter((e) => e.k === 'allstop' || e.b !== bank) };
  notify({});
}
export function setMute(i: number, m: boolean): void {
  const tr = project.seq[i];
  if (m && (state === 'playing' || state === 'recording')) {
    // cut what this track started so loops it latched don't hang on
    new Set(tr.ev.filter((e) => e.k === 'down').map((e) => e.b)).forEach((b) => stopBank(b));
  }
  project.seq[i] = { ...tr, mute: m };
  notify({});
}
