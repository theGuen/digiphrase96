import { Bank, MAX_VOICES, SeqEvent, loopFrames } from './types';
import { project } from './store';
import { getContext, levelGain, playBuffer, rateFor, releaseTime } from './engine';
import { encodeWav } from './dsp';
import { seqLength } from './seq';

/**
 * Offline bounce of the sequencer: replays the non-muted tracks through the same voice rules as live
 * playback (voice limit and priority, mono trigger, retrigger, hold/release) into an OfflineAudioContext.
 */
interface SimVoice {
  bank: number; cost: number; prio: number; t0: number;
  endT: number; // natural end (Infinity for loops)
  ending: boolean; held: boolean; latched: boolean;
  env: GainNode; src: AudioBufferSourceNode;
  reverse: boolean; looped: boolean; offset: number; loopStart: number; loopEnd: number; rate: number; total: number;
}

export interface RenderResult { blob: Blob; seconds: number; peak: number; events: number }

export async function renderSequence(): Promise<RenderResult | null> {
  const events: SeqEvent[] = [];
  project.seq.forEach((tr) => { if (!tr.mute) events.push(...tr.ev); });
  const end = seqLength();
  const list = events.filter((e) => e.t < end).sort((a, b) => a.t - b.t);
  if (!list.length || end <= 0) return null;

  const rate = getContext().sampleRate;
  const tail = 0.05;
  const oc = new OfflineAudioContext(2, Math.ceil((end + tail) * rate), rate);
  const out = oc.createGain();
  out.connect(oc.destination);
  const voices: SimVoice[] = [];

  const kill = (v: SimVoice, t: number, fade: number) => {
    if (v.ending) return;
    v.ending = true;
    v.env.gain.setValueAtTime(1, t);
    v.env.gain.linearRampToValueAtTime(0, t + fade);
    try { v.src.stop(t + fade + 0.002); } catch { /* ignore */ }
  };
  const live = (t: number) => voices.filter((v) => !v.ending && v.endT > t);

  const trigger = (bankIdx: number, hold: boolean, reverse: boolean, t: number) => {
    const b = project.banks[bankIdx];
    if (!b) return;
    live(t).forEach((v) => { if (v.bank === bankIdx) kill(v, t, 0.004); });
    if (b.monoTrigger) live(t).forEach((v) => { if (project.banks[v.bank]?.monoTrigger) kill(v, t, 0.01); });
    const cost = b.data.length;
    let used = live(t).reduce((s, v) => s + v.cost, 0);
    if (used + cost > MAX_VOICES) {
      const victims = live(t).filter((v) => v.prio <= b.priority).sort((a, z) => a.prio - z.prio || a.t0 - z.t0);
      for (const v of victims) {
        if (used + cost <= MAX_VOICES) break;
        kill(v, t, 0.01);
        used -= v.cost;
      }
      if (used + cost > MAX_VOICES) return;
    }

    const latched = b.loopMode === 'hold' || (b.loopMode === 'on' && hold);
    spawn(bankIdx, b, reverse, latched, true, t);
  };

  /** Starts a voice at time t; `from` = start position in the played buffer (seconds), used when REVERSE flips a voice. */
  const spawn = (bankIdx: number, b: Bank, reverse: boolean, latched: boolean, held: boolean, t: number, from?: number, fade = 0) => {
    const N = b.data[0].length;
    const bEnd = b.start + b.length;
    const ls = bEnd - loopFrames(b);
    const looped = b.loopMode === 'on' || b.loopMode === 'hold';
    const src = oc.createBufferSource();
    src.buffer = playBuffer(b, reverse);
    const lvl = oc.createGain();
    lvl.gain.value = levelGain(b);
    const env = oc.createGain();
    src.connect(lvl).connect(env).connect(out);
    const r = rateFor(b);
    src.playbackRate.value = r;
    const regStart = (reverse ? N - bEnd : b.start) / b.rate;
    const regEnd = (reverse ? N - b.start : bEnd) / b.rate;
    const loopStart = (reverse ? N - bEnd : ls) / b.rate;
    const loopEnd = (reverse ? N - ls : bEnd) / b.rate;
    const offset = from === undefined ? regStart : Math.min(regEnd - 0.001, Math.max(regStart, from));
    if (looped) { src.loop = true; src.loopStart = loopStart; src.loopEnd = loopEnd; }
    if (fade > 0) { env.gain.setValueAtTime(0, t); env.gain.linearRampToValueAtTime(1, t + fade); }
    src.start(t, offset);
    const endT = looped ? Infinity : t + (regEnd - offset) / r;
    if (!looped) src.stop(endT);
    voices.push({
      bank: bankIdx, cost: b.data.length, prio: b.priority, t0: t, endT, ending: false, held, latched, env, src,
      reverse, looped, offset, loopStart, loopEnd, rate: r, total: N / b.rate,
    });
  };

  /** REVERSE while playing: all sounding voices turn around at their current position. */
  const flip = (t: number) => {
    for (const v of live(t)) {
      const b = project.banks[v.bank];
      if (!b) continue;
      let pos = v.offset + (t - v.t0) * v.rate;
      if (v.looped && pos >= v.loopEnd) pos = v.loopStart + ((pos - v.loopStart) % (v.loopEnd - v.loopStart));
      kill(v, t, 0.006);
      spawn(v.bank, b, !v.reverse, v.latched, v.held, t, v.total - pos, 0.006);
    }
  };

  const release = (bankIdx: number, t: number) => {
    const b = project.banks[bankIdx];
    live(t).forEach((v) => {
      if (v.bank !== bankIdx || !v.held) return;
      v.held = false;
      if (!b || v.latched || b.loopMode === 'oneshot') return;
      const rt = releaseTime(b);
      if (rt !== Infinity) kill(v, t, rt);
    });
  };

  for (const e of list) {
    if (e.k === 'down') trigger(e.b, !!e.hold, !!e.rev, e.t);
    else if (e.k === 'up') release(e.b, e.t);
    else if (e.k === 'flip') flip(e.t);
    else if (e.k === 'stop') live(e.t).forEach((v) => v.bank === e.b && kill(v, e.t, 0.006));
    else live(e.t).forEach((v) => kill(v, e.t, 0.01));
  }
  live(end).forEach((v) => kill(v, end, 0.01)); // the sequence ends like STOP does live

  const buf = await oc.startRendering();
  const chans = [buf.getChannelData(0), buf.getChannelData(1)];
  let peak = 0;
  for (const c of chans) for (let i = 0; i < c.length; i++) { const a = Math.abs(c[i]); if (a > peak) peak = a; }
  const g = peak > 1 ? 0.99 / peak : 1; // never clip the file; quieter than 0 dBFS is left as is
  const scaled = g === 1 ? chans : chans.map((c) => c.map((x) => x * g));
  return { blob: encodeWav(scaled, rate), seconds: buf.duration, peak, events: list.length };
}
