import { Bitmap } from '../utils/bitmap.js';
import { Emitter } from '../utils/emitter.js';
import { clamp } from '../utils/format.js';
import { PROTOCOL_VERSION, MIN_WINDOW, MAX_WINDOW, MAX_INFLIGHT, MAX_VERIFY_RETRIES } from './protocol.js';

/**
 * Sender-side engine for ONE receiver. Every receiver has its own queue, back-pressure window,
 * pause state and failure domain, so a slow or dead receiver never blocks the others.
 *
 * It only talks to a "link" (sendCtrl / sendData / drain / on('ctrl'|'open'|'close')), so it runs
 * unchanged over real WebRTC or an in-memory fake.
 */
export class SenderPeer extends Emitter {
  constructor({ receiverId, chunkSize, getFiles, getFrame, limiter, now = () => performance.now() }) {
    super();
    this.receiverId = receiverId;
    this.chunkSize = chunkSize;
    this.getFiles = getFiles; // () => Map<id, fileMeta>
    this.getFrame = getFrame; // (fileMeta, idx) => Promise<Uint8Array>
    this.limiter = limiter;
    this.now = now;
    this.link = null;
    this.gen = 0;
    this.paused = false; // sender paused this receiver
    this.rPaused = false; // receiver paused itself
    this.want = new Map(); // fileId -> per-file transfer state
    this.window = 1024 * 1024; // adaptive send-queue size
    this.speed = 0;
    this.sentBytes = 0;
    this.failed = null;
    this.ready = false; // receiver has answered the manifest with a `want`
    this._wake = null;
    this._lastAck = { t: this.now(), bytes: 0 };
  }

  // ---- link lifecycle -------------------------------------------------------------------
  attach(link) {
    this.detach();
    this.link = link;
    this.failed = null;
    const gen = ++this.gen;
    link.on('ctrl', (m) => this.#onCtrl(m, gen));
    link.on('close', () => gen === this.gen && this.detach());
    const start = () => gen === this.gen && this.#onOpen(gen);
    link.isOpen() ? start() : link.on('open', start);
  }

  detach() {
    this.gen++;
    this.link = null;
    this.ready = false;
    this.speed = 0;
    for (const st of this.want.values()) st.stale = true; // a new link must re-sync from the receiver's `have`
    this.#wake();
    this.emit('change');
  }

  get connected() {
    return !!this.link?.isOpen();
  }

  #onOpen(gen) {
    this.link.sendCtrl({ t: 'hello', v: PROTOCOL_VERSION, chunkSize: this.chunkSize });
    this.link.sendCtrl({ t: 'manifest', files: [...this.getFiles().values()].map(publicMeta), add: false });
    this.#pump(gen).catch((e) => gen === this.gen && this.#fail(e));
    this.#tune(gen);
    this.emit('change');
  }

  #fail(e) {
    if (/closed/i.test(String(e?.message))) return this.detach(); // just a disconnect
    this.failed = String(e?.message || e);
    this.emit('change');
  }

  // ---- incoming control -----------------------------------------------------------------
  #onCtrl(m, gen) {
    if (gen !== this.gen || !m || typeof m !== 'object') return;
    const files = this.getFiles();
    switch (m.t) {
      case 'want': {
        const ids = new Set(Array.isArray(m.ids) ? m.ids : []);
        for (const [id, st] of this.want) if (!ids.has(id)) st.cancelled = true; // receiver unticked it
        for (const id of ids) {
          const f = files.get(id);
          if (!f) continue;
          const have = Bitmap.fromRanges(f.totalChunks, m.have?.[id]);
          const prev = this.want.get(id);
          // mid-transfer `want` updates (e.g. the user ticked another file) must not rewind files already in flight
          if (prev && !prev.stale && !prev.cancelled && !prev.done && !prev.failed) continue;
          this.want.set(id, {
            have,
            cursor: 0,
            sentThis: 0,
            ackBase: have.count,
            acked: have.count,
            sentAll: have.complete,
            done: have.complete || (prev?.done ?? false),
            cancelled: false,
            attempts: prev?.attempts ?? 0,
            failed: false,
          });
        }
        this.ready = true;
        this.#wake();
        break;
      }
      case 'progress': {
        const st = this.want.get(m.id);
        if (!st || !Number.isInteger(m.count)) break;
        st.acked = m.count;
        this.#sampleSpeed();
        this.#wake(); // frees in-flight budget
        break;
      }
      
case 'fileDone': {
  let st = this.want.get(m.id);
  const f = files.get(m.id);
  console.log('[MultiShare] fileDone received:', {
  fileId: m.id,
  success: m.ok,
  fileFound: !!f,
  existingState: !!st,
});

  if (!f) break;

  // Handle completion acknowledgment even when
  // the sender has no previous transfer state.
  if (!st && m.ok) {
    const have = new Bitmap(f.totalChunks);

    for (let i = 0; i < f.totalChunks; i++) {
      have.set(i);
    }

    st = {
      have,
      cursor: f.totalChunks,
      sentThis: 0,
      ackBase: 0,
      acked: f.totalChunks,
      sentAll: true,
      done: true,
      cancelled: false,
      attempts: 0,
      failed: false,
    };

    this.want.set(m.id, st);
  }

  if (!st) break;

  if (m.ok) {
    st.done = true;
    st.cancelled = false;
    st.failed = false;
    st.acked = f.totalChunks;
  } else if (++st.attempts > MAX_VERIFY_RETRIES) {
    st.failed = true;
    this.link?.sendCtrl({
      t: 'cancel',
      id: m.id,
      reason: 'verification failed repeatedly'
    });
  } else {
    Object.assign(st, {
      have: new Bitmap(f.totalChunks),
      cursor: 0,
      sentThis: 0,
      ackBase: 0,
      acked: 0,
      sentAll: false,
      done: false
    });
  }

  break;
}

      case 'pause':
        this.rPaused = true;
        break;
      case 'resume':
        this.rPaused = false;
        this.#wake();
        break;
      case 'cancel': {
        const st = this.want.get(m.id);
        if (st) st.cancelled = true;
        break;
      }
      default:
        return;
    }
    this.emit('change');
  }

  // ---- controls driven by the sender UI -------------------------------------------------------
  setPaused(b) {
    this.paused = b;
    this.link?.sendCtrl({ t: b ? 'pause' : 'resume' });
    this.#wake();
    this.emit('change');
  }
  cancelFile(id) {
    const st = this.want.get(id);
    if (st) st.cancelled = true;
    this.link?.sendCtrl({ t: 'cancel', id });
    this.#wake();
    this.emit('change');
  }
  cancelAll() {
    for (const id of this.want.keys()) this.cancelFile(id);
  }
  fileAdded(f) {
    this.link?.sendCtrl({ t: 'manifest', files: [publicMeta(f)], add: true });
  }
  fileRemoved(id) {
    this.want.delete(id);
    this.link?.sendCtrl({ t: 'fileRemoved', id });
    this.#wake();
    this.emit('change');
  }
  fileHash(id, hash) {
    this.link?.sendCtrl({ t: 'fileHash', id, hash });
  }
  bye(reason) {
    this.link?.sendCtrl({ t: 'bye', reason });
  }

  // ---- send loop ---------------------------------------------------------------------------
  #wake() {
    const w = this._wake;
    this._wake = null;
    w?.();
  }
  #sleep(gen, ms = 1000) {
    return new Promise((res) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        res();
      }
      this._wake = done;
    }).then(() => gen);
  }

  #nextJob() {
    const files = this.getFiles();
    for (const [id, f] of files) {
      const st = this.want.get(id);
      if (st && !st.stale && !st.done && !st.cancelled && !st.failed && !st.sentAll) return { f, st };
    }
    return null;
  }

  async #pump(gen) {
    const link = this.link;
    while (gen === this.gen) {
      const job = this.#nextJob();
      if (!job || this.paused || this.rPaused) {
        await this.#sleep(gen);
        continue;
      }
      const { f, st } = job;
      while (gen === this.gen && st.cursor < f.totalChunks && !st.cancelled && !this.paused && !this.rPaused) {
        if (st.have.has(st.cursor)) {
          st.cursor++;
          continue;
        }
        // end-to-end flow control: don't run more than MAX_INFLIGHT ahead of what the receiver has stored
        if ((st.sentThis - (st.acked - st.ackBase)) * this.chunkSize >= MAX_INFLIGHT) {
          await this.#sleep(gen, 250);
          continue;
        }
        const idx = st.cursor;
        const len = Math.min(this.chunkSize, f.size - idx * this.chunkSize);
        await this.limiter?.take(this.receiverId, len);
        let frame;
        try {
          frame = await this.getFrame(f, idx);
        } catch (e) {
          st.failed = true;
          this.failed = `Could not read "${f.name}" (${e?.message || e}). Was the file moved or changed?`;
          this.link?.sendCtrl({ t: 'cancel', id: f.id, reason: 'sender could not read file' });
          this.emit('change');
          break;
        }
        if (gen !== this.gen) return;
        await link.drain(this.window);
        if (gen !== this.gen) return;
        link.sendData(frame);
        st.cursor++;
        st.sentThis++;
        this.sentBytes += len;
      }
      if (gen === this.gen && st.cursor >= f.totalChunks) st.sentAll = true;
    }
  }

  // ---- speed + adaptive window ---------------------------------------------------------------
  #ackedBytes() {
    const files = this.getFiles();
    let b = 0;
    for (const [id, st] of this.want) {
      const f = files.get(id);
      if (f) b += Math.min(f.size, (st.acked - st.ackBase) * this.chunkSize);
    }
    return b;
  }
  #sampleSpeed() {
    const t = this.now();
    const dt = (t - this._lastAck.t) / 1000;
    if (dt < 0.4) return;
    const bytes = this.#ackedBytes();
    const inst = Math.max(0, (bytes - this._lastAck.bytes) / dt);
    this.speed = this.speed ? this.speed * 0.6 + inst * 0.4 : inst;
    this._lastAck = { t, bytes };
  }
  #tune(gen) {
    // Send-queue ≈ half a second of observed throughput: slow receivers queue little (bounded memory),
    // fast receivers get a deep enough pipe to stay saturated.
    const id = setInterval(() => {
      if (gen !== this.gen) return clearInterval(id);
      const idle = !this.#nextJob() || this.paused || this.rPaused;
      if (idle && this.speed) this.speed *= 0.5;
      const target = clamp(this.speed * 0.5, MIN_WINDOW, MAX_WINDOW);
      this.window = Math.round(this.window * 0.7 + target * 0.3);
      this.emit('change');
    }, 500);
    id.unref?.();
  }

  // ---- UI snapshot -----------------------------------------------------------------------------
  snapshot() {
    const files = this.getFiles();
    let total = 0;
    let done = 0;
    let wanted = 0;
    let finished = 0;
    const perFile = {};
    for (const [id, st] of this.want) {
      const f = files.get(id);
      if (!f) continue;
      const bytes = Math.min(f.size, st.acked * this.chunkSize);
      const state = st.failed ? 'failed' : st.cancelled ? 'cancelled' : st.done ? 'done' : this.#isActive(st) ? 'sending' : 'queued';
      perFile[id] = { state, bytes, size: f.size };
      if (st.cancelled) continue;
      wanted++;
      total += f.size;
      done += st.done ? f.size : bytes;
      if (st.done) finished++;
    }
    const remaining = total - done;
    return {
      receiverId: this.receiverId,
      connected: this.connected,
      ready: this.ready,
      paused: this.paused,
      receiverPaused: this.rPaused,
      failed: this.failed,
      wanted,
      finished,
      bytesTotal: total,
      bytesDone: done,
      progress: total ? done / total : 0,
      speed: this.speed,
      eta: this.speed > 1 ? remaining / this.speed : Infinity,
      window: this.window,
      perFile,
    };
  }
  #isActive(st) {
    return !st.sentAll || st.acked < st.have.n;
  }
}

export function publicMeta(f) {
  return {
    id: f.id,
    no: f.no,
    name: f.name,
    size: f.size,
    type: f.type,
    relPath: f.relPath || '',
    totalChunks: f.totalChunks,
    resumeKey: f.resumeKey,
    hash: f.hash || null,
  };
}
