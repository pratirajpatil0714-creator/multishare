import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/**
 * Streaming SHA-256 of a Blob/File. Incremental, so multi-GB files never sit in memory.
 * Yields to the event loop between reads so the UI and transfers stay responsive.
 */
export async function hashBlob(blob, { onProgress, signal } = {}) {
  const h = sha256.create();
  const reader = blob.stream().getReader();
  let done = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const { done: end, value } = await reader.read();
      if (end) break;
      h.update(value);
      done += value.byteLength;
      onProgress?.(done / (blob.size || 1));
    }
  } finally {
    reader.releaseLock?.();
  }
  return bytesToHex(h.digest());
}

export const hashString = (s) => bytesToHex(sha256(new TextEncoder().encode(s)));
