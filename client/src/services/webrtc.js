import { Emitter } from '../utils/emitter.js';

/**
 * One RTCPeerConnection with two pre-negotiated data channels:
 *   ctrl (id 0): small JSON control messages, so pause/cancel are never stuck behind file data
 *   data (id 1): binary chunk frames
 * The sender is always the offerer. File bytes never touch the signaling server.
 *
 * Exposes the same small "link" interface the transfer engines use, which lets
 * the engines be tested against an in-memory fake link.
 */
export class PeerLink extends Emitter {
  constructor({ iceServers, initiator, signal }) {
    super();
    this.initiator = initiator;
    this.signal = signal; // (event, payload) => void
    this.closed = false;
    this.pendingIce = [];
    this.restarts = 0;
    this.pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 2 });
    this.ctrl = this.pc.createDataChannel('ctrl', { negotiated: true, id: 0, ordered: true });
    this.data = this.pc.createDataChannel('data', { negotiated: true, id: 1, ordered: true });
    this.data.binaryType = 'arraybuffer';

    this.pc.onicecandidate = (e) => e.candidate && this.signal('webrtc:ice-candidate', { candidate: e.candidate.toJSON() });
    this.pc.onconnectionstatechange = () => this.#onState();
    this.ctrl.onmessage = (e) => {
      try {
        this.emit('ctrl', JSON.parse(e.data));
      } catch {
        /* ignore malformed */
      }
    };
    this.data.onmessage = (e) => this.emit('data', e.data);
    let opened = 0;
    const onOpen = () => {
      if (++opened === 2) this.emit('open');
    };
    this.ctrl.onopen = onOpen;
    this.data.onopen = onOpen;
    this.ctrl.onclose = () => this.#dead('ctrl closed');
    this.data.onclose = () => this.#dead('data closed');
  }

  get state() {
    return this.closed ? 'closed' : this.pc.connectionState;
  }
  isOpen() {
    return !this.closed && this.ctrl.readyState === 'open' && this.data.readyState === 'open';
  }
  get bufferedAmount() {
    return this.data.bufferedAmount;
  }
  get maxMessageSize() {
    return this.pc.sctp?.maxMessageSize ?? 65536;
  }

  #timer = null;
  #onState() {
    const s = this.pc.connectionState;
    this.emit('state', s);
    clearTimeout(this.#timer);
    if (s === 'disconnected') {
      // often a transient Wi-Fi blip; give it a few seconds before an ICE restart
      this.#timer = setTimeout(() => this.restartIce(), 5000);
    } else if (s === 'failed') {
      this.restartIce();
    } else if (s === 'closed') {
      this.#dead('closed');
    }
  }
  #dead(reason) {
    if (this.deadEmitted) return;
    this.deadEmitted = true;
    this.emit('close', reason);
  }

  async restartIce() {
    if (this.closed || !this.initiator) {
      if (!this.initiator && !this.closed) this.emit('needs-reset'); // receiver asks sender to re-offer
      return;
    }
    if (++this.restarts > 3) return this.#dead('ice restart limit');
    try {
      this.pc.restartIce();
      await this.negotiate();
    } catch {
      /* next state change will retry */
    }
  }

  async negotiate() {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.signal('webrtc:offer', { description: this.pc.localDescription.toJSON() });
  }
  async handleOffer(description) {
    await this.pc.setRemoteDescription(description);
    await this.#flushIce();
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.signal('webrtc:answer', { description: this.pc.localDescription.toJSON() });
  }
  async handleAnswer(description) {
    await this.pc.setRemoteDescription(description);
    await this.#flushIce();
  }
  async addIce(candidate) {
    if (!this.pc.remoteDescription) return this.pendingIce.push(candidate);
    await this.pc.addIceCandidate(candidate).catch(() => {});
  }
  async #flushIce() {
    for (const c of this.pendingIce.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
  }

  sendCtrl(obj) {
    if (this.ctrl.readyState === 'open') this.ctrl.send(JSON.stringify(obj));
  }
  sendData(u8) {
    this.data.send(u8);
  }

  /** Back-pressure: resolves once the data channel's send queue is below `high` bytes. */
  drain(high) {
    if (this.data.bufferedAmount <= high) return Promise.resolve();
    this.data.bufferedAmountLowThreshold = Math.floor(high / 2);
    return new Promise((resolve, reject) => {
      const done = () => {
        this.data.removeEventListener('bufferedamountlow', ok);
        this.data.removeEventListener('close', bad);
      };
      const ok = () => (done(), resolve());
      const bad = () => (done(), reject(new Error('channel closed')));
      this.data.addEventListener('bufferedamountlow', ok);
      this.data.addEventListener('close', bad);
    });
  }

  /** Is this connection direct (LAN / hole-punched) or relayed through TURN? */
  async diagnostics() {
    try {
      const stats = await this.pc.getStats();
      let pair;
      const cands = new Map();
      stats.forEach((r) => {
        if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded') pair = r;
        if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands.set(r.id, r);
      });
      if (!pair) return null;
      const l = cands.get(pair.localCandidateId);
      const r = cands.get(pair.remoteCandidateId);
      const relay = l?.candidateType === 'relay' || r?.candidateType === 'relay';
      const lan = l?.candidateType === 'host' && r?.candidateType === 'host';
      return {
        route: relay ? 'relay' : lan ? 'lan' : 'direct',
        rtt: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
      };
    } catch {
      return null;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.#timer);
    try {
      this.ctrl.close();
      this.data.close();
      this.pc.close();
    } catch {
      /* already closed */
    }
    this.#dead('local close');
  }
}
