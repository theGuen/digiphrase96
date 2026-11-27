export type MidiMod = 'hold' | 'stop' | 'reverse';
export interface MidiHandlers {
  pad(bank: number, down: boolean, vel: number): void;
  mod(m: MidiMod, down: boolean): void;
  allStop(): void;
  key(note: number, down: boolean, vel: number): void;
}

interface Settings { enabled: boolean; device: string; channel: number; mode: 'pads' | 'keys'; base: number; root: number; velocity: boolean }
const KEY = 'digiphrase-midi';
const defaults: Settings = { enabled: false, device: '', channel: 0, mode: 'pads', base: 36, root: 60, velocity: true };
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (n: number) => `${NAMES[n % 12]}${Math.floor(n / 12) - 2}`; // C3 = 60

// Offsets from the base note for the non-bank keys, as in the original's NOTE ASSIGN table
const OFF_HOLD = 18, OFF_STOP = 19, OFF_ALLSTOP = 20, OFF_REVERSE = 21;

function load(): Settings {
  try { return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { ...defaults }; }
}

export function initMidi(h: MidiHandlers, say: (m: string, warn?: boolean) => void): void {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const st = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } };
  let access: MIDIAccess | null = null;
  let learning = false;

  const dev = $('midi-dev') as HTMLSelectElement, ch = $('midi-ch') as HTMLSelectElement, mode = $('midi-mode') as HTMLSelectElement;
  const base = $('midi-base') as HTMLInputElement, root = $('midi-root') as HTMLInputElement, vel = $('midi-vel') as HTMLInputElement;
  ch.innerHTML = '<option value="0">Omni (all)</option>' + Array.from({ length: 16 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');

  function renderSettings(): void {
    ch.value = String(st.channel);
    mode.value = st.mode;
    base.value = String(st.base);
    root.value = String(st.root);
    vel.checked = st.velocity;
    $('midi-base-n').textContent = noteName(st.base);
    $('midi-root-n').textContent = noteName(st.root);
    $('midi-base-l').style.display = st.mode === 'pads' ? '' : 'none';
    $('midi-root-l').style.display = st.mode === 'keys' ? '' : 'none';
    $('midi-map').textContent = st.mode === 'pads'
      ? `Banks 1–16 = ${noteName(st.base)}…${noteName(st.base + 15)} (notes ${st.base}–${st.base + 15}). HOLD/LOOP ${noteName(st.base + OFF_HOLD)}, STOP ${noteName(st.base + OFF_STOP)}, ALL STOP ${noteName(st.base + OFF_ALLSTOP)}, REVERSE ${noteName(st.base + OFF_REVERSE)}.`
      : `The selected bank plays at its original pitch on ${noteName(st.root)} (note ${st.root}); every semitone away transposes it.`;
  }

  function renderDevices(): void {
    if (!access) return;
    const inputs = [...access.inputs.values()];
    dev.innerHTML = '<option value="">All inputs</option>' + inputs.map((i) => `<option value="${i.id}">${i.name ?? i.id}</option>`).join('');
    dev.value = inputs.some((i) => i.id === st.device) ? st.device : '';
    ($('midi-enable') as HTMLButtonElement).textContent = inputs.length ? `MIDI on · ${inputs.length} input${inputs.length > 1 ? 's' : ''}` : 'MIDI on · no inputs found';
    inputs.forEach((i) => { i.onmidimessage = onMessage; });
  }

  async function enable(): Promise<void> {
    if (!navigator.requestMIDIAccess) { say('This browser has no Web MIDI support (try Chrome or Edge).', true); return; }
    try {
      access = await navigator.requestMIDIAccess();
      access.onstatechange = () => renderDevices();
      st.enabled = true;
      save();
      renderDevices();
    } catch (e) { say(`MIDI access refused: ${(e as Error).message ?? e}`, true); }
  }

  const events: string[] = [];
  function logEvent(text: string): void {
    const t = new Date();
    const stamp = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':') + '.' + String(t.getMilliseconds()).padStart(3, '0');
    events.unshift(`${stamp}  ${text}`);
    if (events.length > 40) events.pop();
    $('midi-events').textContent = events.join('\n');
  }

  function describe(d: Uint8Array): string {
    const cmd = d[0] & 0xf0, c = (d[0] & 0x0f) + 1;
    const a = d[1] ?? 0, v = d[2] ?? 0;
    switch (cmd) {
      case 0x90: return v > 0 ? `ch ${c}  note on   ${noteName(a)} (${a})  vel ${v}` : `ch ${c}  note off  ${noteName(a)} (${a})`;
      case 0x80: return `ch ${c}  note off  ${noteName(a)} (${a})  vel ${v}`;
      case 0xa0: return `ch ${c}  poly pressure  ${noteName(a)} (${a})  ${v}`;
      case 0xb0: return `ch ${c}  CC ${a}  = ${v}`;
      case 0xc0: return `ch ${c}  program change  ${a}`;
      case 0xd0: return `ch ${c}  channel pressure  ${a}`;
      case 0xe0: return `ch ${c}  pitch bend  ${((v << 7) | a) - 8192}`;
      default: return `0x${d[0].toString(16)}  ${[...d.slice(1)].join(' ')}`;
    }
  }

  function onMessage(e: MIDIMessageEvent): void {
    const d = e.data;
    if (!d || d.length < 1) return;
    if (d[0] === 0xf8 || d[0] === 0xfe) return; // clock / active sensing would flood the list
    const src = (e.target as MIDIInput | null);
    const cmd = d[0] & 0xf0, c = (d[0] & 0x0f) + 1;
    const text = describe(d);
    if (st.device && src?.id !== st.device) { logEvent(`${text}   – ignored (other device: ${src?.name ?? '?'})`); return; }
    if (cmd >= 0x80 && cmd <= 0xe0 && st.channel && c !== st.channel) { logEvent(`${text}   – ignored (channel filter)`); return; }
    if (cmd === 0xb0 && (d[1] === 123 || d[1] === 120)) { logEvent(`${text}   → all stop`); h.allStop(); return; }
    if (cmd !== 0x90 && cmd !== 0x80) { logEvent(`${text}   – not mapped`); return; }
    const note = d[1];
    const down = cmd === 0x90 && (d[2] ?? 0) > 0;
    const v = st.velocity ? Math.max(0.05, (d[2] ?? 100) / 127) : 1;

    if (learning && down) {
      learning = false;
      $('midi-learn').classList.remove('on');
      if (st.mode === 'pads') st.base = Math.min(111, note); else st.root = note;
      save();
      renderSettings();
      logEvent(`${text}   → learned as ${st.mode === 'pads' ? 'bank 1' : 'root note'}`);
      return;
    }
    if (st.mode === 'keys') { logEvent(`${text}   → key`); h.key(note, down, v); return; }
    const off = note - st.base;
    let what = 'outside the pad range';
    if (off >= 0 && off < 16) { what = `bank ${off + 1}`; h.pad(off, down, v); }
    else if (off === OFF_HOLD) { what = 'HOLD/LOOP'; h.mod('hold', down); }
    else if (off === OFF_STOP) { what = 'STOP'; h.mod('stop', down); }
    else if (off === OFF_REVERSE) { what = 'REVERSE'; h.mod('reverse', down); }
    else if (off === OFF_ALLSTOP) { what = 'ALL STOP'; if (down) h.allStop(); }
    logEvent(`${text}   ${what.startsWith('outside') ? '– ' : '→ '}${what}`);
  }

  $('midi-clear').addEventListener('click', () => { events.length = 0; $('midi-events').textContent = ''; });
  $('midi-enable').addEventListener('click', () => void enable());
  dev.addEventListener('change', () => { st.device = dev.value; save(); });
  ch.addEventListener('change', () => { st.channel = +ch.value; save(); });
  mode.addEventListener('change', () => { st.mode = mode.value as Settings['mode']; save(); renderSettings(); });
  vel.addEventListener('change', () => { st.velocity = vel.checked; save(); });
  base.addEventListener('change', () => { st.base = Math.max(0, Math.min(111, +base.value || 36)); save(); renderSettings(); });
  root.addEventListener('change', () => { st.root = Math.max(0, Math.min(127, +root.value || 60)); save(); renderSettings(); });
  $('midi-learn').addEventListener('click', () => {
    learning = !learning;
    $('midi-learn').classList.toggle('on', learning);
    $('midi-learn-hint').textContent = learning ? (st.mode === 'pads' ? 'now hit the key / pad that should be bank 1' : 'now hit the root key') : 'press Learn, then hit a key / pad';
  });

  renderSettings();
  if (st.enabled) void enable(); // re-attach quietly when it was on last time
}
