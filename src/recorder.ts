import recorderUrl from './recorder-worklet.ts?worker&url';
import { getContext, getMaster, setAudioSession } from './engine';

export type RecState = 'closed' | 'idle' | 'armed' | 'recording';

export interface Take { chs: Float32Array[]; rate: number; full: boolean }

/** Input capture: level meter, trigger-level auto start, pre-roll, monitor. No input processing (EC/NS/AGC off). */
export class Recorder {
  state: RecState = 'closed';
  onBlock: (peak: number, lo: number, hi: number, frames: number) => void = () => {};
  onState: (s: RecState) => void = () => {};
  onFull: () => void = () => {};

  private stream: MediaStream | null = null;
  private srcNode: MediaStreamAudioSourceNode | null = null;
  private gain: GainNode | null = null;
  private node: AudioWorkletNode | null = null;
  private mon: GainNode | null = null;
  private static loaded = false;

  private chunks: Float32Array[][] = [];
  private pre: Float32Array[] | null = null;
  private frames = 0;
  private stereo = false;
  private threshold = 0; // linear peak, 0 = start immediately
  private maxFrames = Infinity;

  get rate(): number { return getContext().sampleRate; }

  async devices(): Promise<MediaDeviceInfo[]> {
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  }

  async open(deviceId?: string): Promise<void> {
    this.close();
    const ctx = getContext();
    setAudioSession('play-and-record');
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 },
      },
    }).catch((err) => { setAudioSession('playback'); throw err; });
    if (!Recorder.loaded) { await ctx.audioWorklet.addModule(recorderUrl); Recorder.loaded = true; }
    this.srcNode = ctx.createMediaStreamSource(this.stream);
    this.gain = ctx.createGain();
    this.node = new AudioWorkletNode(ctx, 'recorder-processor', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit' });
    this.mon = ctx.createGain();
    this.mon.gain.value = 0;
    this.srcNode.connect(this.gain);
    this.gain.connect(this.node);
    this.gain.connect(this.mon).connect(getMaster());
    this.node.port.onmessage = (e) => this.block(e.data.chs as Float32Array[]);
    this.set('idle');
  }

  close(): void {
    this.node?.disconnect();
    this.gain?.disconnect();
    this.mon?.disconnect();
    this.srcNode?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.stream) setAudioSession('playback');
    this.node = this.gain = this.mon = this.srcNode = null;
    this.stream = null;
    if (this.state !== 'closed') this.set('closed');
  }

  setGain(v: number): void { if (this.gain) this.gain.gain.value = v; }
  setMonitor(on: boolean): void { if (this.mon) this.mon.gain.value = on ? 1 : 0; }

  /** trigger 0..100: 0 starts at once, 100 waits for startNow(), otherwise start when the input passes the level. */
  arm(o: { trigger: number; stereo: boolean; maxFrames: number }): void {
    if (this.state !== 'idle') return;
    this.stereo = o.stereo;
    this.maxFrames = o.maxFrames;
    this.threshold = o.trigger >= 100 ? Infinity : o.trigger <= 0 ? 0 : 10 ** ((-60 + 0.6 * o.trigger) / 20);
    this.chunks = [];
    this.frames = 0;
    this.set(this.threshold === 0 ? 'recording' : 'armed');
  }

  startNow(): void {
    if (this.state !== 'armed') return;
    this.begin(null);
  }

  stop(): Take | null {
    if (this.state !== 'recording' && this.state !== 'armed') return null;
    const wasRec = this.state === 'recording';
    this.set('idle');
    if (!wasRec || !this.chunks.length) return null;
    return this.finish(false);
  }

  private begin(cur: Float32Array[] | null): void {
    this.chunks = [];
    this.frames = 0;
    if (this.pre) { this.chunks.push(this.pre); this.frames += this.pre[0].length; } // pre-roll keeps the attack
    if (cur) { this.chunks.push(cur); this.frames += cur[0].length; }
    this.set('recording');
  }

  private block(chs: Float32Array[]): void {
    let lo = 1, hi = -1, peak = 0;
    for (const ch of chs) for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    if (this.state === 'armed') {
      if (peak >= this.threshold) this.begin(chs); else this.pre = chs;
    } else if (this.state === 'recording') {
      this.chunks.push(chs);
      this.frames += chs[0].length;
      if (this.frames >= this.maxFrames) {
        this.set('idle');
        this.pendingFull = this.finish(true);
        this.onFull();
      }
    } else {
      this.pre = chs;
    }
    this.onBlock(peak, lo, hi, this.frames);
  }

  pendingFull: Take | null = null;

  private finish(full: boolean): Take {
    const nIn = this.chunks[0].length;
    const n = this.frames;
    const out = [new Float32Array(n)];
    if (this.stereo) out.push(new Float32Array(n));
    let o = 0;
    for (const ch of this.chunks) {
      const len = ch[0].length;
      if (this.stereo) {
        out[0].set(ch[0], o);
        out[1].set(ch[1] ?? ch[0], o);
      } else if (nIn === 2 && ch.length === 2) {
        for (let i = 0; i < len; i++) out[0][o + i] = (ch[0][i] + ch[1][i]) / 2; // mono = mix of both inputs
      } else {
        out[0].set(ch[0], o);
      }
      o += len;
    }
    this.chunks = [];
    return { chs: out, rate: this.rate, full };
  }

  private set(s: RecState): void {
    this.state = s;
    this.onState(s);
  }
}
