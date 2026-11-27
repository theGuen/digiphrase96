import { Bank, BANKS, BYTES_PER_SEC_32K_MONO, MEMORY_SECONDS, Project, SEQ_TRACKS, SeqTrack, bankBytes } from './types';

export const project: Project = newProject();

function newProject(): Project {
  return { name: '', banks: Array<Bank | null>(BANKS).fill(null), seq: emptySeq(), seqEnd: null, masterTempo: 0, volume: 80, memoryMB: 16 };
}

export function emptySeq(): SeqTrack[] {
  return Array.from({ length: SEQ_TRACKS }, () => ({ ev: [], len: 0, mute: false }));
}

// ---- change notification -------------------------------------------------
export interface Change {
  bank?: number; // which bank changed (undefined = everything)
  data?: boolean; // sample data / trim changed (waveform + buffers)
}
const listeners: ((c: Change) => void)[] = [];
export const onChange = (fn: (c: Change) => void) => listeners.push(fn);
export const notify = (c: Change = {}) => listeners.forEach((fn) => fn(c));

// ---- memory --------------------------------------------------------------
export const capacityBytes = () => MEMORY_SECONDS[project.memoryMB] * BYTES_PER_SEC_32K_MONO;
export const usedBytes = () => project.banks.reduce((s, b) => s + (b ? bankBytes(b) : 0), 0);
export const freeBytes = () => capacityBytes() - usedBytes();
/** Free time in seconds as the original shows it: 32 kHz mono. */
export const freeSeconds32k = () => Math.max(0, freeBytes()) / BYTES_PER_SEC_32K_MONO;
/** Can `bytes` be stored in `bank` (replacing what is there)? */
export function fits(bytes: number, bank: number): boolean {
  const b = project.banks[bank];
  return freeBytes() + (b ? bankBytes(b) : 0) >= bytes;
}

// ---- undo ----------------------------------------------------------------
interface Snap { banks: (Bank | null)[]; seq: SeqTrack[]; masterTempo: number }
const stack: Snap[] = [];
let lastKey = '';
let lastTime = 0;

const snapshot = (): Snap => ({ banks: project.banks.map((b) => (b ? { ...b } : null)), seq: project.seq.map((t) => ({ ...t })), masterTempo: project.masterTempo });

/** Call BEFORE a mutation. Same `key` within 800 ms collapses into one undo step (slider drags, typing). */
export function checkpoint(key = ''): void {
  const now = performance.now();
  if (key && key === lastKey && now - lastTime < 800) { lastTime = now; return; }
  lastKey = key;
  lastTime = now;
  stack.push(snapshot());
  if (stack.length > 40) stack.shift();
}
export const canUndo = () => stack.length > 0;

/** Returns banks whose sample data was replaced by the undo. */
export function undo(): number[] {
  const s = stack.pop();
  if (!s) return [];
  lastKey = '';
  const changed: number[] = [];
  s.banks.forEach((b, i) => {
    if (project.banks[i]?.data !== b?.data) changed.push(i);
  });
  project.banks = s.banks;
  project.seq = s.seq;
  project.masterTempo = s.masterTempo;
  notify({ data: true });
  return changed;
}

export function resetProject(): void {
  Object.assign(project, newProject());
  stack.length = 0;
}

// ---- project file (.dpp, old .ppd files still load) -------------------------------------------------
// "DPP1" | u32 headerLength | header JSON | int16 PCM, planar per bank
const MAGIC = 'DPP1';
const OLD_MAGIC = 'PPD1'; // files saved as PhrasePad

export function serialize(): Blob {
  const parts: BlobPart[] = [];
  const banks = project.banks.map((b) => {
    if (!b) return null;
    const { data, ...meta } = b;
    const pcm = new Int16Array(data.length * data[0].length);
    data.forEach((ch, c) => {
      for (let i = 0; i < ch.length; i++) pcm[c * ch.length + i] = Math.max(-32767, Math.min(32767, Math.round(ch[i] * 32767)));
    });
    parts.push(pcm);
    return { ...meta, channels: data.length, frames: data[0].length };
  });
  const header = new TextEncoder().encode(JSON.stringify({ v: 1, name: project.name, volume: project.volume, masterTempo: project.masterTempo, memoryMB: project.memoryMB, seq: project.seq, seqEnd: project.seqEnd, banks }));
  const pre = new ArrayBuffer(8);
  new Uint8Array(pre).set(new TextEncoder().encode(MAGIC));
  new DataView(pre).setUint32(4, header.length, true);
  return new Blob([pre, header, ...parts], { type: 'application/octet-stream' });
}

export async function deserialize(file: Blob & { name?: string }): Promise<void> {
  const buf = await file.arrayBuffer();
  const view = new DataView(buf);
  if (new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== MAGIC && new TextDecoder().decode(new Uint8Array(buf, 0, 4)) !== OLD_MAGIC) throw new Error("Not a DigiPhrase '96 project file.");
  const hl = view.getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
  let off = 8 + hl;
  const banks: (Bank | null)[] = [];
  for (const m of h.banks as (null | (Omit<Bank, 'data'> & { channels: number; frames: number }))[]) {
    if (!m) { banks.push(null); continue; }
    const { channels, frames, ...rest } = m;
    const pcm = new Int16Array(buf.slice(off, off + channels * frames * 2));
    off += channels * frames * 2;
    const data: Float32Array[] = [];
    for (let c = 0; c < channels; c++) {
      const ch = new Float32Array(frames);
      for (let i = 0; i < frames; i++) ch[i] = pcm[c * frames + i] / 32767;
      data.push(ch);
    }
    banks.push({ ...rest, data });
  }
  while (banks.length < BANKS) banks.push(null);
  resetProject();
  project.banks = banks.slice(0, BANKS);
  if (Array.isArray(h.seq) && h.seq.length === SEQ_TRACKS) project.seq = h.seq;
  project.name = typeof h.name === 'string' && h.name ? h.name : (file.name ?? '').replace(/\.(dpp|ppd)$/i, '');
  project.seqEnd = typeof h.seqEnd === 'number' && h.seqEnd > 0 ? h.seqEnd : null;
  project.volume = h.volume ?? 80;
  project.masterTempo = h.masterTempo ?? 0;
  project.memoryMB = h.memoryMB ?? 16;
  notify({ data: true });
}

// ---- autosave in IndexedDB -----------------------------------------------
const DB = 'digiphrase';
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kv<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  try {
    return await new Promise<T>((res, rej) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => res(req.result);
      tx.onerror = tx.onabort = () => rej(tx.error);
    });
  } finally { db.close(); }
}
export const putAutosave = (b: Blob) => kv('readwrite', (s) => s.put(b, 'current'));
export const getAutosave = () => kv<Blob | undefined>('readonly', (s) => s.get('current'));
export const clearAutosave = () => kv('readwrite', (s) => s.delete('current'));

export async function requestPersistence(): Promise<void> {
  try { await navigator.storage?.persist?.(); } catch { /* best effort */ }
}
