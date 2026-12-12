import { meta } from './meta.js';

/**
 * Receiver-side chunk storage with two interchangeable backends:
 *   opfs: writes straight to disk through a worker, so multi-GB files stay out of RAM.
 *   idb:  IndexedDB fallback for browsers/contexts without OPFS (e.g. plain-http dev on a LAN IP).
 * Both give random-access writes, which is what makes resume possible.
 */
let worker;
let rpcId = 0;
const pending = new Map();
const fatalHandlers = new Set();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./opfs.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const { id, error, fatal } = e.data;
      if (fatal) return fatalHandlers.forEach((fn) => fn(e.data));
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      error ? p.rej(new Error(error)) : p.res(e.data);
    };
    worker.onerror = () => {
      for (const p of pending.values()) p.rej(new Error('worker crashed'));
      pending.clear();
      worker = null;
    };
  }
  return worker;
}
const rpc = (msg, transfer = []) =>
  new Promise((res, rej) => {
    const id = ++rpcId;
    pending.set(id, { res, rej });
    getWorker().postMessage({ id, ...msg }, transfer);
  });

let opfsOk;
export async function opfsAvailable() {
  if (opfsOk !== undefined) return opfsOk;
  try {
    if (typeof Worker === 'undefined' || !globalThis.isSecureContext || !navigator.storage?.getDirectory) return (opfsOk = false);
    await rpc({ op: 'probe' });
    opfsOk = true;
  } catch {
    opfsOk = false;
  }
  return opfsOk;
}

const PACE = 16; // ask the backend to confirm every Nth write -> natural back-pressure

class OpfsStore {
  backend = 'opfs';
  constructor(key, chunkSize) {
    this.key = key;
    this.chunkSize = chunkSize;
    this.n = 0;
    this.isOpen = false;
    this.onFatal = null;
    this._f = (d) => d.key === this.key && this.onFatal?.(new Error(d.error));
    fatalHandlers.add(this._f);
  }
  async open() {
    await rpc({ op: 'open', key: this.key });
    this.isOpen = true;
  }
  write(idx, buf, start) {
    const msg = { op: 'write', key: this.key, buf, start, at: idx * this.chunkSize };
    if (++this.n % PACE === 0) return rpc(msg, [buf]);
    getWorker().postMessage(msg, [buf]);
  }
  async flush() {
    if (this.isOpen) await rpc({ op: 'flush', key: this.key });
  }
  async closeHandle() {
    if (this.isOpen) {
      await rpc({ op: 'close', key: this.key });
      this.isOpen = false;
    }
  }
  /** File backed by disk. The handle must be closed first. */
  async getFile() {
    await this.closeHandle();
    const root = await navigator.storage.getDirectory();
    const d = await root.getDirectoryHandle('multishare', { create: true });
    return (await d.getFileHandle(this.key)).getFile();
  }
  async discard() {
    fatalHandlers.delete(this._f);
    this.isOpen = false;
    await rpc({ op: 'delete', key: this.key }).catch(() => {});
  }
  dispose() {
    fatalHandlers.delete(this._f);
  }
}

class IdbStore {
  backend = 'idb';
  constructor(key, type) {
    this.key = key;
    this.type = type;
    this.batch = [];
    this.cached = null;
  }
  async open() {}
  write(idx, buf, start) {
    this.batch.push([idx, start ? buf.slice(start) : buf]);
    if (this.batch.length >= PACE) return this.flush();
  }
  async flush() {
    if (!this.batch.length) return;
    const items = this.batch;
    this.batch = [];
    await meta.putChunks(this.key, items);
  }
  async closeHandle() {
    await this.flush();
  }
  /** Re-assembles the file. Grouped so the browser can spill partial Blobs to disk. */
  async getFile() {
    if (this.cached) return this.cached;
    await this.flush();
    let acc = new Blob([], { type: this.type });
    let group = [];
    let bytes = 0;
    await meta.eachChunk(this.key, (data) => {
      group.push(data);
      bytes += data.byteLength;
      if (bytes >= 32 * 1024 * 1024) {
        acc = new Blob([acc, ...group], { type: this.type });
        group = [];
        bytes = 0;
      }
    });
    acc = new Blob([acc, ...group], { type: this.type });
    return (this.cached = acc);
  }
  async discard() {
    this.batch = [];
    this.cached = null;
    await meta.delChunks(this.key);
  }
  dispose() {}
}

/**
 * @param {{key:string,type?:string,chunkSize:number,backend?:'opfs'|'idb', hadData?:boolean}} o
 *  `backend` pins the backend a partially-received file was stored with (needed to resume it).
 */
export async function openChunkStore({ key, type = '', chunkSize, backend }) {
  const useOpfs = backend ? backend === 'opfs' : await opfsAvailable();
  if (useOpfs) {
    try {
      const s = new OpfsStore(key, chunkSize);
      await s.open();
      return s;
    } catch (e) {
      if (backend === 'opfs') throw e; // can't silently switch backends for existing data
    }
  }
  const s = new IdbStore(key, type);
  await s.open();
  return s;
}

/** Re-attach to a finished file that was kept for the user to save. */
export async function openFinishedFile(rec) {
  const s = rec.backend === 'opfs' ? new OpfsStore(rec.key, rec.chunkSize) : new IdbStore(rec.key, rec.type);
  return s;
}

export async function removeStored(rec) {
  const s = await openFinishedFile(rec);
  await s.discard();
  await meta.del(rec.key);
}

export async function storageEstimate() {
  try {
    const e = await navigator.storage.estimate();
    return { quota: e.quota ?? Infinity, usage: e.usage ?? 0 };
  } catch {
    return { quota: Infinity, usage: 0 };
  }
}
