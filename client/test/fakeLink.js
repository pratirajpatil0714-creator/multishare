import { Emitter } from '../src/utils/emitter.js';

/** In-memory stand-in for PeerLink: same interface, plus the ability to cut the "cable". */
export function createLinkPair({ latencyMs = 0, frameGapMs = 0 } = {}) {
  const a = new FakeLink();
  const b = new FakeLink();
  a.peer = b;
  b.peer = a;
  a.latencyMs = b.latencyMs = latencyMs;
  a.frameGapMs = b.frameGapMs = frameGapMs;
  queueMicrotask(() => {
    a.open = b.open = true;
    a.emit('open');
    b.emit('open');
  });
  return [a, b];
}

class FakeLink extends Emitter {
  open = false;
  buffered = 0;
  sentFrames = 0;
  drainWaiters = [];
  isOpen() {
    return this.open;
  }
  get bufferedAmount() {
    return this.buffered;
  }
  #deliver(evt, payload) {
    const go = () => this.peer.open && this.peer.emit(evt, payload);
    this.latencyMs ? setTimeout(go, this.latencyMs) : queueMicrotask(go);
  }
  sendCtrl(obj) {
    if (!this.open) return;
    this.#deliver('ctrl', JSON.parse(JSON.stringify(obj)));
  }
  sendData(u8) {
    if (!this.open) throw new Error('channel closed');
    this.sentFrames++;
    this.buffered += u8.byteLength;
    if (this.frameGapMs) {
      // model limited bandwidth: frames leave the "wire" one every frameGapMs
      const now = Date.now();
      this.wireFree = Math.max(now, this.wireFree || 0) + this.frameGapMs;
      const delay = this.wireFree - now + this.latencyMs;
      const copy2 = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      setTimeout(() => {
        this.buffered -= copy2.byteLength;
        this.drainWaiters.splice(0).forEach((w) => w());
        this.peer.open && this.peer.emit('data', copy2);
      }, delay);
      return;
    }
    const copy = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    // pretend the network drains the buffer asynchronously
    setTimeout(() => {
      this.buffered -= copy.byteLength;
      this.drainWaiters.splice(0).forEach((w) => w());
    }, 0);
    this.#deliver('data', copy);
  }
  drain(high) {
    if (!this.open) return Promise.reject(new Error('channel closed'));
    if (this.buffered <= high) return Promise.resolve();
    return new Promise((res) => this.drainWaiters.push(res));
  }
  cut() {
    if (!this.open) return;
    this.open = this.peer.open = false;
    this.emit('close', 'cut');
    this.peer.emit('close', 'cut');
  }
  close() {
    this.cut();
  }
}
