import { useSyncExternalStore } from 'react';

/** Base class: plain-JS session objects publish immutable snapshots; React reads them via useStore. */
export class Store {
  #listeners = new Set();
  #snap = null;
  #timer = null;

  subscribe = (fn) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  getSnapshot = () => (this.#snap ??= this.snapshot());

  /** Progress events arrive hundreds of times a second; React only needs ~8 fps. */
  notify(immediate = false) {
    if (immediate) {
      clearTimeout(this.#timer);
      return this.#flush();
    }
    if (!this.#timer) this.#timer = setTimeout(() => this.#flush(), 120);
  }
  #flush() {
    this.#timer = null;
    this.#snap = this.snapshot();
    this.#listeners.forEach((f) => f());
  }
  snapshot() {
    return {};
  }
}

export const useStore = (store) => useSyncExternalStore(store.subscribe, store.getSnapshot);
