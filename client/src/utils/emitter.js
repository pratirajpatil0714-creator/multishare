/** Minimal typed-ish event emitter. Handler errors never break the emitter. */
export class Emitter {
  #h = new Map();
  on(evt, fn) {
    if (!this.#h.has(evt)) this.#h.set(evt, new Set());
    this.#h.get(evt).add(fn);
    return () => this.off(evt, fn);
  }
  off(evt, fn) {
    this.#h.get(evt)?.delete(fn);
  }
  emit(evt, ...args) {
    this.#h.get(evt)?.forEach((fn) => {
      try {
        fn(...args);
      } catch (e) {
        console.error(`[emitter:${evt}]`, e);
      }
    });
  }
  removeAll() {
    this.#h.clear();
  }
}
