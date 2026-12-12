import { Router } from 'express';
import { roomService } from '../services/roomService.js';
import { config } from '../config.js';
import { cleanDeviceName, cleanPassword, isRoomId, createLimiter } from '../middleware/validation.js';

const joinFails = createLimiter(config.joinFailLimit);

export function roomRouter() {
  const r = Router();

  // ICE config. TURN credentials come from env and are served to clients at runtime.
  r.get('/ice', (_req, res) => {
    const iceServers = [{ urls: config.stunUrls }];
    if (config.turnUrls.length && config.turnUsername && config.turnCredential) {
      iceServers.push({ urls: config.turnUrls, username: config.turnUsername, credential: config.turnCredential });
    }
    res.set('Cache-Control', 'no-store').json({ iceServers, turn: iceServers.length > 1, limits: { maxReceivers: config.maxReceivers } });
  });

  // POST /api/rooms  Create a sharing room
  r.post('/rooms', (req, res) => {
    const password = cleanPassword(req.body?.password);
    if (password === null) return res.status(400).json({ error: 'Invalid password.' });
    const out = roomService.create({ ip: req.ip, password, maxReceivers: req.body?.maxReceivers });
    if (out.error) return res.status(429).json({ error: out.error });
    const { room } = out;
    res.status(201).json({ roomId: room.roomId, senderToken: room.senderToken, ...roomService.publicRoom(room) });
  });

  // GET /api/rooms/:id  Room status (no secrets)
  r.get('/rooms/:id', (req, res) => {
    const id = String(req.params.id || '').toUpperCase();
    if (!isRoomId(id)) return res.status(400).json({ error: 'Invalid room code.' });
    const room = roomService.get(id);
    if (!room) return res.status(404).json({ error: 'Room not found or expired.' });
    res.json(roomService.publicRoom(room));
  });

  // POST /api/rooms/:id/join  Request to join. Returns a receiver token for the socket handshake.
  r.post('/rooms/:id/join', (req, res) => {
    const id = String(req.params.id || '').toUpperCase();
    const key = `${req.ip}`;
    if (!joinFails.peek(key)) return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
    if (!isRoomId(id)) {
      joinFails.take(key);
      return res.status(400).json({ error: 'Invalid room code.' });
    }
    const room = roomService.get(id);
    if (!room) {
      joinFails.take(key);
      return res.status(404).json({ error: 'Room not found or expired.' });
    }
    if (!roomService.checkPassword(room, req.body?.password)) {
      joinFails.take(key);
      return res.status(403).json({ error: 'Wrong room password.' });
    }
    const out = roomService.addReceiver(room, cleanDeviceName(req.body?.deviceName));
    if (out.error) return res.status(409).json({ error: out.error });
    res.status(201).json({ roomId: room.roomId, receiverId: out.receiver.receiverId, receiverToken: out.receiver.receiverToken, approval: 'pending' });
  });

  return r;
}
