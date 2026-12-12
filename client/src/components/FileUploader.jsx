import { useRef, useState } from 'react';
import { detectCapabilities } from '../services/device.js';

/** Recursively reads a dropped folder so its structure (relative paths) is preserved. */
async function readEntry(entry, path = '') {
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    file._relPath = path + entry.name;
    return [file];
  }
  const reader = entry.createReader();
  const out = [];
  for (;;) {
    const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const e of batch) out.push(...(await readEntry(e, `${path}${entry.name}/`)));
  }
  return out;
}

export default function FileUploader({ onFiles, compact = false }) {
  const [over, setOver] = useState(false);
  const fileRef = useRef(null);
  const dirRef = useRef(null);
  const caps = detectCapabilities();

  async function onDrop(e) {
    e.preventDefault();
    setOver(false);
    const items = [...(e.dataTransfer.items || [])];
    if (items.length && items[0].webkitGetAsEntry) {
      const entries = items.map((i) => i.webkitGetAsEntry()).filter(Boolean);
      const lists = await Promise.all(entries.map((en) => readEntry(en)));
      return onFiles(lists.flat());
    }
    onFiles([...e.dataTransfer.files]);
  }

  return (
    <div
      className={`drop${over ? ' drop-over' : ''}${compact ? ' drop-compact' : ''}`}
      onDragOver={(e) => (e.preventDefault(), setOver(true))}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      <p className="drop-title">{compact ? 'Add more files' : 'Drop files or folders here'}</p>
      {!compact && <p className="muted">Any type, any size. Nothing is uploaded to a server.</p>}
      <div className="row center">
        <button type="button" className="btn btn-primary" onClick={() => fileRef.current.click()}>
          Choose files
        </button>
        {caps.folder && (
          <button type="button" className="btn" onClick={() => dirRef.current.click()}>
            Choose folder
          </button>
        )}
      </div>
      <input ref={fileRef} type="file" multiple hidden onChange={(e) => (onFiles([...e.target.files]), (e.target.value = ''))} />
      <input
        ref={dirRef}
        type="file"
        hidden
        // eslint-disable-next-line react/no-unknown-property
        webkitdirectory=""
        onChange={(e) => (onFiles([...e.target.files]), (e.target.value = ''))}
      />
    </div>
  );
}
