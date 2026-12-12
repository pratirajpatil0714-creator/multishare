import crypto from 'node:crypto';
import { config } from '../config.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomRoomId() {
  const bytes = crypto.randomBytes(6);
  let s = '';
  for (let i = 0; i < 6; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}
const randomToken = () => crypto.randomBytes(24).toString('base64url');
const randomId = () => crypto.randomBytes(9).toString('base64url');

function hashPassword(pw, salt) {
  return crypto.scryptSync(pw, salt, 32).toString('hex');
}
function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * In-memory room state (v1). A server restart clears it, by design.
 * Swap this module for a Redis-backed one to scale horizontally.
 */
class RoomService {
  constructor() {
    this.rooms = new Map();
    this.roomsByIp = new Map();
    this.sweeper = setInterval(() => this.sweep(), 30_000).unref();
  }

  create({ ip, password, maxReceivers }) {
    if ((this.roomsByIp.get(ip) || 0) >= config.maxRoomsPerIp) return { error: 'Room limit reached for this network.' };
    let roomId;
    do roomId = randomRoomId();
    while (this.rooms.has(roomId));
    const now = Date.now();
    const salt = crypto.randomBytes(8).toString('hex');
    const room = {
      roomId,
      senderToken: randomToken(),
      senderSocketId: null,
      senderLastSeen: now,
      createdAt: now,
      expiresAt: now + config.roomMaxLifetimeMs,
      lastActivity: now,
      status: 'open', // open | closed
      locked: false,
      createdByIp: ip,
      passwordSalt: password ? salt : '',
      passwordHash: password ? hashPassword(password, salt) : '',
      maxReceivers: Math.min(Math.max(Number(maxReceivers) || config.maxReceivers, 1), Math.max(config.maxReceivers, 1)),
      receivers: new Map(), // receiverId -> receiver
      manifest: null,
    };
    this.rooms.set(roomId, room);
    this.roomsByIp.set(ip, (this.roomsByIp.get(ip) || 0) + 1);
    return { room };
  }

  get(roomId) {
    const r = this.rooms.get(roomId);
    if (!r) return null;
    if (r.expiresAt <= Date.now()) {
      this.close(roomId, 'expired');
      return null;
    }
    return r;
  }

  touch(room) {
    room.lastActivity = Date.now();
  }

  checkPassword(room, password) {
    if (!room.passwordHash) return true;
    if (typeof password !== 'string') return false;
    return safeEqual(hashPassword(password, room.passwordSalt), room.passwordHash);
  }

  activeReceiverCount(room) {
    let n = 0;
    for (const r of room.receivers.values()) if (r.approval !== 'rejected' && r.approval !== 'removed') n++;
    return n;
  }

  addReceiver(room, deviceName) {
    if (room.status !== 'open') return { error: 'Room is closed.' };
    if (room.locked) return { error: 'The sender has locked this room.' };
    if (this.activeReceiverCount(room) >= room.maxReceivers) return { error: `Room is full (${room.maxReceivers} receivers max).` };
    const receiver = {
      receiverId: randomId(),
      receiverToken: randomToken(),
      deviceName,
      approval: 'pending', // pending | approved | rejected | removed
      connection: 'connecting', // connecting | online | offline
      socketId: null,
      joinedAt: Date.now(),
    };
    room.receivers.set(receiver.receiverId, receiver);
    this.touch(room);
    return { receiver };
  }

  findReceiverByToken(room, token) {
    for (const r of room.receivers.values()) {
      if (typeof token === 'string' && safeEqual(r.receiverToken, token)) return r;
    }
    return null;
  }

  isSender(room, token) {
    return typeof token === 'string' && safeEqual(room.senderToken, token);
  }

  publicReceiver(r) {
    return { receiverId: r.receiverId, deviceName: r.deviceName, approval: r.approval, connection: r.connection, joinedAt: r.joinedAt };
  }

  publicRoom(room) {
    return {
      roomId: room.roomId,
      status: room.status,
      locked: room.locked,
      passwordRequired: !!room.passwordHash,
      maxReceivers: room.maxReceivers,
      receiverCount: this.activeReceiverCount(room),
      senderOnline: !!room.senderSocketId,
      expiresAt: room.expiresAt,
    };
  }

  close(roomId, reason = 'closed') {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    room.status = 'closed';
    room.closeReason = reason;
    this.rooms.delete(roomId);
    const n = (this.roomsByIp.get(room.createdByIp) || 1) - 1;
    if (n <= 0) this.roomsByIp.delete(room.createdByIp);
    else this.roomsByIp.set(room.createdByIp, n);
    this.onClose?.(room, reason);
    return room;
  }

  sweep() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      const senderGone = !room.senderSocketId && now - room.senderLastSeen > config.senderGraceMs;
      if (room.expiresAt <= now) this.close(room.roomId, 'expired');
      else if (now - room.lastActivity > config.roomIdleTtlMs) this.close(room.roomId, 'idle');
      else if (senderGone) this.close(room.roomId, 'sender-left');
    }
  }

  stop() {
    clearInterval(this.sweeper);
  }
}

export const roomService = new RoomService();
