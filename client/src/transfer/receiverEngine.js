import { Bitmap } from '../utils/bitmap.js';
import { Emitter } from '../utils/emitter.js';
import { parseFrame } from '../utils/chunkFile.js';
import { HEADER_BYTES } from './protocol.js';

const FINAL = new Set(['done', 'failed', 'cancelled']);

/**
 * Receiver-side engine: tracks which chunks we hold, stores them (disk-backed where possible),
 * persists progress so an interrupted transfer can resume, verifies SHA-256 at the end.
 * Resume handshake: after every (re)connection we tell the sender exactly which chunk ranges we
 * already have (`want.have`), and it transmits only the missing ones.
 */
export class ReceiverEngine extends Emitter {
  constructor({ link, tabId, meta, openStore, reopenStore, hashBlob, autoStart = true, tickMs = 200 }) {
    super();
    this.link = link;
    this.tabId = tabId;
    this.meta = meta;
    this.openStore = openStore;
    this.reopenStore = reopenStore;
    this.hashBlob = hashBlob;
    this.autoStart = autoStart;
    this.files = new Map(); // id -> file state
    this.byNo = new Map();
    this.chunkSize = 0;
    this.paused = false;
    this.senderPaused = false;
    this.q = Promise.resolve();
    this.closed = false;
    this._persisting = false;
    this._lastPersist = 0;

    link.on('ctrl', (m) => this.#onCtrl(m).catch((e) => this.emit('notice', String(e?.message || e))));
    link.on('data', (b) => this.#onData(b));
    link.on('close', () => this.flushState()); // never lose progress when the connection drops
    this.timer = setInterval(() => this.#tick(), tickMs);
    this.timer.unref?.();
  }

  storeKey = (resumeKey) => `${resumeKey}.${this.tabId}`;
  #changed() {
    this.emit('change');
  }

  /** Carry file state (partial data, finished files not yet saved) over from a previous link's engine. */
  adopt(prevFiles) {
    for (const f of prevFiles.values()) {
      if (f.state === 'receiving') f.state = 'queued';
      f.orphan = true; // until the sender's manifest claims it again
      this.files.set(f.id, f);
      this.byNo.set(f.no, f);
    }
  }

  close({ keepStores = false } = {}) {
    this.closed = true;
    clearInterval(this.timer);
    if (!keepStores) for (const f of this.files.values()) f.store?.dispose?.();
  }

  // ---- control messages ---------------------------------------------------------------------
  async #onCtrl(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'hello':
        if (Number.isInteger(m.chunkSize) && m.chunkSize >= 1024 && m.chunkSize <= 1024 * 1024) this.chunkSize = m.chunkSize;
        break;
      case 'manifest':
        await this.#onManifest(m);
        break;
      case 'fileHash': {
        const f = this.files.get(m.id);
        if (f && typeof m.hash === 'string') {
          f.hash = m.hash;
          if (f.waitHash) {
            f.waitHash = false;
            this.#serial(() => this.#verify(f));
          }
        }
        break;
      }
      case 'fileRemoved': {
        const f = this.files.get(m.id);
        if (f) f.orphan = true;
        break;
      }
      case 'pause':
        this.senderPaused = true;
        break;
      case 'resume':
        this.senderPaused = false;
        break;
      case 'cancel': {
        const f = this.files.get(m.id);
        if (f && !FINAL.has(f.state)) {
          f.state = 'cancelled';
          f.error = m.reason || 'Cancelled by sender';
        }
        break;
      }
      case 'bye':
        this.emit('bye', m.reason);
        break;
      default:
        return;
    }
    this.#changed();
  }

  async #onManifest({ files = [], add }) {
    if (!this.chunkSize) return;
    const prev = [...this.files.values()];
    if (!add) {
      this.files = new Map();
      this.byNo = new Map();
    }
    for (const m of files) {
      if (!m || typeof m.id !== 'string' || !Number.isInteger(m.size) || !Number.isInteger(m.totalChunks)) continue;
      const existing = (add ? [...this.files.values()] : prev).find((o) => o.resumeKey === m.resumeKey);
      let rf;
      if (existing) {
        rf = Object.assign(existing, { id: m.id, no: m.no, orphan: false, hash: m.hash || existing.hash });
      } else {
        rf = await this.#create(m);
      }
      this.files.set(rf.id, rf);
      this.byNo.set(rf.no, rf);
    }
    if (!add) {
      // keep finished files (still savable) and resumable partials that the sender hasn't re-offered yet
      for (const o of prev) {
        if (!this.files.has(o.id) && (o.state === 'done' || o.bits?.count > 0)) {
          o.orphan = true;
          this.files.set(o.id, o);
        }
      }
    }
    this.#sendWant();
    // anything that was already complete (e.g. crash before verification) gets verified now
    for (const f of this.files.values()) {
      if (!f.orphan && f.want && f.bits.complete && !FINAL.has(f.state)) this.#serial(() => this.#complete(f));
    }
  }

  async #create(m) {
    const f = {
      id: m.id,
      no: m.no,
      name: String(m.name || 'file').slice(0, 255),
      size: m.size,
      type: m.type || '',
      relPath: m.relPath || '',
      totalChunks: m.totalChunks,
      resumeKey: m.resumeKey,
      hash: m.hash || null,
      key: this.storeKey(m.resumeKey),
      state: 'available',
      want: false,
      bits: new Bitmap(m.totalChunks),
      bytes: 0,
      speed: 0,
      error: null,
      store: null,
      backend: null,
      file: null,
      resumable: false,
      orphan: false,
      lastAck: -1,
      _spd: { t: performance.now(), b: 0 },
    };
    const rec = await this.meta.get(f.key).catch(() => null);
    if (rec && rec.size === m.size && rec.chunkSize === this.chunkSize && rec.totalChunks === m.totalChunks) {
      f.backend = rec.backend;
      f.hash = f.hash || rec.hash || null;
      if (rec.status === 'done') {
        f.state = 'done';
        f.bits = new Bitmap(m.totalChunks);
        for (let i = 0; i < m.totalChunks; i++) f.bits.set(i);
        f.bytes = m.size;
        f.want = false;
        return f;
      }
      f.bits = new Bitmap(m.totalChunks, rec.bits);
      f.resumable = f.bits.count > 0;
      f.want = rec.wanted ?? this.autoStart;
    } else {
      f.want = this.autoStart;
    }
    f.bytes = Math.min(f.size, f.bits.count * this.chunkSize);
    return f;
  }

  
#sendWant() {
  const ids = [];
  const have = {};

  for (const f of this.files.values()) {
    // Include already-completed files so the sender
    // knows that this receiver has verified them.
    const isDone = f.state === 'done';

    if (f.orphan || (!f.want && !isDone) || (FINAL.has(f.state) && !isDone)) {
      continue;
    }

    if (f.state === 'available') {
      f.state = 'queued';
    }

    ids.push(f.id);
    have[f.id] = f.bits.toRanges();
  }

  this.link.sendCtrl({ t: 'want', ids, have });
  this.#changed();
}


  // ---- user actions -------------------------------------------------------------------------------
  setWant(id, want) {
    const f = this.files.get(id);
    if (!f || f.state === 'done') return;
    f.want = want;
    if (want && (f.state === 'cancelled' || f.state === 'failed')) {
      f.state = 'available';
      f.error = null;
    }
    if (!want && !FINAL.has(f.state)) f.state = 'available';
    this.#sendWant();
    this.#persist(f, true);
  }
  setAll(want) {
    for (const f of this.files.values()) if (f.state !== 'done' && !f.orphan) this.setWant(f.id, want);
  }
  retry(id) {
    this.setWant(id, true);
  }
  setPaused(b) {
    this.paused = b;
    this.link.sendCtrl({ t: b ? 'pause' : 'resume' });
    this.#changed();
  }
  async discard(id) {
    const f = this.files.get(id);
    if (!f) return;
    f.want = false;
    f.state = 'available';
    this.#sendWant();
    await this.#reset(f);
    this.#changed();
  }
  async #reset(f) {
    try {
      if (f.store) await f.store.discard();
      else if (f.backend) await (await this.reopenStore({ key: f.key, backend: f.backend, chunkSize: this.chunkSize, type: f.type })).discard();
    } catch {
      /* nothing to clean */
    }
    await this.meta.del(f.key).catch(() => {});
    Object.assign(f, { store: null, backend: null, file: null, bits: new Bitmap(f.totalChunks), bytes: 0, resumable: false, lastAck: -1 });
  }
  /** Returns a File/Blob for a finished file. */
  async getFile(id) {
    const f = this.files.get(id);
    if (!f || f.state !== 'done') return null;
    if (f.file) return f.file;
    if (!f.store) f.store = await this.reopenStore({ key: f.key, backend: f.backend, chunkSize: this.chunkSize, type: f.type });
    return (f.file = await f.store.getFile());
  }

  // ---- data path ------------------------------------------------------------------------------------
  #serial(fn) {
    this.q = this.q.then(fn).catch((e) => this.emit('notice', String(e?.message || e)));
    return this.q;
  }
  #onData(buf) {
    if (!(buf instanceof ArrayBuffer) || buf.byteLength < HEADER_BYTES) return;
    this.#serial(() => this.#handleData(buf));
  }

  async #handleData(buf) {
    const { fileNo, idx } = parseFrame(buf);
    const f = this.byNo.get(fileNo);
    if (!f || f.orphan || !f.want || FINAL.has(f.state) || f.state === 'verifying' || f.state === 'available') return;
    if (idx >= f.totalChunks || f.bits.has(idx)) return;
    const expected = Math.min(this.chunkSize, f.size - idx * this.chunkSize);
    if (buf.byteLength - HEADER_BYTES !== expected) return; // malformed or stale frame
    try {
      if (!f.store) await this.#ensureStore(f);
      f.state = 'receiving';
      const p = f.store.write(idx, buf, HEADER_BYTES);
      f.bits.set(idx);
      f.bytes += expected;
      if (p) await p;
      if (f.bits.complete) await this.#complete(f);
    } catch (e) {
      this.#failFile(f, `Storage error: ${e?.message || e}. Is the device out of space?`);
    }
  }

  async #ensureStore(f) {
    const args = { key: f.key, type: f.type, chunkSize: this.chunkSize };
    try {
      f.store = await this.openStore({ ...args, backend: f.backend || undefined });
    } catch {
      // the backend that holds our partial data is unavailable: start this file over (hash check protects us)
      f.bits = new Bitmap(f.totalChunks);
      f.bytes = 0;
      f.store = await this.openStore(args);
    }
    f.backend = f.store.backend;
    f.store.onFatal = (e) => this.#failFile(f, `Storage error: ${e.message}`);
  }

  #failFile(f, msg) {
    f.state = 'failed';
    f.error = msg;
    this.link.sendCtrl({ t: 'cancel', id: f.id, reason: msg });
    this.#changed();
  }

  async #complete(f) {
    if (f.state === 'done' || f.verifying) return;
    f.state = 'verifying';
    if (!f.store) await this.#ensureStore(f); // e.g. all chunks were already on disk before a restart
    await f.store.flush();
    f.file = await f.store.getFile();
    if (!f.hash) {
      f.waitHash = true; // sender is still computing the checksum; it will follow with `fileHash`
      return this.#changed();
    }
    await this.#verify(f);
  }

  async #verify(f) {
    if (f.verifying) return;
    f.verifying = true;
    try {
      f.verifyProgress = 0;
      const actual = await this.hashBlob(f.file, { onProgress: (p) => (f.verifyProgress = p) });
      if (actual === f.hash) {
        f.state = 'done';
        f.verified = true;
        await this.meta.put(this.#record(f, 'done'));
        this.link.sendCtrl({ t: 'fileDone', id: f.id, ok: true });
        this.emit('file-done', f.id);
      } else {
        await this.#reset(f);
        f.state = 'queued';
        f.error = 'Checksum mismatch, re-downloading';
        this.link.sendCtrl({ t: 'fileDone', id: f.id, ok: false });
      }
    } finally {
      f.verifying = false;
      this.#changed();
    }
  }

  // ---- persistence + progress ticks ---------------------------------------------------------------------
  #record(f, status = 'partial') {
    return {
      key: f.key,
      resumeKey: f.resumeKey,
      name: f.name,
      size: f.size,
      type: f.type,
      chunkSize: this.chunkSize,
      totalChunks: f.totalChunks,
      bits: new Uint8Array(f.bits.bits),
      backend: f.backend,
      status,
      wanted: f.want,
      hash: f.hash,
    };
  }
  async #persist(f, force = false) {
    if (!f.store && !force) return;
    if (f.state === 'done' || (!f.backend && f.bits.count === 0 && !force)) return;
    const rec = this.#record(f); // snapshot of bits BEFORE flush: it can only under-claim
    try {
      await f.store?.flush();
      if (f.bits.count > 0 || force) await this.meta.put(rec);
    } catch {
      /* best effort */
    }
  }

  /** Persist progress of every in-progress file right now (also called on tab hide / page unload). */
  flushState() {
    return Promise.all([...this.files.values()].filter((f) => f.state === 'receiving' || f.state === 'queued').map((f) => this.#persist(f)));
  }

  #tick() {
    if (this.closed) return;
    const t = performance.now();
    let active = false;
    for (const f of this.files.values()) {
      if (f.state !== 'receiving' && f.state !== 'verifying') continue;
      active = true;
      const c = f.bits.count;
      if (c !== f.lastAck) {
        f.lastAck = c;
        this.link.sendCtrl({ t: 'progress', id: f.id, count: c });
      }
      const dt = (t - f._spd.t) / 1000;
      if (dt >= 0.5) {
        const inst = Math.max(0, (f.bytes - f._spd.b) / dt);
        f.speed = f.speed ? f.speed * 0.6 + inst * 0.4 : inst;
        f._spd = { t, b: f.bytes };
      }
    }
    if (active) this.#changed();
    if (t - this._lastPersist > 1000 && !this._persisting) {
      this._lastPersist = t;
      this._persisting = true;
      Promise.all([...this.files.values()].filter((f) => f.state === 'receiving').map((f) => this.#persist(f))).finally(
        () => (this._persisting = false),
      );
    }
  }

  // ---- UI snapshot ------------------------------------------------------------------------------------------
  snapshot() {
    let total = 0;
    let done = 0;
    let speed = 0;
    const files = [];
    for (const f of this.files.values()) {
      const progress = f.size ? Math.min(1, f.state === 'done' ? 1 : (f.bits.count * this.chunkSize) / f.size) : f.state === 'done' ? 1 : 0;
      files.push({
        id: f.id,
        name: f.name,
        relPath: f.relPath,
        size: f.size,
        type: f.type,
        state: f.state,
        want: f.want,
        progress,
        speed: f.state === 'receiving' ? f.speed : 0,
        resumable: f.resumable && f.state !== 'done',
        error: f.error,
        orphan: f.orphan,
        verified: !!f.verified || (f.state === 'done' && !!f.hash),
        waitingHash: !!f.waitHash,
        verifyProgress: f.verifyProgress || 0,
        backend: f.backend,
      });
      if (f.want && !f.orphan && f.state !== 'cancelled' && f.state !== 'failed') {
        total += f.size;
        done += f.state === 'done' ? f.size : Math.min(f.size, f.bits.count * this.chunkSize);
        if (f.state === 'receiving') speed += f.speed;
      }
    }
    return {
      files,
      bytesTotal: total,
      bytesDone: done,
      progress: total ? done / total : 0,
      speed,
      eta: speed > 1 ? (total - done) / speed : Infinity,
      paused: this.paused,
      senderPaused: this.senderPaused,
      chunkSize: this.chunkSize,
    };
  }
}
