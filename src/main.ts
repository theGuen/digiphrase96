import './style.css';
import { BANKS, MAX_VOICES, RESAMPLE_RATES, bankBytes, bankFrames } from './types';
import { canUndo, capacityBytes, checkpoint, clearAutosave, deserialize, freeBytes, freeSeconds32k, getAutosave, notify, onChange, project, putAutosave, requestPersistence, resetProject, serialize, undo, usedBytes } from './store';
import { getContext, isPlaying, playhead, refreshVoices, release, reversePlaying, setVolume, stopAll, stopBank, trigger, voicesInUse } from './engine';
import { FullError, copyBank, discard, download, erase, exportWav, importFile, putSample, reverseData } from './ops';
import { renderSequence } from './render';
import { resample, CHARACTERS, getCharacter, setCharacter, Character } from './dsp';
import { Recorder, Take } from './recorder';
import { WaveEditor } from './waveform';
import { buildParams } from './params';
import { helpHtml } from './help';
import * as seq from './seq';
import { initMidi } from './midi';
import { initFx } from './fxui';
import { confirmBox } from './dialog';
import { SEQ_TRACKS } from './types';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let sel = 0;

// ---- status line ---------------------------------------------------------
function say(msg: string, warn = false): void {
  const el = $('status');
  el.textContent = msg;
  el.classList.toggle('warn', warn);
}
const fail = (e: unknown) => say(e instanceof FullError ? e.message : `Error: ${(e as Error).message ?? e}`, true);

// ---- pads ----------------------------------------------------------------
const KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyZ', 'KeyX', 'KeyC', 'KeyV'];
const KEYLABEL = KEYS.map((k) => k.replace('Digit', '').replace('Key', ''));
const padEls: HTMLElement[] = [];

const armed = { hold: false, stop: false, reverse: false, erase: false };
const keyMods = { hold: false, stop: false, reverse: false, erase: false };
const mods = () => ({
  hold: armed.hold || keyMods.hold, stop: armed.stop || keyMods.stop,
  reverse: armed.reverse || keyMods.reverse, erase: armed.erase || keyMods.erase,
});

function buildPads(): void {
  const root = $('pads');
  for (let i = 0; i < BANKS; i++) {
    const el = document.createElement('div');
    el.className = 'pad';
    el.innerHTML = `<span class="n">${i + 1}</span><span class="k">${KEYLABEL[i]}</span><span class="nm"></span><span class="led"></span><span class="tag"></span>`;
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); el.setPointerCapture(e.pointerId); pressPad(i); });
    const up = () => releasePad(i);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    // iOS still double-tap / pinch zooms the page when pads are hit quickly or with two fingers, despite
    // touch-action: none. Cancelling the touch events stops that; the pointer events above still fire.
    el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
    el.addEventListener('touchend', (e) => e.preventDefault(), { passive: false });
    el.addEventListener('dragover', (e) => { e.preventDefault(); el.classList.add('drop'); });
    el.addEventListener('dragleave', () => el.classList.remove('drop'));
    el.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); el.classList.remove('drop'); void openFiles(e.dataTransfer?.files, i); });
    root.append(el);
    padEls.push(el);
  }
}

const pressed = new Set<number>();
function pressPad(i: number, vel = 1): void {
  if (pressed.has(i)) return;
  pressed.add(i);
  selectBank(i);
  const m = mods();
  if (m.erase) { erase(i); armed.erase = false; syncMods(); say(`Bank ${i + 1} erased (Undo brings it back).`); return; }
  if (m.stop) { seq.record({ k: 'stop', b: i }); stopBank(i); armed.stop = false; syncMods(); return; }
  if (!project.banks[i]) { say(`Bank ${i + 1} is empty – open the Record tab or drop an audio file on the pad.`); return; }
  seq.record({ k: 'down', b: i, hold: m.hold, rev: m.reverse });
  if (!trigger(i, { hold: m.hold, reverse: m.reverse, vel })) say('All voices are busy with higher-priority sounds.', true);
}
function releasePad(i: number): void {
  if (!pressed.delete(i)) return;
  seq.record({ k: 'up', b: i });
  release(i);
}

function selectBank(i: number): void {
  if (i === sel) return;
  sel = i;
  wave.setBank(i);
  refreshAll();
}

function renderPads(): void {
  project.banks.forEach((b, i) => {
    const el = padEls[i];
    el.classList.toggle('has', !!b);
    el.classList.toggle('sel', i === sel);
    (el.querySelector('.nm') as HTMLElement).textContent = b?.name ?? '';
    (el.querySelector('.tag') as HTMLElement).textContent = !b ? '' : b.loopMode === 'on' || b.loopMode === 'hold' ? '∞' : b.loopMode === 'oneshot' ? '•' : '';
  });
}

// ---- modifiers -----------------------------------------------------------
function syncMods(): void {
  document.querySelectorAll<HTMLElement>('.mod').forEach((b) => b.classList.toggle('on', armed[b.dataset.mod as keyof typeof armed]));
}
document.querySelectorAll<HTMLElement>('.mod').forEach((b) =>
  b.addEventListener('click', () => {
    const k = b.dataset.mod as keyof typeof armed;
    // REVERSE while something is playing turns the playback around from where it is; otherwise it arms the next pad
    if (k === 'reverse' && !armed.reverse && voicesInUse() > 0) {
      if (reversePlaying()) seq.record({ k: 'flip', b: -1 });
      return;
    }
    armed[k] = !armed[k];
    syncMods();
  }));
function allStop(): void {
  seq.record({ k: 'allstop', b: 0 });
  stopAll();
}
$('allstop').addEventListener('click', allStop);

const MODKEY: Record<string, keyof typeof keyMods> = { Shift: 'hold', Control: 'stop', Alt: 'reverse', Backspace: 'erase', Delete: 'erase' };
/** The bank name field is typable. Number boxes, selects and sliders keep focus for the arrow keys but swallow everything else, so pad keys are ignored (not typed) until you click elsewhere. */
const isText = (t: EventTarget | null) => t instanceof HTMLInputElement && t.type === 'text' || t instanceof HTMLTextAreaElement;
const isControl = (t: EventTarget | null) => t instanceof HTMLInputElement && t.type === 'number' || t instanceof HTMLSelectElement || t instanceof HTMLInputElement && t.type === 'range';
const NAV = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Enter', 'Escape', 'PageUp', 'PageDown', 'Home', 'End']);
// clicking anywhere that is not a field (pads, waveform, buttons) hands the keyboard back to the pads
window.addEventListener('pointerdown', (e) => {
  const a = document.activeElement;
  if ((isText(a) || isControl(a)) && a !== e.target) (a as HTMLElement).blur();
}, true);

// Safari's own pinch gesture: never zoom the whole UI (the waveform handles its pinch through pointer events).
for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, (e) => e.preventDefault());

// A finger going down is not a "user gesture" for the browser (only lifting it is), so audio started by the very
// first pad touch stays silent until release. Start the audio engine on the first gesture anywhere instead, so
// that every later touch sounds on the way down.
{
  const GESTURES = ['pointerup', 'touchend', 'mousedown', 'keydown', 'click'];
  const unlock = () => {
    const c = getContext(); // creates the context and resumes it
    if (c.state === 'running') GESTURES.forEach((t) => window.removeEventListener(t, unlock, true));
    else void c.resume().then(() => GESTURES.forEach((t) => window.removeEventListener(t, unlock, true)), () => {});
  };
  GESTURES.forEach((t) => window.addEventListener(t, unlock, true));
}

window.addEventListener('keydown', (e) => {
  if (isText(e.target)) return;
  if (isControl(e.target)) {
    // the focused control keeps focus but never receives typed characters; pad keys are ignored
    if (!NAV.has(e.key) && !e.metaKey && !e.ctrlKey) e.preventDefault();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.code === 'KeyZ') { e.preventDefault(); doUndo(); return; }
  const mk = MODKEY[e.key];
  if (mk) { keyMods[mk] = true; if (e.key === 'Backspace') e.preventDefault(); return; }
  if (e.code === 'Space') { e.preventDefault(); allStop(); return; }
  if (e.repeat || e.metaKey) return;
  const i = KEYS.indexOf(e.code);
  if (i >= 0) { e.preventDefault(); pressPad(i); }
});
window.addEventListener('keyup', (e) => {
  const mk = MODKEY[e.key];
  if (mk) { keyMods[mk] = false; return; }
  const i = KEYS.indexOf(e.code);
  if (i >= 0) releasePad(i);
});
window.addEventListener('blur', () => {
  Object.keys(keyMods).forEach((k) => { keyMods[k as keyof typeof keyMods] = false; });
  [...pressed].forEach(releasePad);
});

// ---- waveform + params ---------------------------------------------------
const wave = new WaveEditor($('wave') as HTMLCanvasElement);
wave.onEdit = (h, frame) => {
  const b = project.banks[sel];
  if (!b) return;
  checkpoint(`w:${h}:${sel}`);
  const N = bankFrames(b);
  const end = b.start + b.length;
  const f = Math.max(0, Math.min(N, frame));
  if (h === 'start') { b.start = Math.min(f, end - 1); b.length = end - b.start; }
  else if (h === 'end') b.length = Math.max(1, f - b.start);
  else b.loopLength = Math.max(1, Math.min(b.length, end - f));
  notify({ bank: sel });
  refreshVoices(sel);
};
wave.onScroll = (f) => { ($('scroll') as HTMLInputElement).value = String(Math.round(f * 1000)); };
$('scroll').addEventListener('input', (e) => wave.scrollTo(+(e.target as HTMLInputElement).value / 1000));
$('zoomfit').addEventListener('click', () => wave.fit());
$('zoomsel').addEventListener('click', () => wave.zoomToTrim());
{
  const p = $('play');
  p.addEventListener('pointerdown', (e) => { e.preventDefault(); p.setPointerCapture(e.pointerId); pressPad(sel); });
  p.addEventListener('pointerup', () => releasePad(sel));
  p.addEventListener('pointercancel', () => releasePad(sel));
  p.addEventListener('contextmenu', (e) => e.preventDefault());
}

const params = buildParams($('params'), () => sel, () => undefined, say);

// copy-to select
const copyTo = $('a-copyto') as HTMLSelectElement;
copyTo.innerHTML = Array.from({ length: BANKS }, (_, i) => `<option value="${i}">${i + 1}</option>`).join('');
$('a-discard').addEventListener('click', () => { discard(sel); say('Discarded everything outside the trim.'); });
$('a-reverse').addEventListener('click', () => reverseData(sel));
$('a-copy').addEventListener('click', () => { try { copyBank(sel, +copyTo.value); say(`Copied bank ${sel + 1} to ${+copyTo.value + 1}.`); } catch (e) { fail(e); } });
$('a-erase').addEventListener('click', () => erase(sel));
$('a-export').addEventListener('click', () => exportWav(sel));
$('a-import').addEventListener('click', () => ($('file-audio') as HTMLInputElement).click());
($('file-audio') as HTMLInputElement).addEventListener('change', (e) => {
  const t = e.target as HTMLInputElement;
  void importFiles(sel, t.files);
  t.value = '';
});
$('bankname').addEventListener('input', (e) => {
  const b = project.banks[sel];
  if (!b) return;
  checkpoint(`name:${sel}`);
  b.name = (e.target as HTMLInputElement).value;
  notify({ bank: sel });
});

async function importFiles(start: number, files?: FileList | File[] | null): Promise<void> {
  if (!files?.length) return;
  getContext();
  let target = start;
  for (const f of Array.from(files)) {
    if (!f.type.startsWith('audio/') && !/\.(wav|mp3|ogg|flac|m4a|aif+)$/i.test(f.name)) { say(`${f.name} is not an audio file.`, true); continue; }
    try {
      await importFile(target, f);
      say(`Loaded ${f.name} into bank ${target + 1}.`);
      selectBank(target);
      // further files go to the next free banks
      do target++; while (target < BANKS && project.banks[target]);
      if (target >= BANKS) break;
    } catch (e) { fail(e); break; }
  }
}
/** Files handed to the app (drop, or "open with" in the installed app): a .dpp project (or an old .ppd), else audio into banks from `start`. */
async function openFiles(files: FileList | File[] | null | undefined, start = sel): Promise<void> {
  const list = Array.from(files ?? []);
  const ppd = list.find((f) => /\.(dpp|ppd)$/i.test(f.name));
  if (ppd) {
    try { stopAll(); await deserialize(ppd); say(`Loaded ${ppd.name}.`); } catch (err) { fail(err); }
    return;
  }
  await importFiles(start, list);
}
// drop anywhere = open a project, or import audio to the selected bank
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); void openFiles(e.dataTransfer?.files); });

// ---- header: memory, volume, project ------------------------------------
const memSel = $('memsel') as HTMLSelectElement;
memSel.addEventListener('change', () => {
  const mb = +memSel.value as 1 | 4 | 16;
  const prev = project.memoryMB;
  project.memoryMB = mb;
  if (freeBytes() < 0) { project.memoryMB = prev; memSel.value = String(prev); say('Your samples would not fit that memory size.', true); return; }
  notify({});
});
($('vol') as HTMLInputElement).addEventListener('input', (e) => { setVolume(+(e.target as HTMLInputElement).value); scheduleSave(); });

function doUndo(): void {
  const changed = undo();
  changed.forEach((i) => stopBank(i, 0.004));
  refreshVoices();
  say(changed.length || canUndo() ? 'Undone.' : 'Nothing to undo.');
}
$('undo').addEventListener('click', doUndo);
const projName = $('projname') as HTMLInputElement;
projName.addEventListener('change', () => { project.name = projName.value.trim(); notify({ bank: sel }); });
$('save').addEventListener('click', () => {
  project.name = projName.value.trim();
  const file = (project.name || 'digiphrase').replace(/[\\/:*?"<>|]+/g, '_');
  download(serialize(), `${file}.dpp`);
  say(`Saved ${file}.dpp.`);
});
$('load').addEventListener('click', () => ($('file-project') as HTMLInputElement).click());
($('file-project') as HTMLInputElement).addEventListener('change', async (e) => {
  const t = e.target as HTMLInputElement;
  const f = t.files?.[0];
  t.value = '';
  if (!f) return;
  try { stopAll(); await deserialize(f); say(`Loaded ${f.name}.`); } catch (err) { fail(err); }
});
$('newp').addEventListener('click', async () => {
  if (!(await confirmBox('Start a new project? Unsaved samples are lost.', { title: 'New project', ok: 'Yes', cancel: 'No' }))) return;
  stopAll();
  resetProject();
  await clearAutosave().catch(() => undefined);
  notify({ data: true });
  say('New project.');
});
const helpDlg = $('helpdlg') as HTMLDialogElement;
$('help').addEventListener('click', () => {
  helpDlg.innerHTML = helpHtml();
  helpDlg.querySelector('#helpclose')!.addEventListener('click', () => helpDlg.close());
  helpDlg.showModal();
});

const fxui = initFx($('tab-fx'), () => sel, say, fail);

// ---- tabs ----------------------------------------------------------------
document.querySelectorAll<HTMLElement>('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll<HTMLElement>('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    ['edit', 'rec', 'fx', 'seq', 'midi'].forEach((t) => { $('tab-' + t).hidden = b.dataset.tab !== t; });
    wave.invalidate();
  }));

// ---- recording -----------------------------------------------------------
const rec = new Recorder();
const recSrc = $('rec-src') as HTMLSelectElement;
const recRate = $('rec-rate') as HTMLSelectElement;
const recCanvas = $('rec-wave') as HTMLCanvasElement;
const recPeaks: [number, number][] = [];
let clipUntil = 0;
let recLevel = 0;

function fillRates(): void {
  const native = getContext().sampleRate;
  const keep = recRate.value;
  recRate.innerHTML = `<option value="0">Native (${(native / 1000).toFixed(1)} kHz)</option>` +
    RESAMPLE_RATES.map((r) => `<option value="${r}">${r / 1000} kHz</option>`).join('');
  recRate.value = keep || '0';
}
fillRates();

const recChar = document.createElement('label');
recChar.innerHTML = 'Character <select id="rec-char"></select>';
recRate.parentElement!.after(recChar);
const recCharSel = recChar.querySelector('select')!;
recCharSel.innerHTML = CHARACTERS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
recCharSel.value = getCharacter();
recCharSel.addEventListener('mousedown', () => { recCharSel.value = getCharacter(); });
recCharSel.addEventListener('change', () => { setCharacter(recCharSel.value as Character); params.refresh(); });

function trigText(): void {
  const t = +($('rec-trig') as HTMLInputElement).value;
  $('rec-trigtext').textContent = t === 0 ? 'start immediately' : t >= 100 ? 'manual: press REC again to start' : `start at ${(-60 + 0.6 * t).toFixed(0)} dB`;
}
$('rec-trig').addEventListener('input', trigText);
trigText();

async function openInput(deviceId?: string): Promise<void> {
  try {
    getContext();
    await rec.open(deviceId);
    const devs = await rec.devices();
    recSrc.innerHTML = devs.map((d, i) => `<option value="${d.deviceId}">${d.label || 'Input ' + (i + 1)}</option>`).join('');
    if (deviceId) recSrc.value = deviceId;
    fillRates();
    ($('rec-go') as HTMLButtonElement).disabled = false;
    ($('rec-open') as HTMLButtonElement).textContent = 'Reopen input';
    say('Input ready.');
    $('rec-hint').textContent = 'Input processing (echo cancel, noise suppression, auto gain) is off, so you get the raw signal.';
  } catch (e) { fail(e); }
}
$('rec-open').addEventListener('click', () => void openInput(recSrc.value || undefined));
recSrc.addEventListener('change', () => void openInput(recSrc.value));
$('rec-gain').addEventListener('input', (e) => rec.setGain(+(e.target as HTMLInputElement).value / 100));
$('rec-mon').addEventListener('change', (e) => rec.setMonitor((e.target as HTMLInputElement).checked));

function maxFramesFor(rate: number, stereo: boolean): number {
  const b = project.banks[sel];
  const bytes = freeBytes() + (b ? bankBytes(b) : 0);
  return Math.max(0, Math.floor(bytes / ((stereo ? 2 : 1) * 2)) * (rec.rate / rate));
}
function recParams() {
  const rate = +recRate.value || rec.rate;
  const stereo = ($('rec-stereo') as HTMLInputElement).checked;
  return { rate, stereo, trigger: +($('rec-trig') as HTMLInputElement).value };
}

$('rec-go').addEventListener('click', () => {
  if (rec.state === 'idle') {
    const p = recParams();
    const max = maxFramesFor(p.rate, p.stereo);
    if (max < rec.rate * 0.05) { say('FULL – no free memory. Erase a bank first.', true); return; }
    recPeaks.length = 0;
    rec.arm({ trigger: p.trigger, stereo: p.stereo, maxFrames: max });
  } else if (rec.state === 'armed') rec.startNow();
  else if (rec.state === 'recording') finishTake(rec.stop());
});
$('rec-stop').addEventListener('click', () => finishTake(rec.stop()));
rec.onFull = () => finishTake(rec.pendingFull, 'Memory full – recording stopped.');
rec.onState = (s) => {
  ($('rec-go') as HTMLButtonElement).disabled = s === 'closed';
  ($('rec-stop') as HTMLButtonElement).disabled = s !== 'recording' && s !== 'armed';
  $('rec-go').textContent = s === 'armed' ? '● START NOW' : s === 'recording' ? '● RECORDING' : '● REC';
  $('rec-status').textContent = s === 'armed' ? `armed – waiting for signal → bank ${sel + 1}` : s === 'recording' ? `recording → bank ${sel + 1}` : '';
};
rec.onBlock = (peak, lo, hi, frames) => {
  recLevel = peak;
  if (peak >= 0.99) clipUntil = performance.now() + 1200;
  if (rec.state === 'recording') {
    recPeaks.push([lo, hi]);
    $('rec-time').textContent = `${(frames / rec.rate).toFixed(1)} s`;
  }
};

function finishTake(take: Take | null, msg?: string): void {
  if (!take) return;
  const { rate } = recParams();
  const chs = take.chs.map((c) => resample(c, take.rate, rate));
  try {
    const i = sel;
    putSample(i, `rec ${String(Date.now()).slice(-4)}`, chs, rate);
    say(msg ?? `Recorded ${(chs[0].length / rate).toFixed(1)} s into bank ${i + 1}.`, !!msg);
    wave.setBank(i);
  } catch (e) { fail(e); }
}

function drawRec(): void {
  const dpr = window.devicePixelRatio || 1;
  const w = recCanvas.clientWidth, h = recCanvas.clientHeight;
  if (!w) return;
  if (recCanvas.width !== Math.round(w * dpr)) { recCanvas.width = Math.round(w * dpr); recCanvas.height = Math.round(h * dpr); }
  const g = recCanvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#07090b';
  g.fillRect(0, 0, w, h);
  g.fillStyle = '#ff4d4d';
  const n = recPeaks.length;
  for (let x = 0; x < w; x++) {
    const a = Math.floor((x * n) / w), b = Math.max(a + 1, Math.floor(((x + 1) * n) / w));
    let lo = 1, hi = -1;
    for (let i = a; i < b && i < n; i++) { lo = Math.min(lo, recPeaks[i][0]); hi = Math.max(hi, recPeaks[i][1]); }
    if (lo > hi) continue;
    g.fillRect(x, h / 2 - hi * (h / 2 - 2), 1, Math.max(1, (hi - lo) * (h / 2 - 2)));
  }
}

// ---- MIDI in ---------------------------------------------------------------
const keyBank = new Map<number, number>(); // MIDI note -> bank it started
const midiRoot = () => Number(JSON.parse(localStorage.getItem('digiphrase-midi') ?? '{}').root ?? 60);
initMidi({
  pad: (i, down, vel) => (down ? pressPad(i, vel) : releasePad(i)),
  mod: (m, down) => { keyMods[m] = down; },
  allStop,
  key: (note, down, vel) => {
    if (!down) { const b = keyBank.get(note); if (b !== undefined) { release(b, note); keyBank.delete(note); } return; }
    if (!project.banks[sel]) { say(`Bank ${sel + 1} is empty – select a bank with a sample for keys mode.`); return; }
    const m = mods();
    if (trigger(sel, { hold: m.hold, reverse: m.reverse, semis: note - midiRoot(), vel, note })) keyBank.set(note, sel);
  },
}, say);

// ---- sequencer -----------------------------------------------------------
let seqSel = 0;
const trackRows: HTMLElement[] = [];
function buildSeq(): void {
  const root = $('seq-tracks');
  for (let t = 0; t < SEQ_TRACKS; t++) {
    const row = document.createElement('div');
    row.className = 'track';
    row.innerHTML = `<label class="tn"><input type="radio" name="seqtrack" ${t === 0 ? 'checked' : ''} /> Track ${t + 1}</label>
      <span class="info"></span>
      <label><input type="checkbox" class="mute" /> Mute</label>
      <button class="erase">Erase track</button>
      <label>Clear bank <select>${Array.from({ length: BANKS }, (_, i) => `<option value="${i}">${i + 1}</option>`).join('')}</select></label>
      <button class="clearbank">Clear</button>`;
    row.querySelector('input[type=radio]')!.addEventListener('change', () => { seqSel = t; renderSeq(); });
    row.querySelector('.mute')!.addEventListener('change', (e) => seq.setMute(t, (e.target as HTMLInputElement).checked));
    row.querySelector('.erase')!.addEventListener('click', () => seq.eraseTrack(t));
    row.querySelector('.clearbank')!.addEventListener('click', () => seq.eraseBankInTrack(t, +(row.querySelector('select') as HTMLSelectElement).value));
    root.append(row);
    trackRows.push(row);
  }
}
function renderSeq(): void {
  project.seq.forEach((tr, i) => {
    const row = trackRows[i];
    row.classList.toggle('sel', i === seqSel);
    row.querySelector('.info')!.textContent = tr.ev.length ? `${tr.ev.length} events · ${tr.len.toFixed(1)} s` : 'empty';
    (row.querySelector('.mute') as HTMLInputElement).checked = tr.mute;
  });
  const endEl = $('seq-end') as HTMLInputElement;
  if (document.activeElement !== endEl) endEl.value = project.seqEnd === null ? '' : String(project.seqEnd);
  const s = seq.seqState();
  $('seq-rec').classList.toggle('on', s === 'armed' || s === 'recording');
  $('seq-rec').textContent = s === 'recording' ? '● RECORDING' : s === 'armed' ? '● ARMED' : '● REC';
  $('seq-status').textContent = s === 'armed' ? `track ${seqSel + 1} armed – press a pad or PLAY to start` : s === 'recording' ? `recording track ${seqSel + 1} – STOP to finish` : s === 'playing' ? 'playing' : `${seq.eventCount()} / 30000 events`;
}
seq.onSeqState(renderSeq);
$('seq-rec').addEventListener('click', () => {
  const s = seq.seqState();
  if (s === 'recording') seq.stop([...pressed]);
  else if (s === 'armed') seq.cancelArm();
  else { getContext(); seq.arm(seqSel); }
});
$('seq-play').addEventListener('click', () => { getContext(); seq.play(($('seq-solo') as HTMLInputElement).checked ? seqSel : undefined); });
$('seq-stop').addEventListener('click', () => { seq.stop([...pressed]); if (seq.lastRecordFull()) say('Sequence memory full.', true); });
$('seq-loop').addEventListener('change', (e) => seq.setLoop((e.target as HTMLInputElement).checked));
buildSeq();
seq.setHeldProvider(() => [...pressed]);
const seqEnd = $('seq-end') as HTMLInputElement;
seqEnd.addEventListener('change', () => seq.setEnd(seqEnd.value === '' ? null : parseFloat(seqEnd.value)));
$('seq-endhere').addEventListener('click', () => { const p = seq.seqPosition(); if (p !== null) seq.setEnd(p); else say('Press END HERE while the sequence is playing or recording.'); });
$('seq-render').addEventListener('click', async () => {
  const btn = $('seq-render') as HTMLButtonElement;
  btn.disabled = true;
  say('Rendering…');
  try {
    const r = await renderSequence();
    if (!r) { say('Nothing to render – no events on unmuted tracks.', true); return; }
    const base = (project.name || 'digiphrase').replace(/[\\/:*?"<>|]+/g, '_');
    download(r.blob, `${base}_render.wav`);
    say(`Rendered ${r.seconds.toFixed(1)} s to ${base}_render.wav${r.peak > 1 ? ' (level reduced to avoid clipping)' : ''}.`);
  } catch (e) { fail(e); } finally { btn.disabled = false; }
});
$('seq-endauto').addEventListener('click', () => seq.setEnd(null));

const seqCanvas = $('seq-canvas') as HTMLCanvasElement;
let seqScale = 1;
let endDrag = false;
const canvasSecs = (e: PointerEvent) => Math.max(0.01, ((e.clientX - seqCanvas.getBoundingClientRect().left) / seqCanvas.clientWidth) * seqScale);
seqCanvas.addEventListener('pointerdown', (e) => {
  const x = e.clientX - seqCanvas.getBoundingClientRect().left;
  if (Math.abs(x - (seq.seqLength() / seqScale) * seqCanvas.clientWidth) > (e.pointerType === 'touch' ? 22 : 8)) return;
  endDrag = true;
  seqCanvas.setPointerCapture(e.pointerId);
});
seqCanvas.addEventListener('pointermove', (e) => {
  const x = e.clientX - seqCanvas.getBoundingClientRect().left;
  seqCanvas.style.cursor = endDrag || Math.abs(x - (seq.seqLength() / seqScale) * seqCanvas.clientWidth) <= 8 ? 'ew-resize' : '';
  if (endDrag) seq.setEnd(canvasSecs(e));
});
seqCanvas.addEventListener('pointerup', () => { endDrag = false; });
seqCanvas.addEventListener('pointercancel', () => { endDrag = false; });
seqCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
function drawSeq(): void {
  const dpr = window.devicePixelRatio || 1;
  const w = seqCanvas.clientWidth, h = seqCanvas.clientHeight;
  if (!w) return;
  if (seqCanvas.width !== Math.round(w * dpr)) { seqCanvas.width = Math.round(w * dpr); seqCanvas.height = Math.round(h * dpr); }
  const g = seqCanvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#07090b';
  g.fillRect(0, 0, w, h);
  const pos = seq.seqPosition();
  const len = endDrag ? seqScale : Math.max(seq.contentLength(), seq.seqLength(), pos ?? 0, 1) * 1.08;
  const lane = h / SEQ_TRACKS;
  project.seq.forEach((tr, t) => {
    g.fillStyle = t === seqSel ? '#161d25' : '#0d1217';
    g.fillRect(0, t * lane + 1, w, lane - 2);
    g.globalAlpha = tr.mute ? 0.3 : 1;
    // note bars: press -> release, coloured by bank
    const open = new Map<number, number>();
    for (const e of tr.ev) {
      if (e.k === 'down') open.set(e.b, e.t);
      else if (e.k === 'up' && open.has(e.b)) {
        const a = open.get(e.b)!;
        g.fillStyle = `hsl(${(e.b * 47) % 360} 80% 60%)`;
        g.fillRect((a / len) * w, t * lane + 6, Math.max(2, ((e.t - a) / len) * w), lane - 12);
        open.delete(e.b);
      } else if (e.k === 'flip') {
        g.fillStyle = '#4aa8ff';
        g.fillRect((e.t / len) * w, t * lane + 3, 1, lane - 6);
      } else if (e.k === 'stop' || e.k === 'allstop') {
        g.fillStyle = '#ff4d4d';
        g.fillRect((e.t / len) * w, t * lane + 3, 1, lane - 6);
      }
    }
    g.globalAlpha = 1;
    g.fillStyle = '#8893a0';
    g.font = '10px system-ui';
    g.fillText(String(t + 1), 4, t * lane + 12);
  });
  seqScale = len;
  const endX = (seq.seqLength() / len) * w;
  g.fillStyle = 'rgba(0,0,0,.55)';
  g.fillRect(endX, 0, w - endX, h);
  g.fillStyle = '#ffa030';
  g.fillRect(endX - 1, 0, 2, h);
  g.font = 'bold 10px system-ui';
  g.fillText('END', Math.min(endX + 4, w - 26), h - 4);
  if (pos !== null) {
    g.fillStyle = '#fff';
    g.fillRect((Math.min(pos, len) / len) * w, 0, 1, h);
    $('seq-time').textContent = `${pos.toFixed(1)} s`;
  }
}

// ---- autosave ------------------------------------------------------------
let saveTimer = 0;
function scheduleSave(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void putAutosave(serialize()).catch(() => undefined), 1500);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(saveTimer); void putAutosave(serialize()).catch(() => undefined); } });

// ---- refresh -------------------------------------------------------------
function renderMemory(): void {
  const cap = capacityBytes(), used = usedBytes();
  const f = $('memfill');
  f.style.width = `${Math.min(100, (used / cap) * 100)}%`;
  f.className = used / cap > 0.97 ? 'full' : used / cap > 0.8 ? 'hot' : '';
  $('memtext').textContent = `${freeSeconds32k().toFixed(1)} s free (32 kHz mono)`;
}
function renderBankHead(): void {
  const b = project.banks[sel];
  $('wintitle').textContent = `${project.name || project.banks[sel]?.name || 'Bank ' + (sel + 1)} — DigiPhrase '96`;
  if (document.activeElement !== projName) projName.value = project.name;
  const name = $('bankname') as HTMLInputElement;
  if (document.activeElement !== name) name.value = b?.name ?? '';
  name.disabled = !b;
  name.title = b
    ? `Bank ${sel + 1}: ${(b.rate / 1000).toFixed(b.rate % 1000 ? 3 : 0).replace(/\.?0+$/, '')} kHz · ${b.data.length === 2 ? 'stereo' : 'mono'} · ${(bankFrames(b) / b.rate).toFixed(2)} s · ${(bankBytes(b) / 1024).toFixed(0)} KB`
    : `Bank ${sel + 1} (empty)`;
  ['play', 'a-discard', 'a-reverse', 'a-copy', 'a-export', 'a-erase', 'zoomfit', 'zoomsel'].forEach((id) => { ($(id) as HTMLButtonElement).disabled = !b; });
}
function refreshAll(): void {
  renderPads();
  renderMemory();
  renderBankHead();
  params.refresh();
  renderSeq();
  fxui.refresh();
  ($('undo') as HTMLButtonElement).disabled = !canUndo();
  memSel.value = String(project.memoryMB);
  ($('vol') as HTMLInputElement).value = String(project.volume);
  wave.invalidate();
}

onChange((c) => {
  if (c.data) wave.fit(); // sample data changed: show all of it
  refreshAll();
  scheduleSave();
});

// animation: pad lights, voice counter, playhead, input meter
function frame(): void {
  padEls.forEach((el, i) => el.classList.toggle('playing', isPlaying(i)));
  $('voices').textContent = `${voicesInUse()} / ${MAX_VOICES}`;
  wave.draw(playhead(sel));
  if (!$('tab-seq').hidden) drawSeq();
  if (!$('tab-rec').hidden) {
    const db = recLevel > 0 ? 20 * Math.log10(recLevel) : -90;
    ($('rec-meter') as HTMLElement).style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    $('rec-clip').classList.toggle('on', performance.now() < clipUntil);
    recLevel *= 0.85;
    drawRec();
  }
  requestAnimationFrame(frame);
}

// ---- start ---------------------------------------------------------------
buildPads();
refreshAll();
requestAnimationFrame(frame);
void requestPersistence();
const restored = (async () => {
  try {
    const saved = await getAutosave();
    if (saved) { await deserialize(saved); say('Restored your last session.'); }
  } catch { /* nothing to restore */ }
  setVolume(project.volume);
})();

// ---- "Open with DigiPhrase '96" (installed app: .dpp / audio files handed over by the OS) ----
interface LaunchParams { files: { getFile(): Promise<File> }[] }
const launchQueue = (window as unknown as { launchQueue?: { setConsumer(cb: (p: LaunchParams) => void): void } }).launchQueue;
launchQueue?.setConsumer(async (params) => {
  if (!params.files.length) return;
  const files = await Promise.all(params.files.map((h) => h.getFile()));
  await restored; // let the autosave restore finish first, or it would replace what was just opened
  await openFiles(files);
});

// ---- PWA: offline cache (production builds only) --------------------------
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  });
}
