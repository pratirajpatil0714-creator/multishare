import { io } from 'socket.io-client';
import { Store } from './store.js';
import { SERVER_URL, api, senderSessionStore } from './api.js';
import { PeerLink } from './webrtc.js';
import { SenderPeer } from '../transfer/senderPeer.js';
import { RateLimiter } from '../utils/rateLimiter.js';
import { hashBlob, hashString } from '../utils/hashFile.js';
import { readFrame, totalChunks } from '../utils/chunkFile.js';
import { randomId } from '../utils/format.js';
import { holdAwake } from './device.js';
import { DEFAULT_CHUNK } from '../transfer/protocol.js';

const FRAME_CACHE = 48; // a few recent chunks are shared by all receivers so the disk is read once, not N times

export class SenderSession extends Store {
  constructor({ roomId, senderToken, chunkSize = DEFAULT_CHUNK, iceServers, recovered = false }) {
    super();
    this.roomId = roomId;
    this.senderToken = senderToken;
    this.chunkSize = chunkSize;
    this.iceServers = iceServers;
    this.recovered = recovered; // page was reloaded: file handles are gone and must be re-added
    this.files = new Map();
    this.nextNo = 0;
    this.receivers = new Map(); // receiverId -> server-side info
    this.peers = new Map(); // receiverId -> SenderPeer
    this.links = new Map(); // receiverId -> PeerLink
    this.route = new Map(); // receiverId -> { route, rtt }
    this.limiter = new RateLimiter();
    this.uploadLimit = 0;
    this.frames = new Map();
    this.hashQueue = [];
    this.hashing = false;
    this.connection = 'connecting'; // connecting | online | reconnecting | closed
    this.locked = false;
    this.roomInfo = null;
    this.error = null;
    this.closedReason = null;
    this.priority = new Map();
  }

  // ---- lifecycle ---------------------------------------------------------------------------------
  start() {
    const socket = (this.socket = io(SERVER_URL || undefined, { reconnectionDelayMax: 5000 }));
    const join = () =>
      socket.emit('room:join', { roomId: this.roomId, token: this.senderToken, role: 'sender' }, (res) => {
        if (!res?.ok) {
          this.error = res?.error || 'Could not join the room.';
          this.connection = 'closed';
          return this.notify(true);
        }
        this.connection = 'online';
        this.roomInfo = res.room;
        this.locked = res.room.locked;
        for (const r of res.receivers) this.#onReceiver(r);
        this.notify(true);
      });
    socket.on('connect', join);
    socket.on('disconnect', () => {
      this.connection = 'reconnecting';
      this.notify(true);
    });
    socket.on('receiver:request', (r) => this.#onReceiver(r));
    socket.on('receiver:status', (r) => this.#onReceiver(r));
    socket.on('webrtc:reset', ({ from }) => this.#buildLink(from));
    socket.on('webrtc:answer', ({ from, payload }) => this.links.get(from)?.handleAnswer(payload.description).catch(() => {}));
    socket.on('webrtc:ice-candidate', ({ from, payload }) => this.links.get(from)?.addIce(payload.candidate));
    socket.on('room:closed', ({ reason }) => this.#onClosed(reason));
    this.diagTimer = setInterval(() => this.#pollDiagnostics(), 3000);
    window.addEventListener('pagehide', this.#onHide);
  }
  #onHide = () => {
    for (const p of this.peers.values()) p.bye('sender-left');
  };

  #onClosed(reason) {
    this.connection = 'closed';
    this.closedReason = reason;
    this.#teardown();
    senderSessionStore.clear();
    this.notify(true);
  }

  #teardown() {
    clearInterval(this.diagTimer);
    window.removeEventListener('pagehide', this.#onHide);
    for (const l of this.links.values()) l.close();
    this.links.clear();
    holdAwake(false);
  }

  closeRoom() {
    this.socket?.emit('room:close', {}, () => {});
    for (const p of this.peers.values()) p.bye('closed');
    this.#onClosed('closed-by-sender');
    this.socket?.close();
  }
  setLocked(locked) {
    this.socket?.emit('room:lock', { locked }, (r) => {
      if (r?.ok) {
        this.locked = r.locked;
        this.notify(true);
      }
    });
  }

  // ---- receivers ----------------------------------------------------------------------------------------
  #onReceiver(r) {
    const prev = this.receivers.get(r.receiverId);
    this.receivers.set(r.receiverId, r);
    if (r.approval === 'approved') this.#peer(r.receiverId);
    if ((r.approval === 'rejected' || r.approval === 'removed') && prev?.approval !== r.approval) {
      this.links.get(r.receiverId)?.close();
      this.links.delete(r.receiverId);
      this.peers.get(r.receiverId)?.detach();
      this.limiter.remove(r.receiverId);
    }
    this.notify();
  }

  #peer(id) {
    let p = this.peers.get(id);
    if (!p) {
      p = new SenderPeer({
        receiverId: id,
        chunkSize: this.chunkSize,
        getFiles: () => this.files,
        getFrame: (f, i) => this.#frame(f, i),
        limiter: this.limiter,
      });
      p.on('change', () => {
        this.notify();
        this.#updateAwake();
      });
      this.peers.set(id, p);
      this.limiter.setWeight(id, this.priority.get(id) ?? 1);
    }
    return p;
  }

  approve = (id) => this.socket.emit('receiver:approve', { receiverId: id }, () => {});
  reject = (id) => this.socket.emit('receiver:reject', { receiverId: id }, () => {});
  remove = (id) => this.socket.emit('receiver:remove', { receiverId: id }, () => {});
  approveAll = () => [...this.receivers.values()].filter((r) => r.approval === 'pending').forEach((r) => this.approve(r.receiverId));

  pause = (id, b) => this.peers.get(id)?.setPaused(b);
  pauseAll = (b) => this.peers.forEach((p) => p.setPaused(b));
  cancelFile = (rid, fid) => this.peers.get(rid)?.cancelFile(fid);
  cancelReceiver = (rid) => this.peers.get(rid)?.cancelAll();
  setPriority(id, level) {
    const w = { low: 0.5, normal: 1, high: 3 }[level] ?? 1;
    this.priority.set(id, w);
    this.limiter.setWeight(id, w);
    this.notify(true);
  }
  setUploadLimit(mbPerSec) {
    this.uploadLimit = mbPerSec;
    this.limiter.setRate(mbPerSec * 1024 * 1024);
    this.notify(true);
  }

  // ---- WebRTC ------------------------------------------------------------------------------------------------
  #buildLink(receiverId) {
    const info = this.receivers.get(receiverId);
    if (!info || info.approval !== 'approved') return;
    this.links.get(receiverId)?.close();
    const link = new PeerLink({
      iceServers: this.iceServers,
      initiator: true,
      signal: (event, payload) => this.socket.emit(event, { to: receiverId, payload }, () => {}),
    });
    this.links.set(receiverId, link);
    const peer = this.#peer(receiverId);
    link.on('open', () => {
      if (link.maxMessageSize < this.chunkSize + 8) {
        peer.failed = `This browser pair only allows ${link.maxMessageSize}-byte messages. Lower the chunk size.`;
        this.notify(true);
      }
    });
    link.on('state', () => this.notify());
    peer.attach(link);
    link.negotiate().catch(() => {});
  }

  async #pollDiagnostics() {
    for (const [id, link] of this.links) {
      if (link.state !== 'connected') continue;
      const d = await link.diagnostics();
      if (d) this.route.set(id, d);
    }
    this.notify();
  }

  // ---- files ---------------------------------------------------------------------------------------------------------
  addFiles(list) {
    let added = 0;
    for (const file of list) {
      const relPath = file._relPath || file.webkitRelativePath || '';
      const resumeKey = hashString(`${relPath}|${file.name}|${file.size}|${file.lastModified}`);
      if ([...this.files.values()].some((f) => f.resumeKey === resumeKey)) continue; // same file picked twice
      const f = {
        id: randomId(),
        no: this.nextNo++,
        file,
        name: file.name,
        size: file.size,
        type: file.type || '',
        relPath,
        totalChunks: totalChunks(file.size, this.chunkSize),
        resumeKey, // stable fingerprint: lets receivers resume even if this tab is reloaded and the files re-added
        hash: null,
        hashProgress: 0,
      };
      this.files.set(f.id, f);
      this.peers.forEach((p) => p.fileAdded(f));
      this.hashQueue.push(f);
      added++;
    }
    if (added) {
      this.recovered = false;
      this.#runHashQueue();
    }
    this.notify(true);
    return added;
  }

  removeFile(id) {
    this.files.delete(id);
    this.peers.forEach((p) => p.fileRemoved(id));
    this.notify(true);
  }

  async #runHashQueue() {
    if (this.hashing) return;
    this.hashing = true;
    while (this.hashQueue.length) {
      const f = this.hashQueue.shift();
      if (!this.files.has(f.id)) continue;
      try {
        f.hash = await hashBlob(f.file, { onProgress: (p) => ((f.hashProgress = p), this.notify()) });
        f.hashProgress = 1;
        this.peers.forEach((p) => p.fileHash(f.id, f.hash));
      } catch {
        f.hashError = true; // file unreadable: receivers will be told when sending fails
      }
      this.notify();
    }
    this.hashing = false;
  }

  #frame(f, idx) {
    const key = `${f.no}:${idx}`;
    let p = this.frames.get(key);
    if (p) return p;
    p = readFrame(f.file, f.no, idx, this.chunkSize);
    p.catch(() => this.frames.delete(key));
    this.frames.set(key, p);
    if (this.frames.size > FRAME_CACHE) this.frames.delete(this.frames.keys().next().value);
    return p;
  }

  // ---- derived state -------------------------------------------------------------------------------------------------
  get active() {
    for (const p of this.peers.values()) {
      const s = p.snapshot();
      if (s.connected && s.wanted > s.finished && !s.paused && !s.receiverPaused) return true;
    }
    return false;
  }
  #updateAwake() {
    holdAwake(this.active);
  }

  statusOf(info, snap) {
    if (info.approval === 'pending') return 'Pending approval';
    if (info.approval === 'rejected') return 'Rejected';
    if (info.approval === 'removed') return 'Removed';
    if (!snap || !snap.connected) return info.connection === 'offline' ? 'Disconnected' : 'Connecting';
    if (snap.failed) return 'Failed';
    if (snap.paused || snap.receiverPaused) return 'Paused';
    if (snap.wanted > 0 && snap.finished === snap.wanted) return 'Completed';
    if (snap.wanted > 0) return 'Transferring';
    return snap.ready ? 'Ready' : 'Connecting';
  }

  snapshot() {
    const receivers = [...this.receivers.values()].map((info) => {
      const snap = this.peers.get(info.receiverId)?.snapshot() || null;
      return {
        ...info,
        status: this.statusOf(info, snap),
        transfer: snap,
        net: this.route.get(info.receiverId) || null,
        priority: ({ 0.5: 'low', 1: 'normal', 3: 'high' })[this.priority.get(info.receiverId) ?? 1] || 'normal',
      };
    });
    const files = [...this.files.values()].map((f) => ({
      id: f.id,
      name: f.name,
      size: f.size,
      type: f.type,
      relPath: f.relPath,
      hashed: !!f.hash,
      hashProgress: f.hashProgress,
    }));
    return {
      roomId: this.roomId,
      connection: this.connection,
      error: this.error,
      closedReason: this.closedReason,
      locked: this.locked,
      recovered: this.recovered && files.length === 0,
      room: this.roomInfo,
      files,
      receivers,
      pending: receivers.filter((r) => r.approval === 'pending').length,
      uploadLimit: this.uploadLimit,
      totalBytes: files.reduce((a, f) => a + f.size, 0),
      active: this.active,
      chunkSize: this.chunkSize,
      turn: !!this.iceServers?.some((s) => s.credential),
    };
  }
}

export async function createSenderSession({ password, maxReceivers, chunkSize }) {
  const ice = await api.ice();
  const created = await api.createRoom({ password: password || undefined, maxReceivers });
  senderSessionStore.save({ roomId: created.roomId, senderToken: created.senderToken, chunkSize });
  const s = new SenderSession({ roomId: created.roomId, senderToken: created.senderToken, chunkSize, iceServers: ice.iceServers });
  s.start();
  return s;
}

/** Sender tab reloaded: re-attach to the live room. Receivers wait; re-adding the same files resumes their transfers. */
export async function recoverSenderSession() {
  const saved = senderSessionStore.load();
  if (!saved) return null;
  try {
    await api.getRoom(saved.roomId);
  } catch {
    senderSessionStore.clear();
    return null;
  }
  const ice = await api.ice();
  const s = new SenderSession({ ...saved, iceServers: ice.iceServers, recovered: true });
  s.start();
  return s;
}
