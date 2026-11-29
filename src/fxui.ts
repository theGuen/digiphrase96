import { project } from './store';
import { getContext, getMaster } from './engine';
import { EFFECTS, FxDef, FxParam, runFx, tailSeconds } from './fx';
import { applyFx } from './ops';
import { eqCurve, EQ_MIN_HZ, EQ_MAX_HZ, EQ_RANGE_DB } from './eq';

/** The FX tab: pick an effect, set up to four values, preview the selected bank through it, commit to replace the wave. */
export function initFx(root: HTMLElement, sel: () => number, say: (m: string, warn?: boolean) => void, fail: (e: unknown) => void): { refresh: () => void } {
  let def: FxDef = EFFECTS[0];
  let values = def.params.map((p) => p.init);
  let src: AudioBufferSourceNode | null = null;
  let token = 0;
  let timer = 0;

  root.innerHTML = `
    <div class="recrow">
      <label>Effect <select id="fx-sel">${EFFECTS.map((d) => `<option value="${d.id}">${d.name}</option>`).join('')}</select></label>
      <span class="info" id="fx-bank"></span>
    </div>
    <canvas id="fx-curve" class="fxcurve" hidden></canvas>
    <div class="fxknobs" id="fx-knobs"></div>
    <div class="recrow">
      <button id="fx-prev">▶ Preview</button>
      <button id="fx-stop">■ Stop</button>
      <label><input type="checkbox" id="fx-loop" /> Loop preview</label>
      <span class="sp"></span>
      <button id="fx-commit" class="danger" title="Replace the bank's wave with the processed one. Undo brings it back.">Commit</button>
    </div>
    <p class="hint">The effect runs offline on the whole selected bank (plus a tail for reverb and echo). Preview plays the result without touching the bank; Commit replaces the wave (Undo restores it).</p>`;
  const $q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const knobs = $q('#fx-knobs');
  const fxSel = $q<HTMLSelectElement>('#fx-sel');

  const fmt = (p: { step: number; unit: string }, v: number) => `${p.step < 1 ? v.toFixed(p.step < 0.1 ? 2 : 1) : Math.round(v)}${p.unit ? ' ' + p.unit : ''}`;
  // log-scaled sliders (frequencies) run 0..1000 internally
  const toPos = (p: FxParam, v: number) => p.log ? 1000 * Math.log(v / p.min) / Math.log(p.max / p.min) : v;
  const fromPos = (p: FxParam, x: number) => p.log ? Math.round(p.min * Math.pow(p.max / p.min, x / 1000)) : x;
  const inputs: HTMLInputElement[] = [], outs: HTMLOutputElement[] = [];
  function sync(): void {
    def.params.forEach((p, i) => { inputs[i].value = String(toPos(p, values[i])); outs[i].textContent = fmt(p, values[i]); });
    drawCurve();
  }
  function changed(): void {
    drawCurve();
    if (src) { clearTimeout(timer); timer = window.setTimeout(() => void preview(), 120); } // live: re-render while playing
  }
  function buildKnobs(): void {
    knobs.innerHTML = '';
    inputs.length = outs.length = 0;
    curve.hidden = !def.curve;
    knobs.classList.toggle('two', !!def.curve);
    def.params.forEach((p, i) => {
      const row = document.createElement('label');
      row.className = 'fxknob';
      row.innerHTML = `<span>${p.label}</span><input type="range" min="${p.log ? 0 : p.min}" max="${p.log ? 1000 : p.max}" step="${p.log ? 1 : p.step}" value="${toPos(p, values[i])}" /><output></output>`;
      const input = row.querySelector('input')!, out = row.querySelector('output')!;
      inputs[i] = input; outs[i] = out;
      out.textContent = fmt(p, values[i]);
      input.addEventListener('input', () => {
        values[i] = fromPos(p, +input.value);
        out.textContent = fmt(p, values[i]);
        changed();
      });
      knobs.append(row);
    });
    drawCurve();
  }

  // --- spline curve editor (Spline EQ): drag the four points, x = frequency (log), y = gain
  const curve = $q<HTMLCanvasElement>('#fx-curve');
  const cx = (hz: number, w: number) => (Math.log(hz / EQ_MIN_HZ) / Math.log(EQ_MAX_HZ / EQ_MIN_HZ)) * w;
  const cy = (db: number, h: number) => h / 2 - (db / EQ_RANGE_DB) * (h / 2 - 8);
  const COLORS = ['#ff4d4d', '#ffb02e', '#33ff66', '#4da3ff'];
  function drawCurve(): void {
    if (!def.curve) return;
    const dpr = window.devicePixelRatio || 1, w = curve.clientWidth, h = curve.clientHeight;
    if (!w) return;
    if (curve.width !== Math.round(w * dpr) || curve.height !== Math.round(h * dpr)) { curve.width = Math.round(w * dpr); curve.height = Math.round(h * dpr); }
    const g = curve.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
    g.font = '10px system-ui'; g.textAlign = 'left';
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      g.fillStyle = '#1d242b'; g.fillRect(Math.round(cx(f, w)), 0, 1, h);
      g.fillStyle = '#5b6672'; g.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), cx(f, w) + 2, h - 3);
    }
    for (const d of [-12, -6, 0, 6, 12]) {
      g.fillStyle = d === 0 ? '#3a4650' : '#1d242b'; g.fillRect(0, Math.round(cy(d, h)), w, 1);
      g.fillStyle = '#5b6672'; g.fillText(`${d > 0 ? '+' : ''}${d}`, 2, cy(d, h) - 2);
    }
    const pts = [0, 1, 2, 3].map((i) => ({ f: values[i * 2], db: values[i * 2 + 1] }));
    const fn = eqCurve(pts);
    g.strokeStyle = '#33ff66'; g.lineWidth = 2; g.beginPath();
    for (let x = 0; x <= w; x += 2) {
      const hz = EQ_MIN_HZ * Math.pow(EQ_MAX_HZ / EQ_MIN_HZ, x / w);
      if (x) g.lineTo(x, cy(fn(hz), h)); else g.moveTo(x, cy(fn(hz), h));
    }
    g.stroke();
    pts.forEach((p, i) => {
      g.fillStyle = COLORS[i]; g.strokeStyle = '#fff'; g.lineWidth = 1;
      g.fillRect(cx(p.f, w) - 5, cy(p.db, h) - 5, 10, 10); g.strokeRect(cx(p.f, w) - 5.5, cy(p.db, h) - 5.5, 11, 11);
    });
  }
  let dragBand = -1;
  const nearest = (e: PointerEvent) => {
    const w = curve.clientWidth, h = curve.clientHeight;
    let best = -1, bd = e.pointerType === 'touch' ? 30 : 18;
    for (let i = 0; i < 4; i++) {
      const d = Math.hypot(cx(values[i * 2], w) - e.offsetX, cy(values[i * 2 + 1], h) - e.offsetY);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };
  curve.addEventListener('pointerdown', (e) => { dragBand = nearest(e); if (dragBand >= 0) curve.setPointerCapture(e.pointerId); });
  curve.addEventListener('pointerup', () => { dragBand = -1; });
  curve.addEventListener('pointercancel', () => { dragBand = -1; });
  curve.addEventListener('contextmenu', (e) => e.preventDefault());
  curve.addEventListener('pointermove', (e) => {
    if (dragBand < 0) { curve.style.cursor = nearest(e) >= 0 ? 'move' : 'default'; return; }
    const w = curve.clientWidth, h = curve.clientHeight;
    const gp = def.params[dragBand * 2 + 1];
    const x = Math.max(0, Math.min(1, e.offsetX / w));
    values[dragBand * 2] = Math.round(EQ_MIN_HZ * Math.pow(EQ_MAX_HZ / EQ_MIN_HZ, x));
    const db = ((h / 2 - e.offsetY) / (h / 2 - 8)) * EQ_RANGE_DB;
    values[dragBand * 2 + 1] = Math.max(gp.min, Math.min(gp.max, Math.round(db * 2) / 2));
    sync();
    changed();
  });
  fxSel.addEventListener('change', () => {
    stop();
    def = EFFECTS.find((d) => d.id === fxSel.value)!;
    values = def.params.map((p) => p.init);
    buildKnobs();
  });

  function stop(): void {
    token++;
    clearTimeout(timer);
    if (src) { try { src.stop(); } catch { /* ended */ } src.disconnect(); src = null; }
  }

  async function render(): Promise<{ data: Float32Array[]; rate: number } | null> {
    const b = project.banks[sel()];
    if (!b) { say('Select a bank with a sample first.', true); return null; }
    const data = await runFx(def, values, b.data as Float32Array[], b.rate, tailSeconds(def, values, b));
    return { data, rate: b.rate };
  }

  async function preview(): Promise<void> {
    const my = ++token;
    try {
      const r = await render();
      if (!r || my !== token) return;
      const ctx = getContext();
      const buf = ctx.createBuffer(r.data.length, r.data[0].length, r.rate);
      r.data.forEach((c, k) => buf.copyToChannel(c as Float32Array<ArrayBuffer>, k));
      if (src) { try { src.stop(); } catch { /* ended */ } src.disconnect(); }
      const s = ctx.createBufferSource();
      s.buffer = buf;
      s.loop = $q<HTMLInputElement>('#fx-loop').checked;
      s.connect(getMaster());
      s.onended = () => { if (src === s) src = null; };
      s.start();
      src = s;
    } catch (e) { fail(e); }
  }

  $q('#fx-prev').addEventListener('click', () => void preview());
  $q('#fx-stop').addEventListener('click', stop);
  $q('#fx-loop').addEventListener('change', (e) => { if (src) src.loop = (e.target as HTMLInputElement).checked; });
  $q('#fx-commit').addEventListener('click', async () => {
    stop();
    try {
      const r = await render();
      if (!r) return;
      applyFx(sel(), r.data);
      say(`${def.name} committed to bank ${sel() + 1} (Undo restores the original).`);
    } catch (e) { fail(e); }
  });

  buildKnobs();
  let lastBank = -1;
  return {
    refresh: () => {
      const i = sel();
      if (i !== lastBank) { lastBank = i; stop(); }
      const b = project.banks[i];
      $q('#fx-bank').textContent = b ? `Bank ${i + 1} · ${b.name}` : `Bank ${i + 1} is empty`;
      ($q('#fx-prev') as HTMLButtonElement).disabled = !b;
      ($q('#fx-commit') as HTMLButtonElement).disabled = !b;
    },
  };
}
