/** Fixed-size bitset used to track which chunks of a file have been received. */
export class Bitmap {
  constructor(n, bytes) {
    this.n = n;
    this.bits = bytes && bytes.length === ((n + 7) >> 3) ? Uint8Array.from(bytes) : new Uint8Array((n + 7) >> 3);
    this._count = 0;
    for (let i = 0; i < n; i++) if (this.has(i)) this._count++;
  }
  has(i) {
    return (this.bits[i >> 3] & (1 << (i & 7))) !== 0;
  }
  /** @returns true if the bit was newly set */
  set(i) {
    if (i < 0 || i >= this.n || this.has(i)) return false;
    this.bits[i >> 3] |= 1 << (i & 7);
    this._count++;
    return true;
  }
  get count() {
    return this._count;
  }
  get complete() {
    return this._count === this.n;
  }
  clear() {
    this.bits.fill(0);
    this._count = 0;
  }
  /** Runs of set bits as [start, length] pairs. Compact enough to send over the control channel. */
  toRanges() {
    const out = [];
    let i = 0;
    while (i < this.n) {
      if (!this.has(i)) {
        i++;
        continue;
      }
      const s = i;
      while (i < this.n && this.has(i)) i++;
      out.push([s, i - s]);
    }
    return out;
  }
  static fromRanges(n, ranges = []) {
    const b = new Bitmap(n);
    for (const r of ranges) {
      if (!Array.isArray(r)) continue;
      const [s, len] = r;
      if (!Number.isInteger(s) || !Number.isInteger(len)) continue;
      for (let i = Math.max(0, s); i < Math.min(n, s + len); i++) b.set(i);
    }
    return b;
  }
}
