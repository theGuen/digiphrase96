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
  /** Distance from the pointer to the grabbed handle, so it does not jump under the finger. */
  private grabDx = 0;
  /** Active fingers (viewport coordinates), for two-finger pan and pinch zoom. */
  private touches = new Map<number, { x: number; y: number }>();
  private pinch: { dist: number; mx: number; my: number } | null = null;
  /** True while the last pointer down was a finger: wider handles and hit areas. */
  private coarse = false;
  private lastPlayhead: number | null = null;
  private needs = true;

  constructor(private canvas: HTMLCanvasElement) {
    this.g = canvas.getContext('2d')!;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    // Touch press-and-hold would otherwise open the browser context menu.
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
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

  /** Pointer position inside the canvas (offsetX / offsetY are unreliable for captured and synthetic pointers). */
  private pos(e: PointerEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  private down(e: PointerEvent): void {
    const coarse = e.pointerType === 'touch';
    if (coarse !== this.coarse) { this.coarse = coarse; this.needs = true; } // handle width follows the pointer type
    if (coarse) {
      this.canvas.setPointerCapture(e.pointerId);
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      // Second finger: drop the handle the first one grabbed and pan / zoom the view instead.
      if (this.touches.size >= 2) {
        this.drag = null;
        this.pinch = this.pinchState();
        return;
      }
    }
    const { x, y } = this.pos(e);
    const best = this.pick(x, y);
    if (!best) return;
    this.drag = best;
    this.grabDx = this.handleXs()![best] - x;
    this.canvas.setPointerCapture(e.pointerId);
  }
  private up(e: PointerEvent): void {
    this.touches.delete(e.pointerId);
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (this.touches.size < 2) this.pinch = null;
    this.drag = null;
  }
  private pinchState(): { dist: number; mx: number; my: number } | null {
    const [a, b] = [...this.touches.values()];
    if (!a || !b) return null;
    // Floor the distance so two fingers held close together don't turn jitter into wild zooming.
    return { dist: Math.max(40, Math.hypot(a.x - b.x, a.y - b.y)), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  }
  /** Two fingers: spreading zooms around their midpoint, moving them sideways scrolls, up / down scrolls the page. */
  private movePinch(): void {
    const p = this.pinch;
    const n = this.pinchState();
    const N = this.N();
    if (!p || !n) return;
    this.pinch = n;
    if (!N) return;
    const w = this.canvas.clientWidth;
    const left = this.canvas.getBoundingClientRect().left;
    const anchor = this.toFrame(p.mx - left, w); // the frame under the previous midpoint stays under the new one
    const span = Math.min(N, Math.max(64, ((this.v1 - this.v0) * p.dist) / n.dist));
    const v0 = Math.max(0, Math.min(N - span, anchor - ((n.mx - left) / w) * span));
    this.v0 = v0;
    this.v1 = v0 + span;
    window.scrollBy(0, p.my - n.my);
    this.changed();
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
    const reach = this.coarse ? 22 : 10;
    const near = (['start', 'end', 'loop'] as Handle[]).filter((k) => (k !== 'loop' || looped) && Math.abs(hx[k] - x) < reach);
    if (!near.length) return null;
    const lower = y > this.canvas.clientHeight * 0.75;
    if (near.includes('loop') && (lower || near.length === 1)) return 'loop';
    return near.filter((k) => k !== 'loop').sort((a, z) => Math.abs(hx[a] - x) - Math.abs(hx[z] - x))[0] ?? null;
  }
  private move(e: PointerEvent): void {
    if (this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.pinch) { this.movePinch(); return; }
    }
    const w = this.canvas.clientWidth;
    const { x, y } = this.pos(e);
    if (this.drag) {
      this.onEdit(this.drag, Math.round(this.toFrame(x + this.grabDx, w)));
      return;
    }
    this.canvas.style.cursor = this.pick(x, y) ? 'ew-resize' : 'default';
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
    const lw = this.coarse ? 4 : 2; // finger-sized handles on touch screens
    const line = (x: number, color: string, label: string, top: boolean, from = 0) => {
      if (x < -lw || x > w + lw) return;
      g.fillStyle = color;
      g.fillRect(Math.round(x) - lw / 2, from, lw, h - from);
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
