import { project } from './store';
import { loopFrames } from './types';
import { columnPeaks } from './dsp';

export type Handle = 'start' | 'end' | 'loop';

/** Waveform canvas with zoom and draggable start / end / loop handles. */
export class WaveEditor {
  bank = 0;
  onEdit: (h: Handle, frame: number) => void = () => {};
  onScroll: (fraction: number) => void = () => {};
  private g: CanvasRenderingContext2D;
  private v0 = 0;
  private v1 = 0;
  private drag: Handle | null = null;
  private lastPlayhead: number | null = null;
  private needs = true;

  constructor(private canvas: HTMLCanvasElement) {
    this.g = canvas.getContext('2d')!;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', () => { this.drag = null; });
    canvas.addEventListener('pointercancel', () => { this.drag = null; });
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    new ResizeObserver(() => { this.needs = true; }).observe(canvas);
  }

  private N(): number { return project.banks[this.bank]?.data[0].length ?? 0; }
  invalidate(): void { this.needs = true; }
  setBank(i: number): void { this.bank = i; this.fit(); }
  fit(): void { this.v0 = 0; this.v1 = this.N(); this.changed(); }
  zoomToTrim(): void {
    const b = project.banks[this.bank];
    if (!b) return;
    const pad = Math.max(32, b.length * 0.05);
    this.v0 = Math.max(0, b.start - pad);
    this.v1 = Math.min(b.data[0].length, b.start + b.length + pad);
    this.changed();
  }
  /** Scroll position 0..1 */
  scrollTo(f: number): void {
    const span = this.v1 - this.v0;
    this.v0 = f * Math.max(0, this.N() - span);
    this.v1 = this.v0 + span;
    this.needs = true;
  }
  private changed(): void {
    const span = this.v1 - this.v0, free = this.N() - span;
    this.onScroll(free > 0 ? this.v0 / free : 0);
    this.needs = true;
  }

  private toX(frame: number, w: number): number { return ((frame - this.v0) / (this.v1 - this.v0)) * w; }
  private toFrame(x: number, w: number): number { return this.v0 + (x / w) * (this.v1 - this.v0); }

  private handleXs(): Record<Handle, number> | null {
    const b = project.banks[this.bank];
    if (!b) return null;
    const w = this.canvas.clientWidth;
    const end = b.start + b.length;
    return { start: this.toX(b.start, w), end: this.toX(end, w), loop: this.toX(end - loopFrames(b), w) };
  }

  private down(e: PointerEvent): void {
    const best = this.pick(e.offsetX, e.offsetY);
    if (best) { this.drag = best; this.canvas.setPointerCapture(e.pointerId); }
  }
  /**
   * Which handle a press at (x, y) grabs. The loop handle is only active while looping. Where handles overlap
   * (e.g. loop = whole trim, so loop and START coincide) the lower quarter belongs to the loop handle and the
   * rest to START / END; a handle that is alone under the pointer is grabbed at any height.
   */
  private pick(x: number, y: number): Handle | null {
    const hx = this.handleXs();
    const b = project.banks[this.bank];
    if (!hx || !b) return null;
    const looped = b.loopMode === 'on' || b.loopMode === 'hold';
    const near = (['start', 'end', 'loop'] as Handle[]).filter((k) => (k !== 'loop' || looped) && Math.abs(hx[k] - x) < 10);
    if (!near.length) return null;
    const lower = y > this.canvas.clientHeight * 0.75;
    if (near.includes('loop') && (lower || near.length === 1)) return 'loop';
    return near.filter((k) => k !== 'loop').sort((a, z) => Math.abs(hx[a] - x) - Math.abs(hx[z] - x))[0] ?? null;
  }
  private move(e: PointerEvent): void {
    const w = this.canvas.clientWidth;
    if (this.drag) {
      this.onEdit(this.drag, Math.round(this.toFrame(e.offsetX, w)));
      return;
    }
    this.canvas.style.cursor = this.pick(e.offsetX, e.offsetY) ? 'ew-resize' : 'default';
  }
  private wheel(e: WheelEvent): void {
    const N = this.N();
    if (!N) return;
    e.preventDefault();
    const w = this.canvas.clientWidth;
    const anchor = this.toFrame(e.offsetX, w);
    const k = Math.pow(1.0018, e.deltaY); // >1 zoom out
    const span = Math.min(N, Math.max(64, (this.v1 - this.v0) * k));
    let v0 = anchor - (e.offsetX / w) * span;
    v0 = Math.max(0, Math.min(N - span, v0));
    this.v0 = v0;
    this.v1 = v0 + span;
    this.changed();
  }

  /** Redraw when something changed (or the playhead moved). */
  draw(playhead: number | null): void {
    if (!this.needs && playhead === this.lastPlayhead) return;
    this.needs = false;
    this.lastPlayhead = playhead;

    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    const g = this.g;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#000000';
    g.fillRect(0, 0, w, h);

    const b = project.banks[this.bank];
    if (!b) {
      g.fillStyle = '#5b6672';
      g.font = '13px system-ui';
      g.textAlign = 'center';
      g.fillText('Empty bank – record, import, or drop an audio file here', w / 2, h / 2);
      return;
    }
    if (this.v1 <= this.v0 || this.v1 > b.data[0].length) { this.v0 = 0; this.v1 = b.data[0].length; }
    const end = b.start + b.length;
    const ls = end - loopFrames(b);
    const looped = b.loopMode === 'on' || b.loopMode === 'hold';
    const xs = this.toX(b.start, w), xe = this.toX(end, w), xl = this.toX(ls, w);

    if (looped) {
      g.fillStyle = 'rgba(77,163,255,.14)';
      g.fillRect(xl, 0, xe - xl, h);
    }
    const lanes = b.data.length;
    const laneH = h / lanes;
    for (let c = 0; c < lanes; c++) {
      const peaks = columnPeaks(b.data[c], this.v0, this.v1, Math.max(1, Math.floor(w)));
      const mid = laneH * c + laneH / 2;
      const amp = laneH / 2 - 3;
      for (let x = 0; x < peaks.length / 2; x++) {
        const inside = x + 0.5 >= xs && x + 0.5 <= xe;
        g.fillStyle = inside ? '#33ff66' : '#2a5a3a';
        const y0 = mid - peaks[x * 2 + 1] * amp;
        const y1 = mid - peaks[x * 2] * amp;
        g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
      }
      g.fillStyle = '#1d242b';
      g.fillRect(0, mid, w, 1);
    }
    const line = (x: number, color: string, label: string, top: boolean, from = 0) => {
      if (x < -2 || x > w + 2) return;
      g.fillStyle = color;
      g.fillRect(Math.round(x) - 1, from, 2, h - from);
      g.font = '10px system-ui';
      g.textAlign = x > w - 40 ? 'right' : 'left';
      g.fillText(label, x + (x > w - 40 ? -5 : 5), top ? 11 : h - 5);
    };
    line(xs, '#33ff66', 'START', true);
    line(xe, '#ff4d4d', 'END', true);
    if (looped) {
      // thin line all the way, a thick grip in the lower quarter where the loop handle is grabbed
      g.fillStyle = 'rgba(77,163,255,.55)';
      g.fillRect(Math.round(xl), 0, 1, h);
      line(xl, '#4da3ff', 'LOOP', false, h * 0.75);
    }
    if (playhead !== null) {
      const x = this.toX(playhead, w);
      g.fillStyle = '#ffffff';
      g.fillRect(Math.round(x), 0, 1, h);
    }
  }
}
