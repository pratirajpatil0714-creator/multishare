import { Zip, ZipPassThrough } from 'fflate';

/**
 * Streams files into a ZIP (stored, no compression: media is already compressed and this is fast).
 * Preserves folder structure via each file's relative path. Partial output is folded into Blobs
 * as it goes so the browser can keep it on disk rather than in JS memory.
 * Note: classic ZIP limits apply (4 GB per entry without ZIP64), so very large files should be saved individually.
 */
export async function zipFiles(entries, onProgress) {
  let acc = new Blob([], { type: 'application/zip' });
  let pending = [];
  let pendingBytes = 0;
  let error = null;
  const fold = () => {
    if (!pending.length) return;
    acc = new Blob([acc, ...pending], { type: 'application/zip' });
    pending = [];
    pendingBytes = 0;
  };
  const zip = new Zip((err, chunk) => {
    if (err) error = err;
    else {
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes > 16 * 1024 * 1024) fold();
    }
  });
  const seen = new Set();
  let n = 0;
  for (const { path, file } of entries) {
    let p = path.replace(/^\/+/, '');
    for (let i = 1; seen.has(p); i++) p = path.replace(/(\.[^./]+)?$/, ` (${i})$1`); // de-duplicate names
    seen.add(p);
    const entry = new ZipPassThrough(p);
    zip.add(entry);
    const reader = file.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (error) throw error;
      if (done) {
        entry.push(new Uint8Array(0), true);
        break;
      }
      entry.push(value);
    }
    onProgress?.(++n / entries.length);
  }
  zip.end();
  if (error) throw error;
  fold();
  return acc;
}
