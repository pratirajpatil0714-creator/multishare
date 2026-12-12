/**
 * Tiny promise wrapper over IndexedDB.
 *  - transfers: resumable-transfer records (which chunks we already hold)
 *  - chunks:    chunk bytes, only used by the IndexedDB fallback backend
 */
const DB_NAME = 'multishare';
let dbP;

function open() {
  if (!dbP) {
    dbP = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('transfers')) db.createObjectStore('transfers', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['k', 'i'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbP;
}

const wrap = (req) =>
  new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
const txDone = (tx) =>
  new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error || new Error('tx aborted'));
  });

export const meta = {
  async get(key) {
    const db = await open();
    return wrap(db.transaction('transfers').objectStore('transfers').get(key));
  },
  async put(rec) {
    const db = await open();
    const tx = db.transaction('transfers', 'readwrite');
    tx.objectStore('transfers').put({ ...rec, updatedAt: Date.now() });
    return txDone(tx);
  },
  async del(key) {
    const db = await open();
    const tx = db.transaction('transfers', 'readwrite');
    tx.objectStore('transfers').delete(key);
    return txDone(tx);
  },
  async list() {
    const db = await open();
    return wrap(db.transaction('transfers').objectStore('transfers').getAll());
  },
  async putChunks(k, items) {
    const db = await open();
    const tx = db.transaction('chunks', 'readwrite');
    const st = tx.objectStore('chunks');
    for (const [i, data] of items) st.put({ k, i, data });
    return txDone(tx);
  },
  /** Streams chunk values (in index order) to cb in batches. */
  async eachChunk(k, cb) {
    const db = await open();
    const store = db.transaction('chunks').objectStore('chunks');
    await new Promise((res, rej) => {
      const req = store.openCursor(IDBKeyRange.bound([k, 0], [k, Number.MAX_SAFE_INTEGER]));
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return res();
        cb(cur.value.data);
        cur.continue();
      };
      req.onerror = () => rej(req.error);
    });
  },
  async delChunks(k) {
    const db = await open();
    const tx = db.transaction('chunks', 'readwrite');
    tx.objectStore('chunks').delete(IDBKeyRange.bound([k, 0], [k, Number.MAX_SAFE_INTEGER]));
    return txDone(tx);
  },
};
