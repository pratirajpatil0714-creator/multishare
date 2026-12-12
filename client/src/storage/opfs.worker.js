// Random-access writer on the Origin Private File System.
// createSyncAccessHandle is only available in workers, but it works in Chrome, Firefox and Safari,
// and it lets us write chunk N at byte N*chunkSize in any order, which is what resume needs.
const handles = new Map();
let dirP;
const dir = () =>
  (dirP ??= navigator.storage.getDirectory().then((r) => r.getDirectoryHandle('multishare', { create: true })));

const reply = (id, extra) => id && self.postMessage({ id, ...extra });

self.onmessage = async (e) => {
  const { id, op, key } = e.data;
  try {
    if (op === 'open') {
      const d = await dir();
      const fh = await d.getFileHandle(key, { create: true });
      handles.set(key, await fh.createSyncAccessHandle());
      reply(id, { ok: true });
    } else if (op === 'write') {
      const h = handles.get(key);
      if (!h) throw new Error('not open');
      h.write(new Uint8Array(e.data.buf, e.data.start), { at: e.data.at });
      reply(id, { ok: true }); // only requested every Nth write, to pace the sender
    } else if (op === 'flush') {
      handles.get(key)?.flush();
      reply(id, { ok: true });
    } else if (op === 'close') {
      const h = handles.get(key);
      if (h) {
        h.flush();
        h.close();
        handles.delete(key);
      }
      reply(id, { ok: true });
    } else if (op === 'delete') {
      const h = handles.get(key);
      if (h) {
        h.close();
        handles.delete(key);
      }
      await (await dir()).removeEntry(key).catch(() => {});
      reply(id, { ok: true });
    } else if (op === 'probe') {
      await dir();
      reply(id, { ok: true });
    }
  } catch (err) {
    if (id) reply(id, { error: String(err?.message || err) });
    else self.postMessage({ fatal: true, key, error: String(err?.message || err) });
  }
};
