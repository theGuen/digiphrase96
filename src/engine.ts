import { Bank, MAX_VOICES, loopFrames, sampleTempo } from './types';
import { project } from './store';
import { reversed } from './dsp';

let ctx: AudioContext | null = null;
let master: GainNode;

/**
 * iOS treats Web Audio as "ambient" sound: silent while the ring / silent switch is off, unless something else
 * (another tab playing music) has already claimed playback. Declaring the session type makes the app sound on its
 * own. While the microphone is open it has to be 'play-and-record', otherwise iOS mutes the input.
 */
export function setAudioSession(type: 'playback' | 'play-and-record'): void {
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (!session) return; // only Safari (16.4+) has it
  try { session.type = type; } catch { /* unsupported type: keep the default */ }
}

export function getContext(): AudioContext {
  if (!ctx) {
    setAudioSession('playback');
    ctx = new AudioContext({ latencyHint: 'interactive' });
    master = ctx.createGain();
    master.connect(ctx.destination);
    setVolume(project.volume);
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}
export const getMaster = () => { getContext(); return master; };
export function setVolume(v: number): void {
  project.volume = v;
  if (ctx) master.gain.value = (v / 100) ** 2;
}

// ---- buffers (cached per sample data identity) ---------------------------
interface Bufs { fwd: AudioBuffer; rev?: AudioBuffer; hold?: AudioBuffer; holdRev?: AudioBuffer }
const cache = new WeakMap<Float32Array, Bufs>();

function buffers(b: Bank): Bufs {
  let e = cache.get(b.data[0]);
  if (!e) {
    const buf = getContext().createBuffer(b.data.length, b.data[0].length, b.rate);
    b.data.forEach((ch, c) => buf.copyToChannel(ch as Float32Array<ArrayBuffer>, c));
    e = { fwd: buf };
    cache.set(b.data[0], e);
  }
  return e;
}
function reverseBuffer(b: Bank): AudioBuffer {
  const e = buffers(b);
  if (!e.rev) {
    const buf = getContext().createBuffer(b.data.length, b.data[0].length, b.rate);
    b.data.forEach((ch, c) => buf.copyToChannel(reversed(ch) as Float32Array<ArrayBuffer>, c));
    e.rev = buf;
  }
  return e.rev;
}

// Stair-step playback: every sample is repeated k times so the browser's resampler can't smooth it.
let stairs = false;
try { stairs = localStorage.getItem('digiphrase-stairs') === '1'; } catch { /* ignore */ }
export const getStairs = () => stairs;
export function setStairs(v: boolean): void {
  stairs = v;
  try { localStorage.setItem('digiphrase-stairs', v ? '1' : '0'); } catch { /* ignore */ }
}
function heldBuffer(b: Bank, rev: boolean): AudioBuffer | null {
  const k = Math.round(getContext().sampleRate / b.rate);
  if (k < 2) return null;
  const e = buffers(b);
  const key = rev ? 'holdRev' : 'hold';
  if (!e[key]) {
    const n = b.data[0].length;
    const buf = getContext().createBuffer(b.data.length, n * k, b.rate * k);
    b.data.forEach((ch, c) => {
      const o = new Float32Array(n * k);
      for (let i = 0; i < n; i++) o.fill(rev ? ch[n - 1 - i] : ch[i], i * k, i * k + k);
      buf.copyToChannel(o, c);
    });
    e[key] = buf;
  }
  return e[key]!;
}
export function playBuffer(b: Bank, rev: boolean): AudioBuffer {
  if (stairs) { const h = heldBuffer(b, rev); if (h) return h; }
  return rev ? reverseBuffer(b) : buffers(b).fwd;
}

// ---- rate math -----------------------------------------------------------
/** playbackRate for a bank: pitch (transpose + tune) x tempo (beat loop + master tempo). */
export function rateFor(b: Bank, semis = 0): number {
  const pitch = 2 ** ((b.transpose + b.tune / 100 + semis) / 12);
  const looped = b.loopMode === 'on' || b.loopMode === 'hold';
  const target = b.newTempo ?? sampleTempo(b);
  const master = looped ? 1 + project.masterTempo / 100 : 1;
  return pitch * (target / sampleTempo(b)) * master;
}
export const levelGain = (b: Bank) => b.level / 100;
/** Release time in seconds; 100 = never (sustain). */
export function releaseTime(b: Bank): number {
  if (b.release >= 100) return Infinity;
  if (b.release <= 0) return 0.008;
  return 0.02 * 250 ** (b.release / 99); // 20 ms .. ~5 s
}

// ---- voices --------------------------------------------------------------
export interface Voice {
  bank: number;
  src: AudioBufferSourceNode;
  lvl: GainNode;
  env: GainNode;
  t0: number; // ctx time started
  offset: number; // start offset in buffer seconds
  loopStart: number;
  loopEnd: number;
  looping: boolean;
  reverse: boolean;
  total: number; // buffer duration (s) for position mapping
  cost: number;
  prio: number;
  semis: number; // extra pitch (MIDI keys mode)
  vel: number; // 0..1
  note?: number; // MIDI note that started it (keys mode)
  held: boolean; // pad is currently down
  latched: boolean; // keeps playing after pad release
  ending: boolean;
}
const voices = new Set<Voice>();
export const activeVoices = () => voices;
export const isPlaying = (bank: number) => [...voices].some((v) => v.bank === bank && !v.ending);
export const voicesInUse = () => [...voices].reduce((s, v) => s + (v.ending ? 0 : v.cost), 0);

function kill(v: Voice, fade = 0.006): void {
  if (v.ending) return;
  v.ending = true;
  const t = getContext().currentTime;
  v.env.gain.cancelScheduledValues(t);
  v.env.gain.setValueAtTime(v.env.gain.value, t);
  v.env.gain.linearRampToValueAtTime(0, t + fade);
  try { v.src.stop(t + fade + 0.002); } catch { /* already stopped */ }
}

export function stopBank(bank: number, fade?: number): void {
  voices.forEach((v) => v.bank === bank && kill(v, fade));
}
export function stopAll(): void {
  voices.forEach((v) => kill(v, 0.01));
}

export interface TriggerOpts { hold: boolean; reverse: boolean; semis?: number; vel?: number; note?: number }

export function trigger(bankIdx: number, o: TriggerOpts): Voice | null {
  const b = project.banks[bankIdx];
  if (!b) return null;
  getContext();

  // free the bank itself (retrigger) and, for MONO TRIGGER banks, the other mono banks
  if (o.note === undefined) stopBank(bankIdx, 0.004); // keys mode plays several notes of one bank at once
  if (b.monoTrigger) {
    voices.forEach((v) => {
      const vb = project.banks[v.bank];
      if (vb?.monoTrigger) kill(v, 0.01);
    });
  }

  // voice allocation: stereo costs two voices; lowest priority / oldest goes first
  const cost = b.data.length;
  let used = voicesInUse();
  if (used + cost > MAX_VOICES) {
    const victims = [...voices].filter((v) => !v.ending && v.prio <= b.priority).sort((a, z) => a.prio - z.prio || a.t0 - z.t0);
    for (const v of victims) {
      if (used + cost <= MAX_VOICES) break;
      kill(v, 0.01);
      used -= v.cost;
    }
    if (used + cost > MAX_VOICES) return null; // only higher priority sounds left
  }

  const latched = b.loopMode === 'hold' || (b.loopMode === 'on' && o.hold);
  return spawn(bankIdx, b, { reverse: !!o.reverse, semis: o.semis ?? 0, vel: o.vel ?? 1, note: o.note, latched, held: true });
}

interface SpawnOpts { reverse: boolean; semis: number; vel: number; note?: number; latched: boolean; held: boolean }

/** Starts a voice. `from` = position in the played buffer (seconds) to start at, `fade` = fade-in (flips). */
function spawn(bankIdx: number, b: Bank, p: SpawnOpts, from?: number, fade = 0): Voice {
  const c = getContext();
  const N = b.data[0].length;
  const end = b.start + b.length;
  const ls = end - loopFrames(b);
  const looped = b.loopMode === 'on' || b.loopMode === 'hold';

  const src = c.createBufferSource();
  src.buffer = playBuffer(b, p.reverse);
  const lvl = c.createGain();
  lvl.gain.value = levelGain(b) * p.vel;
  const env = c.createGain();
  src.connect(lvl).connect(env).connect(master);

  const r = rateFor(b, p.semis);
  src.playbackRate.value = r;
  // the played region in buffer seconds, forward or mirrored for the reverse buffer
  const regStart = (p.reverse ? N - end : b.start) / b.rate;
  const regEnd = (p.reverse ? N - b.start : end) / b.rate;
  const loopStart = (p.reverse ? N - end : ls) / b.rate;
  const loopEnd = (p.reverse ? N - ls : end) / b.rate;
  const offset = from === undefined ? regStart : Math.min(regEnd - 0.001, Math.max(regStart, from));
  if (looped) {
    src.loop = true;
    src.loopStart = loopStart;
    src.loopEnd = loopEnd;
  }
  const t0 = c.currentTime;
  if (fade > 0) { env.gain.setValueAtTime(0, t0); env.gain.linearRampToValueAtTime(1, t0 + fade); }
  src.start(t0, offset);
  if (!looped) src.stop(t0 + (regEnd - offset) / r);

  const v: Voice = {
    bank: bankIdx, src, lvl, env, t0, offset, loopStart, loopEnd, looping: looped, reverse: p.reverse,
    total: N / b.rate, cost: b.data.length, prio: b.priority, semis: p.semis, vel: p.vel, note: p.note, held: p.held, latched: p.latched, ending: false,
  };
  voices.add(v);
  src.onended = () => { voices.delete(v); src.disconnect(); lvl.disconnect(); env.disconnect(); };
  return v;
}

/** REVERSE while playing: every sounding voice turns around at its current position. Returns how many flipped. */
export function reversePlaying(): number {
  if (!ctx) return 0;
  const now = ctx.currentTime;
  let n = 0;
  for (const v of [...voices]) {
    if (v.ending) continue;
    const b = project.banks[v.bank];
    if (!b) continue;
    let pos = v.offset + (now - v.t0) * v.src.playbackRate.value;
    if (v.looping) { if (pos >= v.loopEnd) pos = v.loopStart + ((pos - v.loopStart) % (v.loopEnd - v.loopStart)); }
    else if (pos >= v.total) continue; // already at its end
    kill(v, 0.006);
    spawn(v.bank, b, { reverse: !v.reverse, semis: v.semis, vel: v.vel, note: v.note, latched: v.latched, held: v.held }, v.total - pos, 0.006);
    n++;
  }
  return n;
}

/** Pad released: stop unless latched / one-shot / sustain. */
export function release(bankIdx: number, note?: number): void {
  voices.forEach((v) => {
    if (v.bank !== bankIdx || !v.held) return;
    if (note !== undefined && v.note !== note) return;
    v.held = false;
    const b = project.banks[bankIdx];
    if (!b || v.latched || b.loopMode === 'oneshot') return;
    const rt = releaseTime(b);
    if (rt === Infinity) return;
    kill(v, rt);
  });
}

/** Push changed parameters into running voices of a bank (or all banks). */
export function refreshVoices(bank?: number): void {
  if (!ctx) return;
  voices.forEach((v) => {
    if (bank !== undefined && v.bank !== bank) return;
    const b = project.banks[v.bank];
    if (!b || v.ending) return;
    v.src.playbackRate.setTargetAtTime(rateFor(b, v.semis), ctx!.currentTime, 0.01);
    v.lvl.gain.setTargetAtTime(levelGain(b) * v.vel, ctx!.currentTime, 0.01);
  });
}

/** Playhead of a running voice in forward sample frames, or null. */
export function playhead(bank: number): number | null {
  const b = project.banks[bank];
  if (!b || !ctx) return null;
  for (const v of voices) {
    if (v.bank !== bank || v.ending) continue;
    let pos = v.offset + (ctx.currentTime - v.t0) * v.src.playbackRate.value;
    if (v.looping && pos >= v.loopEnd) pos = v.loopStart + ((pos - v.loopStart) % (v.loopEnd - v.loopStart));
    return Math.min(b.data[0].length, Math.max(0, Math.round((v.reverse ? v.total - pos : pos) * b.rate)));
  }
  return null;
}
