import { sleep } from './format.js';

/**
 * Optional sender-side upload cap shared by all receivers.
 * The cap is split between active receivers by weight, so a "high priority"
 * receiver gets a bigger slice when the sender's uplink is the bottleneck.
 * rate = 0 means unlimited.
 */
export class RateLimiter {
  constructor() {
    this.rate = 0;
    this.weights = new Map();
    this.buckets = new Map();
  }
  setRate(bytesPerSec) {
    this.rate = Math.max(0, bytesPerSec || 0);
  }
  setWeight(id, w) {
    this.weights.set(id, w);
  }
  remove(id) {
    this.weights.delete(id);
    this.buckets.delete(id);
  }
  async take(id, bytes) {
    if (!this.rate) return;
    let total = 0;
    for (const w of this.weights.values()) total += w;
    const share = this.rate * ((this.weights.get(id) ?? 1) / (total || 1));
    const now = performance.now();
    const b = this.buckets.get(id) || { tokens: 0, last: now };
    b.tokens = Math.min(share * 0.25, b.tokens + ((now - b.last) / 1000) * share);
    b.last = now;
    this.buckets.set(id, b);
    if (b.tokens >= bytes) {
      b.tokens -= bytes;
      return;
    }
    const wait = ((bytes - b.tokens) / share) * 1000;
    b.tokens = 0;
    await sleep(wait);
    b.last = performance.now();
  }
}
