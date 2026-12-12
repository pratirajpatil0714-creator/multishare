import { describe, it, expect } from 'vitest';
import { Bitmap } from '../src/utils/bitmap.js';
import { SenderPeer } from '../src/transfer/senderPeer.js';
import { ReceiverEngine } from '../src/transfer/receiverEngine.js';
import { meta } from '../src/storage/meta.js';
import { openChunkStore, openFinishedFile } from '../src/storage/chunkStore.js';
import { hashBlob, hashString } from '../src/utils/hashFile.js';
import { readFrame } from '../src/utils/chunkFile.js';
import { totalChunks } from '../src/utils/chunkFile.js';
import { RateLimiter } from '../src/utils/rateLimiter.js';
import { createLinkPair } from './fakeLink.js';
import { sleep } from '../src/utils/format.js';

const CHUNK = 16 * 1024;

function makeBlob(size, seed = 1) {
  const u = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    u[i] = x >>> 24;
  }
  return new Blob([u]);
}

async function makeFile(no, name, size, seed) {
  const file = makeBlob(size, seed);
  return {
    id: `file-${no}-${name}`,
    no,
    name,
    size,
    type: 'application/octet-stream',
    relPath: '',
    file,
    totalChunks: totalChunks(size, CHUNK),
    resumeKey: hashString(`${name}|${size}|1`),
    hash: await hashBlob(file),
  };
}

function setupSender(files, extra = {}) {
  const map = new Map(files.map((f) => [f.id, f]));
  const peer = new SenderPeer({
    receiverId: 'rcv-1',
    chunkSize: CHUNK,
    getFiles: () => map,
    getFrame: (f, idx) => readFrame(f.file, f.no, idx, CHUNK),
    limiter: new RateLimiter(),
    ...extra,
  });
  return { peer, map };
}

const newEngine = (link, tabId) =>
  new ReceiverEngine({ link, tabId, meta, openStore: openChunkStore, reopenStore: openFinishedFile, hashBlob, tickMs: 20 });

async function until(fn, ms = 15000) {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout waiting for condition');
    await sleep(10);
  }
}
const same = async (a, b) => Buffer.compare(Buffer.from(await a.arrayBuffer()), Buffer.from(await b.arrayBuffer())) === 0;

describe('Bitmap', () => {
  it('tracks, counts and round-trips ranges', () => {
    const b = new Bitmap(100);
    [0, 1, 2, 10, 99].forEach((i) => b.set(i));
    expect(b.count).toBe(5);
    expect(b.toRanges()).toEqual([[0, 3], [10, 1], [99, 1]]);
    const c = Bitmap.fromRanges(100, b.toRanges());
    expect(c.count).toBe(5);
    expect(c.has(10)).toBe(true);
    expect(new Bitmap(100, b.bits).count).toBe(5);
  });
});

describe('hashing', () => {
  it('streaming SHA-256 matches the known vector', async () => {
    expect(await hashBlob(new Blob(['abc']))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('end to end over a fake link', () => {
  it('transfers multiple files (incl. empty and odd sized) and verifies hashes', async () => {
    const files = [await makeFile(0, 'a.bin', CHUNK * 5 + 123, 1), await makeFile(1, 'empty.txt', 0, 2), await makeFile(2, 'b.bin', CHUNK, 3)];
    const { peer } = setupSender(files);
    const [sl, rl] = createLinkPair();
    const rx = newEngine(rl, 'tab-e2e');
    peer.attach(sl);
    await until(() => files.every((f) => rx.files.get(f.id)?.state === 'done'));
    for (const f of files) {
      expect(await same(await rx.getFile(f.id), f.file)).toBe(true);
    }
    await until(() => peer.snapshot().finished === 3);
    expect(peer.snapshot().progress).toBe(1);
    rx.close();
  });

  it('only retransmits missing chunks after a disconnect (resume)', async () => {
    const f = await makeFile(0, 'big.bin', CHUNK * 200, 7);
    const { peer } = setupSender([f]);
    const [sl, rl] = createLinkPair({ frameGapMs: 2 }); // a link slow enough to be cut mid-transfer
    const rx = newEngine(rl, 'tab-resume');
    peer.attach(sl);

    await until(() => (rx.files.get(f.id)?.bits.count ?? 0) > 40);
    sl.cut(); // network drops mid-transfer
    await sleep(80); // let the periodic persist run
    const heldBefore = rx.files.get(f.id).bits.count;
    expect(heldBefore).toBeGreaterThan(0);
    expect(heldBefore).toBeLessThan(200);
    rx.close();

    // receiver "reloads": brand-new engine, state comes back from IndexedDB + disk store
    const [sl2, rl2] = createLinkPair();
    const rx2 = newEngine(rl2, 'tab-resume');
    const seen = [];
    const o2 = sl2.sendData.bind(sl2);
    sl2.sendData = (u) => {
      seen.push(new DataView(u.buffer, u.byteOffset).getUint32(4));
      o2(u);
    };
    peer.attach(sl2);
    await until(() => rx2.files.get(f.id)?.state === 'done');

    const persistedAtResume = rx2.files.get(f.id);
    // nothing the receiver already held may be sent again (no duplicates, and nothing below the resume point)
    expect(new Set(seen).size).toBe(seen.length);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(heldBefore);
    expect(persistedAtResume.resumable).toBe(true);
    // second link sent at most what was missing (plus the small amount persisted-late), far less than the whole file
    expect(sl2.sentFrames).toBeLessThanOrEqual(200 - heldBefore + 1);
    expect(await same(await rx2.getFile(f.id), f.file)).toBe(true);
    rx2.close();
  });

  it('survives the SENDER restarting: re-adding the same files resumes by fingerprint', async () => {
    const f = await makeFile(0, 'again.bin', CHUNK * 120, 9);
    const first = setupSender([f]);
    const [sl, rl] = createLinkPair({ frameGapMs: 2 });
    const rx = newEngine(rl, 'tab-sender-restart');
    first.peer.attach(sl);
    await until(() => (rx.files.get(f.id)?.bits.count ?? 0) > 30);
    sl.cut();
    await sleep(80);

    // sender comes back with NEW ids/numbers for the very same file
    const f2 = { ...f, id: 'brand-new-id', no: 5 };
    const second = setupSender([f2]);
    const [sl2, rl2] = createLinkPair();
    rx.link = rl2;
    const rx2 = newEngine(rl2, 'tab-sender-restart');
    second.peer.attach(sl2);
    await until(() => rx2.files.get('brand-new-id')?.state === 'done');
    expect(sl2.sentFrames).toBeLessThan(120);
    expect(await same(await rx2.getFile('brand-new-id'), f.file)).toBe(true);
    rx.close();
    rx2.close();
  });

  it('detects corruption via SHA-256 and re-downloads', async () => {
    const f = await makeFile(0, 'corrupt.bin', CHUNK * 6, 11);
    const { peer } = setupSender([f]);
    const [sl, rl] = createLinkPair();
    // flip a byte in the first data frame to simulate corruption in transit
    let flipped = false;
    const origSend = sl.sendData.bind(sl);
    sl.sendData = (u8) => {
      if (!flipped && sl.sentFrames === 1) {
        u8[20] ^= 0xff;
        flipped = true;
      }
      origSend(u8);
    };
    const rx = newEngine(rl, 'tab-corrupt');
    peer.attach(sl);
    await until(() => rx.files.get(f.id)?.state === 'done');
    expect(flipped).toBe(true);
    expect(sl.sentFrames).toBeGreaterThan(6); // had to resend
    expect(await same(await rx.getFile(f.id), f.file)).toBe(true);
    rx.close();
  });

  it('receiver can untick a file and the sender never sends it', async () => {
    const files = [await makeFile(0, 'want.bin', CHUNK * 3, 4), await makeFile(1, 'skip.bin', CHUNK * 3, 5)];
    const { peer } = setupSender(files);
    const [sl, rl] = createLinkPair();
    const rx = new ReceiverEngine({ link: rl, tabId: 'tab-skip', meta, openStore: openChunkStore, reopenStore: openFinishedFile, hashBlob, autoStart: false, tickMs: 20 });
    peer.attach(sl);
    await until(() => rx.files.size === 2);
    rx.setWant(files[0].id, true);
    await until(() => rx.files.get(files[0].id).state === 'done');
    expect(rx.files.get(files[1].id).state).toBe('available');
    expect(sl.sentFrames).toBe(3);
    rx.close();
  });

  it("one receiver's slow link does not stall another receiver", async () => {
    const f = await makeFile(0, 'shared.bin', CHUNK * 60, 13);
    const map = new Map([[f.id, f]]);
    const mk = (id) =>
      new SenderPeer({ receiverId: id, chunkSize: CHUNK, getFiles: () => map, getFrame: (x, i) => readFrame(x.file, x.no, i, CHUNK), limiter: new RateLimiter() });
    const p1 = mk('fast');
    const p2 = mk('slow');
    const [s1, r1] = createLinkPair();
    const [s2, r2] = createLinkPair({ latencyMs: 40 });
    const rx1 = newEngine(r1, 'tab-fast');
    const rx2 = newEngine(r2, 'tab-slow');
    p1.attach(s1);
    p2.attach(s2);
    await until(() => rx1.files.get(f.id)?.state === 'done');
    expect(rx2.files.get(f.id)?.state).not.toBe('done'); // fast one finished first
    await until(() => rx2.files.get(f.id)?.state === 'done');
    rx1.close();
    rx2.close();
  });
});
