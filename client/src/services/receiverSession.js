import { io } from 'socket.io-client';
import { Store } from './store.js';
import { SERVER_URL, api, tabId, receiverSessionStore } from './api.js';
import { PeerLink } from './webrtc.js';
import { ReceiverEngine } from '../transfer/receiverEngine.js';
import { meta } from '../storage/meta.js';
import { openChunkStore, openFinishedFile, storageEstimate } from '../storage/chunkStore.js';
import { hashBlob } from '../utils/hashFile.js';
import { holdAwake } from './device.js';
import { saveAs } from './saveAs.js';
import { zipFiles } from './zip.js';

export class ReceiverSession extends Store {
  constructor({ roomId, receiverId, receiverToken, iceServers, deviceName }) {
    super();
    Object.assign(this, { roomId, receiverId, receiverToken, iceServers, deviceName });
    this.phase = 'connecting'; // connecting | pending | approved | rejected | removed | closed | error
    this.link = null;
    this.engine = null;
    this.senderOnline = true;
    this.net = null;
    this.error = null;
    this.notice = null;
    this.zipping = null;
    this.linkState = 'new';
    this.keep = new Map(); // finished/partial files carried across link rebuilds
    this.tab = tabId();
  }

  start() {
    const socket = (this.socket = io(SERVER_URL || undefined, { reconnectionDelayMax: 5000 }));
    const join = () =>
      socket.emit('room:join', { roomId: this.roomId, token: this.receiverToken, role: 'receiver' }, (res) => {
        if (!res?.ok) {
          this.phase = /reject/i.test(res?.error || '') ? 'rejected' : /remov/i.test(res?.error || '') ? 'removed' : 'error';
          this.error = res?.error || 'Could not join the room.';
          if (this.phase !== 'error') receiverSessionStore.clear(this.roomId);
          return this.notify(true);
        }
        this.senderOnline = res.room.senderOnline;
        const a = res.receiver.approval;
        this.phase = a === 'approved' ? 'approved' : 'pending';
        this.notify(true);
        if (a === 'approved') this.#requestLink();
      });
    socket.on('connect', join);
    socket.on('disconnect', () => {
      if (this.phase === 'approved') this.notice = 'Reconnecting to the room…';
      this.notify(true);
    });
    socket.on('receiver:approved', () => {
      this.phase = 'approved';
      this.notice = null;
      this.notify(true);
      this.#requestLink();
    });
    socket.on('receiver:rejected', () => this.#end('rejected', 'The sender rejected this device.'));
    socket.on('receiver:removed', () => this.#end('removed', 'The sender removed this device from the room.'));
    socket.on('sender:status', ({ online }) => {
      this.senderOnline = online;
      if (online && this.phase === 'approved' && (!this.link || !this.link.isOpen())) this.#requestLink();
      this.notify(true);
    });
    socket.on('webrtc:offer', ({ payload }) => this.#onOffer(payload).catch(() => {}));
    socket.on('webrtc:ice-candidate', ({ payload }) => this.link?.addIce(payload.candidate));
    socket.on('room:closed', ({ reason }) => this.#end('closed', reason));
    this.diagTimer = setInterval(async () => {
      if (this.link?.state === 'connected') this.net = await this.link.diagnostics();
      this.#awake();
      this.notify();
    }, 3000);
    document.addEventListener('visibilitychange', this.#onVis);
    window.addEventListener('pagehide', this.#onVis);
  }

  #onVis = () => {
    if (document.visibilityState !== 'visible') this.engine?.flushState(); // phone backgrounded / tab closing
  };

  #end(phase, error) {
    this.phase = phase;
    this.error = error;
    this.engine?.flushState();
    this.link?.close();
    clearInterval(this.diagTimer);
    holdAwake(false);
    if (phase !== 'closed') receiverSessionStore.clear(this.roomId);
    this.notify(true);
  }

  leave() {
    this.engine?.flushState();
    this.engine?.link.sendCtrl({ t: 'bye', reason: 'receiver-left' });
    this.#end('closed', 'You left the room.');
    this.socket?.close();
    document.removeEventListener('visibilitychange', this.#onVis);
    window.removeEventListener('pagehide', this.#onVis);
    receiverSessionStore.clear(this.roomId);
  }

  // The receiver asks, the sender (always the offerer) builds a fresh connection.
  #requestLink() {
    this.socket.emit('webrtc:reset', { payload: {} }, () => {});
  }

  async #onOffer(payload) {
    if (this.phase !== 'approved') return;
    if (!this.link || this.link.closed || payload.description?.sdp == null) await this.#newLink();
    await this.link.handleOffer(payload.description);
  }

  async #newLink() {
    const prev = this.engine;
    this.link?.close();
    const link = (this.link = new PeerLink({
      iceServers: this.iceServers,
      initiator: false,
      signal: (event, payload) => this.socket.emit(event, { payload }, () => {}),
    }));
    this.linkState = 'connecting';
    link.on('state', (s) => {
      this.linkState = s;
      this.notify(true);
    });
    link.on('needs-reset', () => this.#requestLink());
    link.on('close', () => {
      if (this.link !== link) return;
      this.linkState = 'closed';
      this.notify(true);
      if (this.phase === 'approved' && this.senderOnline) setTimeout(() => this.link === link && this.#requestLink(), 1500);
    });
    const engine = (this.engine = new ReceiverEngine({
      link,
      tabId: this.tab,
      meta,
      openStore: openChunkStore,
      reopenStore: openFinishedFile,
      hashBlob,
    }));
    if (prev) {
      engine.adopt(prev.files);
      prev.close({ keepStores: true });
    }
    engine.on('change', () => this.notify());
    engine.on('notice', (m) => ((this.notice = m), this.notify()));
    engine.on('bye', (why) => {
      this.notice = why === 'closed' ? 'The sender closed the room.' : 'The sender left. Progress is saved; this resumes when they return.';
      this.notify(true);
    });
    engine.on('file-done', () => this.notify(true));
  }

  // ---- user actions ---------------------------------------------------------------------------------------------
  toggle = (id, want) => this.engine?.setWant(id, want);
  selectAll = (want) => this.engine?.setAll(want);
  retry = (id) => this.engine?.retry(id);
  pause = (b) => this.engine?.setPaused(b);
  discard = (id) => this.engine?.discard(id);

  async save(id) {
    const f = await this.engine?.getFile(id);
    const st = this.engine?.files.get(id);
    if (f && st) saveAs(f, st.name);
  }

  async saveAllAsZip() {
    if (!this.engine || this.zipping) return;
    const done = [...this.engine.files.values()].filter((f) => f.state === 'done');
    if (!done.length) return;
    this.zipping = { progress: 0 };
    this.notify(true);
    try {
      const entries = [];
      for (const f of done) entries.push({ path: f.relPath || f.name, file: await this.engine.getFile(f.id) });
      const zip = await zipFiles(entries, (p) => ((this.zipping = { progress: p }), this.notify()));
      saveAs(zip, `MultiShare-${this.roomId}.zip`);
    } catch (e) {
      this.notice = `Could not build the ZIP: ${e?.message || e}. Save the files individually instead.`;
    } finally {
      this.zipping = null;
      this.notify(true);
    }
  }

  async #awake() {
    const s = this.engine?.snapshot();
    holdAwake(!!s && s.files.some((f) => f.state === 'receiving' || f.state === 'verifying'));
  }

  snapshot() {
    const e = this.engine?.snapshot() || null;
    return {
      roomId: this.roomId,
      phase: this.phase,
      error: this.error,
      notice: this.notice,
      senderOnline: this.senderOnline,
      linkState: this.linkState,
      net: this.net,
      zipping: this.zipping,
      transfer: e,
      deviceName: this.deviceName,
    };
  }
}

export async function joinAsReceiver({ roomId, password, deviceName }) {
  const saved = receiverSessionStore.load(roomId);
  const ice = await api.ice();
  let creds = saved;
  if (!creds) {
    const j = await api.joinRoom(roomId, { password, deviceName });
    creds = { receiverId: j.receiverId, receiverToken: j.receiverToken, deviceName };
    receiverSessionStore.save(roomId, creds);
  }
  const s = new ReceiverSession({ roomId, ...creds, iceServers: ice.iceServers });
  s.start();
  return s;
}

export { storageEstimate };
