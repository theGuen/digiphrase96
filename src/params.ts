import { Bank, LoopMode, RESAMPLE_RATES, bankFrames, loopFrames, sampleTempo } from './types';
import { checkpoint, notify, project } from './store';
import { refreshVoices, getStairs, setStairs } from './engine';
import { CHARACTERS, Character, getCharacter, setCharacter } from './dsp';
import { normalizeBank, resampleBank } from './ops';

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const num = (s: string, d = 0) => { const v = parseFloat(s); return Number.isFinite(v) ? v : d; };

type Kind = 'num' | 'range' | 'sel' | 'chk' | 'act'; // act = a button that does something, not a value
interface Field {
  id: string;
  label: string;
  kind: Kind;
  min?: number; max?: number; step?: number;
  opts?: (b: Bank) => [string, string][];
  get: (b: Bank) => string;
  set: (b: Bank, v: string) => void;
  note?: (b: Bank) => string;
  global?: boolean; // not bank specific
  run?: (bank: number) => string; // for kind 'act': does the job, returns a status message
}

const end = (b: Bank) => b.start + b.length;
const sec = (b: Bank, frames: number) => (frames / b.rate).toFixed(3) + ' s';

const GROUPS: { title: string; fields: Field[] }[] = [
  {
    title: 'Trim',
    fields: [
      { id: 'start', label: 'Start', kind: 'num', min: 0, step: 1, get: (b) => String(b.start),
        set: (b, v) => { const e = end(b); b.start = clamp(Math.round(num(v)), 0, e - 1); b.length = e - b.start; },
        note: (b) => sec(b, b.start) },
      { id: 'length', label: 'Length', kind: 'num', min: 1, step: 1, get: (b) => String(b.length),
        set: (b, v) => { b.length = clamp(Math.round(num(v, 1)), 1, bankFrames(b) - b.start); },
        note: (b) => sec(b, b.length) },
    ],
  },
  {
    title: 'Loop',
    fields: [
      { id: 'loopMode', label: 'Mode', kind: 'sel', get: (b) => b.loopMode, set: (b, v) => { b.loopMode = v as LoopMode; },
        opts: () => [['oneshot', 'One shot (plays out)'], ['off', 'Off (stops on release)'], ['on', 'On (loops while held)'], ['hold', 'Hold (loops, latches)']] },
      { id: 'loopLength', label: 'Loop length', kind: 'num', min: 1, step: 1, get: (b) => String(loopFrames(b)),
        set: (b, v) => { b.loopLength = clamp(Math.round(num(v, 1)), 1, b.length); },
        note: (b) => sec(b, loopFrames(b)) },
    ],
  },
  {
    title: 'Pitch',
    fields: [
      { id: 'transpose', label: 'Transpose', kind: 'num', min: -50, max: 50, step: 1, get: (b) => String(b.transpose),
        set: (b, v) => { b.transpose = clamp(Math.round(num(v)), -50, 50); }, note: () => 'semitones' },
      { id: 'tune', label: 'Tune', kind: 'num', min: -50, max: 50, step: 1, get: (b) => String(b.tune),
        set: (b, v) => { b.tune = clamp(Math.round(num(v)), -50, 50); }, note: () => 'cents' },
    ],
  },
  {
    title: 'Level',
    fields: [
      { id: 'level', label: 'Level', kind: 'range', min: 0, max: 100, step: 1, get: (b) => String(b.level), set: (b, v) => { b.level = clamp(num(v), 0, 100); } },
      { id: 'release', label: 'Release', kind: 'range', min: 0, max: 100, step: 1, get: (b) => String(b.release),
        set: (b, v) => { b.release = clamp(num(v), 0, 100); }, note: () => '100 = sustain until stopped' },
      { id: 'priority', label: 'Priority', kind: 'sel', get: (b) => String(b.priority), set: (b, v) => { b.priority = num(v, 1) as 0 | 1 | 2; },
        opts: () => [['0', '0 – muted first'], ['1', '1'], ['2', 'HIGH – muted last']] },
      { id: 'monoTrigger', label: 'Mono trigger', kind: 'chk', get: (b) => String(b.monoTrigger), set: (b, v) => { b.monoTrigger = v === 'true'; },
        note: () => 'banks with this on cut each other (hi-hats)' },
    ],
  },
  {
    title: 'Beat loop',
    fields: [
      { id: 'beat', label: 'Beats', kind: 'num', min: 0.25, step: 0.25, get: (b) => String(b.beat),
        set: (b, v) => { b.beat = clamp(num(v, 4), 0.25, 256); }, note: () => 'beats in the loop' },
      { id: 'sampleTempo', label: 'Sample tempo', kind: 'num', min: 20, max: 999, step: 0.1, get: (b) => sampleTempo(b).toFixed(1),
        set: (b, v) => { const t = clamp(num(v, 120), 20, 999); b.loopLength = clamp(Math.round(((60 * b.beat) / t) * b.rate), 1, b.length); },
        note: () => 'BPM – editing it sets the loop length' },
      { id: 'newTempo', label: 'New tempo', kind: 'num', min: 20, max: 999, step: 0.1, get: (b) => (b.newTempo === null ? '' : String(b.newTempo)),
        set: (b, v) => { const t = num(v, 0); b.newTempo = t > 0 ? clamp(t, 20, 999) : null; },
        note: (b) => (b.newTempo === null ? 'empty = original tempo' : `speed ×${(b.newTempo / sampleTempo(b)).toFixed(3)} (pitch follows)`) },
      { id: 'masterTempo', label: 'Master tempo', kind: 'range', min: -13.6, max: 15.8, step: 0.1, global: true,
        get: () => String(project.masterTempo), set: (_b, v) => { project.masterTempo = clamp(num(v), -13.6, 15.8); },
        note: () => '% – all looped banks' },
    ],
  },
  {
    title: 'Resample',
    fields: [
      { id: 'resample', label: 'Sample rate', kind: 'sel', get: (b) => String(b.rate),
        set: () => { /* handled specially below */ },
        opts: (b) => {
          const rates = [b.rate, ...RESAMPLE_RATES.filter((r) => r < b.rate)];
          return rates.map((r, i) => [String(r), `${(r / 1000).toFixed(r % 1000 ? 3 : 0).replace(/\.?0+$/, '')} kHz${i === 0 ? ' (current)' : ''}`] as [string, string]);
        },
        note: () => 'lower = less memory, darker, lo-fi' },
      { id: 'character', label: 'Character', kind: 'sel', global: true, get: () => getCharacter(),
        set: (_b, v) => setCharacter(v as Character), opts: () => CHARACTERS,
        note: () => 'how the next resample / recording at a lower rate is filtered' },
      { id: 'stairs', label: 'Stair-step', kind: 'chk', global: true, get: () => String(getStairs()),
        set: (_b, v) => setStairs(v === 'true'), note: () => 'play low rates unsmoothed (restart a pad to hear)' },
      { id: 'normalize', label: 'Normalize', kind: 'act', get: () => '-1 dB', set: () => undefined,
        run: (i) => {
          const g = normalizeBank(i, -1);
          return g === null ? 'Bank is silent – nothing to normalize.' : Math.abs(g) < 0.05 ? 'Already at -1 dB peak.' : `Normalized bank ${i + 1}: ${g > 0 ? '+' : ''}${g.toFixed(1)} dB (peak now -1 dB). Undo restores it.`;
        } },
    ],
  },
];

export interface ParamUI {
  refresh: () => void;
}

// ---- seven-segment rendering ---------------------------------------------
const SEG: Record<string, string> = { '0': 'abcdef', '1': 'bc', '2': 'abdeg', '3': 'abcdg', '4': 'bcfg', '5': 'acdfg', '6': 'acdefg', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg', '-': 'g' };
const CELLS = 8, CW = 34, CH = 58, CT = 5, CG = 8;
function cellSvg(x: number, ch: string, dot: boolean): string {
  const on = SEG[ch] ?? '';
  const w = CW, h = CH, t = CT;
  const segs: Record<string, number[]> = {
    a: [x + t, 0, w - 2 * t, t], b: [x + w - t, t + 1, t, (h - 3 * t) / 2], c: [x + w - t, h / 2 + 1, t, (h - 3 * t) / 2],
    d: [x + t, h - t, w - 2 * t, t], e: [x, h / 2 + 1, t, (h - 3 * t) / 2], f: [x, t + 1, t, (h - 3 * t) / 2], g: [x + t, h / 2 - t / 2, w - 2 * t, t],
  };
  let out = Object.entries(segs).map(([k, v]) => `<rect x="${v[0]}" y="${v[1] + 2}" width="${v[2]}" height="${v[3]}" fill="${on.includes(k) ? 'var(--lcd-on)' : 'var(--lcd-off)'}"/>`).join('');
  out += `<rect x="${x + w + 1}" y="${h - 2}" width="5" height="5" fill="${dot ? 'var(--lcd-on)' : 'var(--lcd-off)'}"/>`;
  return out;
}
function segSvg(text: string): string {
  const cells: { ch: string; dot: boolean }[] = [];
  for (const c of text) {
    if (c === '.' && cells.length) cells[cells.length - 1].dot = true;
    else if (c === ',') { if (cells.length) cells[cells.length - 1].dot = true; }
    else cells.push({ ch: c, dot: false });
  }
  const shown = cells.slice(-CELLS);
  while (shown.length < CELLS) shown.unshift({ ch: ' ', dot: false });
  const pitch = CW + CG;
  return `<svg viewBox="0 0 ${CELLS * pitch} ${CH + 6}" aria-hidden="true">${shown.map((c, i) => cellSvg(i * pitch, c.ch, c.dot)).join('')}</svg>`;
}

const fmtNum = (n: number) => String(Math.round(n * 1000) / 1000);

/** Builds the display + button matrix. `sel()` returns the selected bank index. */
export function buildParams(root: HTMLElement, sel: () => number, afterChange: (bank: number) => void, say: (msg: string, warn?: boolean) => void = () => undefined): ParamUI {
  const fields = GROUPS.flatMap((g) => g.fields);
  let cur: Field = fields[0];
  let stepIdx = 0;

  const apply = (f: Field, value: string) => {
    const i = sel();
    const b = project.banks[i];
    if (!b && !f.global) return;
    if (f.id === 'resample') { resampleBank(i, num(value)); return; } // checkpoints itself
    checkpoint(`p:${f.id}:${i}`);
    f.set(b!, value);
    notify({ bank: i });
    refreshVoices(f.global ? undefined : i);
    afterChange(i);
  };

  root.className = 'mid';
  root.innerHTML = `
    <div class="display raised">
      <div class="lcd">
        <div class="lbl"><span class="l-name"></span><em class="l-unit"></em></div>
        <div class="l-val"></div>
        <div class="sub"><span class="l-hex"></span><span class="l-note"></span></div>
      </div>
      <div class="dials">
        <button class="dn" title="Decrease">&#9660;</button>
        <button class="up" title="Increase">&#9650;</button>
        <div class="steps"></div>
      </div>
    </div>
    <div class="matrix sunken"></div>`;
  const $q = <T extends HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const lName = $q('.l-name'), lUnit = $q('.l-unit'), lVal = $q('.l-val'), lHex = $q('.l-hex'), lNote = $q('.l-note');
  const stepsEl = $q('.steps'), matrix = $q('.matrix');

  const btns = new Map<string, { btn: HTMLButtonElement; small: HTMLElement; f: Field }>();
  for (const g of GROUPS) {
    const row = document.createElement('div');
    row.className = 'mxgrp';
    row.innerHTML = `<h5>${g.title}</h5>`;
    for (const f of g.fields) {
      const btn = document.createElement('button');
      btn.className = 'mx';
      btn.innerHTML = `<span><i class="led"></i>${f.label}<small></small></span>`;
      btn.addEventListener('click', () => {
        if (f.kind === 'act') { const i = sel(); if (project.banks[i]) { say(f.run!(i)); afterChange(i); } return; }
        cur = f; stepIdx = 0; build(); refresh();
      });
      row.append(btn);
      btns.set(f.id, { btn, small: btn.querySelector('small')!, f });
    }
    matrix.append(row);
  }

  const stepsFor = (f: Field): number[] => {
    if (f.kind === 'range') return (f.step ?? 1) < 1 ? [0.1, 1, 10] : [1, 10];
    return (f.step ?? 1) < 1 ? [0.1, 1, 10, 100] : [1, 10, 100, 1000];
  };
  const optsOf = (f: Field): [string, string][] => {
    if (f.kind === 'chk') return [['false', 'Off'], ['true', 'On']];
    return f.opts ? f.opts(project.banks[sel()] as Bank) : [];
  };

  // multiplier buttons under the display, rebuilt when the selected parameter changes
  function build(): void {
    const f = cur;
    stepsEl.innerHTML = '';
    if (f.kind !== 'num' && f.kind !== 'range') return;
    stepsFor(f).forEach((st, k) => {
      const b = document.createElement('button');
      b.textContent = '×' + st;
      b.className = 'stepbtn' + (k === stepIdx ? ' on' : '');
      b.addEventListener('click', () => { stepIdx = k; stepsEl.querySelectorAll('.stepbtn').forEach((x, j) => x.classList.toggle('on', j === k)); });
      stepsEl.append(b);
    });
  }

  function nudge(dir: number): void {
    const f = cur;
    const b = project.banks[sel()];
    if (!b && !f.global) return;
    if (f.kind === 'num' || f.kind === 'range') {
      let v = parseFloat(f.get(b as Bank));
      if (!Number.isFinite(v)) v = f.id === 'newTempo' && b ? sampleTempo(b) : 0;
      v += dir * stepsFor(f)[stepIdx];
      if (f.id === 'newTempo' && f.min !== undefined && v < f.min) { apply(f, ''); return; } // stepping below the minimum = back to the original tempo
      if (f.min !== undefined) v = Math.max(f.min, v);
      if (f.max !== undefined) v = Math.min(f.max, v);
      apply(f, fmtNum(v));
    } else {
      const opts = optsOf(f);
      if (!opts.length) return;
      const k = opts.findIndex(([v]) => v === f.get(b as Bank));
      apply(f, opts[Math.min(opts.length - 1, Math.max(0, k + dir))][0]);
    }
  }
  $q('.up').addEventListener('click', () => nudge(1));
  $q('.dn').addEventListener('click', () => nudge(-1));

  const refresh = () => {
    const i = sel();
    const b = project.banks[i];
    const live = (f: Field) => !!b || !!f.global;
    for (const { btn, small, f } of btns.values()) {
      btn.disabled = !live(f);
      btn.classList.toggle('sel', f === cur);
      if (!live(f)) { small.textContent = '–'; continue; }
      const v = f.get(b as Bank);
      if (f.kind === 'sel') small.textContent = (f.opts?.(b as Bank).find(([ov]) => ov === v)?.[1] ?? v).replace(/ \(.*\)$/, '');
      else if (f.kind === 'chk') small.textContent = v === 'true' ? 'on' : 'off';
      else small.textContent = v === '' ? 'orig.' : v;
    }
    const f = cur;
    lName.textContent = f.label;
    const ok = live(f);
    if (f.kind === 'num' || f.kind === 'range') {
      const v = ok ? f.get(b as Bank) : '';
      lVal.innerHTML = segSvg(v);
      const n = parseFloat(v);
      lHex.textContent = ok && Number.isInteger(n) ? (n < 0 ? '-' : '') + '0x' + Math.abs(n).toString(16).toUpperCase().padStart(4, '0') : '';
      lUnit.textContent = f.id === 'start' || f.id === 'length' || f.id === 'loopLength' ? 'frames' : '';
    } else {
      const v = ok ? f.get(b as Bank) : '';
      const label = f.kind === 'chk' ? (v === 'true' ? 'ON' : 'OFF') : optsOf(f).find(([ov]) => ov === v)?.[1] ?? v;
      lVal.innerHTML = `<div class="lcdtext">${ok ? label : '--'}</div>`;
      lHex.textContent = '';
      lUnit.textContent = '';
    }
    lNote.textContent = ok && f.note ? f.note(b as Bank) : '';
    lNote.title = lNote.textContent;
  };
  build();
  return { refresh };
}
