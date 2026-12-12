import { HEADER_BYTES } from '../transfer/protocol.js';

export const totalChunks = (size, chunkSize) => Math.max(1, Math.ceil(size / chunkSize));

/** Builds [u32 fileNo][u32 chunkIndex][payload] so the receiver can place chunks in any order. */
export async function readFrame(file, fileNo, idx, chunkSize) {
  const start = idx * chunkSize;
  const end = Math.min(start + chunkSize, file.size);
  const buf = await file.slice(start, end).arrayBuffer();
  const frame = new Uint8Array(HEADER_BYTES + buf.byteLength);
  const dv = new DataView(frame.buffer);
  dv.setUint32(0, fileNo);
  dv.setUint32(4, idx);
  frame.set(new Uint8Array(buf), HEADER_BYTES);
  return frame;
}

export function parseFrame(buf) {
  const dv = new DataView(buf);
  return { fileNo: dv.getUint32(0), idx: dv.getUint32(4) };
}
