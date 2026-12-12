import { roomService } from '../services/roomService.js';
import { config } from '../config.js';
import { isRoomId, isId, isToken, isPlainObject, payloadSize } from '../middleware/validation.js';

const roomChannel = (id) => `room:${id}`;
const senderChannel = (id) => `sender:${id}`;

/**
 * Signaling only. File bytes NEVER pass through here: they travel over WebRTC data channels.
 * Every handler re-validates the caller's role and room membership.
 */
export function registerSignaling(io) {
  roomService.onClose = (room, reason) => {
    io.to(roomChannel(room.roomId)).emit('room:closed', { reason });
    io.in(roomChannel(room.roomId)).disconnectSockets(true);
  };

  io.on('connection', (socket) => {
    // --- per-socket flood protection -------------------------------------------------
    let bucket = config.socketEventsPerSecond;
    const refill = setInterval(() => (bucket = config.socketEventsPerSecond), 1000).unref();
    socket.use((_packet, next) => {
      if (bucket-- <= 0) return next(new Error('rate_limited'));
      next();
    });
    socket.on('error', () => {});

    const ctx = () => socket.data; // { roomId, role, receiverId }
    const reply = (ack, body) => typeof ack === 'function' && ack(body);
    const fail = (ack, error) => reply(ack, { ok: false, error });

    function sessionRoom() {
      const { roomId } = ctx();
      if (!roomId) return null;
      return roomService.get(roomId);
    }
    function requireSender(ack) {
      const room = sessionRoom();
      if (!room || ctx().role !== 'sender') {
        fail(ack, 'Not authorized.');
        return null;
      }
      roomService.touch(room);
      return room;
    }

    // --- join --------------------------------------------------------------------------
    socket.on('room:join', (msg, ack) => {
      if (!isPlainObject(msg) || !isRoomId(msg.roomId) || !isToken(msg.token) || !['sender', 'receiver'].includes(msg.role)) {
        return fail(ack, 'Invalid join request.');
      }
      if (ctx().roomId) return fail(ack, 'Already joined.');
      const room = roomService.get(msg.roomId);
      if (!room) return fail(ack, 'Room not found or expired.');

      if (msg.role === 'sender') {
        if (!roomService.isSender(room, msg.token)) return fail(ack, 'Not authorized.');
        // a reconnecting sender replaces the previous socket
        if (room.senderSocketId && room.senderSocketId !== socket.id) {
          io.sockets.sockets.get(room.senderSocketId)?.disconnect(true);
        }
        room.senderSocketId = socket.id;
        room.senderLastSeen = Date.now();
        socket.data = { roomId: room.roomId, role: 'sender' };
        socket.join([roomChannel(room.roomId), senderChannel(room.roomId)]);
        roomService.touch(room);
        io.to(roomChannel(room.roomId)).except(senderChannel(room.roomId)).emit('sender:status', { online: true });
        const receivers = [...room.receivers.values()].map((r) => roomService.publicReceiver(r));
        return reply(ack, { ok: true, role: 'sender', room: roomService.publicRoom(room), receivers });
      }

      const receiver = roomService.findReceiverByToken(room, msg.token);
      if (!receiver) return fail(ack, 'Not authorized.');
      if (receiver.approval === 'rejected') return fail(ack, 'The sender rejected this device.');
      if (receiver.approval === 'removed') return fail(ack, 'The sender removed this device.');
      if (receiver.socketId && receiver.socketId !== socket.id) {
        io.sockets.sockets.get(receiver.socketId)?.disconnect(true);
      }
      receiver.socketId = socket.id;
      receiver.connection = 'online';
      socket.data = { roomId: room.roomId, role: 'receiver', receiverId: receiver.receiverId };
      socket.join(roomChannel(room.roomId));
      roomService.touch(room);
      const evt = receiver.approval === 'pending' ? 'receiver:request' : 'receiver:status';
      io.to(senderChannel(room.roomId)).emit(evt, roomService.publicReceiver(receiver));
      reply(ack, {
        ok: true,
        role: 'receiver',
        receiver: roomService.publicReceiver(receiver),
        room: roomService.publicRoom(room),
      });
    });

    // --- sender decisions ------------------------------------------------------------
    function decide(kind) {
      return (msg, ack) => {
        const room = requireSender(ack);
        if (!room) return;
        if (!isPlainObject(msg) || !isId(msg.receiverId)) return fail(ack, 'Invalid receiver.');
        const rcv = room.receivers.get(msg.receiverId);
        if (!rcv) return fail(ack, 'Unknown receiver.');
        const target = rcv.socketId && io.sockets.sockets.get(rcv.socketId);

        if (kind === 'approve') {
          if (rcv.approval === 'rejected' || rcv.approval === 'removed') return fail(ack, 'Receiver was already rejected.');
          rcv.approval = 'approved';
          target?.emit('receiver:approved', {});
        } else if (kind === 'reject') {
          rcv.approval = 'rejected';
          target?.emit('receiver:rejected', {});
          target?.disconnect(true);
        } else if (kind === 'remove') {
          rcv.approval = 'removed';
          target?.emit('receiver:removed', {});
          target?.disconnect(true);
        }
        io.to(senderChannel(room.roomId)).emit('receiver:status', roomService.publicReceiver(rcv));
        reply(ack, { ok: true });
      };
    }
    socket.on('receiver:approve', decide('approve'));
    socket.on('receiver:reject', decide('reject'));
    socket.on('receiver:remove', decide('remove'));

    socket.on('room:lock', (msg, ack) => {
      const room = requireSender(ack);
      if (!room) return;
      room.locked = !!msg?.locked;
      reply(ack, { ok: true, locked: room.locked });
    });

    socket.on('room:close', (_msg, ack) => {
      const room = requireSender(ack);
      if (!room) return;
      reply(ack, { ok: true });
      roomService.close(room.roomId, 'closed-by-sender');
    });

    // --- WebRTC signaling relay --------------------------------------------------------
    function relay(event) {
      return (msg, ack) => {
        const room = sessionRoom();
        const c = ctx();
        if (!room || !c.role) return fail(ack, 'Not authorized.');
        if (!isPlainObject(msg) || !isPlainObject(msg.payload) || payloadSize(msg.payload) > config.maxSignalBytes) {
          return fail(ack, 'Invalid payload.');
        }
        roomService.touch(room);
        if (c.role === 'sender') {
          if (!isId(msg.to)) return fail(ack, 'Invalid target.');
          const rcv = room.receivers.get(msg.to);
          if (!rcv || rcv.approval !== 'approved' || !rcv.socketId) return fail(ack, 'Receiver unavailable.');
          io.to(rcv.socketId).emit(event, { from: 'sender', payload: msg.payload });
        } else {
          const rcv = room.receivers.get(c.receiverId);
          if (!rcv || rcv.approval !== 'approved') return fail(ack, 'Not approved yet.');
          if (!room.senderSocketId) return fail(ack, 'Sender is offline.');
          io.to(room.senderSocketId).emit(event, { from: rcv.receiverId, payload: msg.payload });
        }
        reply(ack, { ok: true });
      };
    }
    socket.on('webrtc:offer', relay('webrtc:offer'));
    socket.on('webrtc:answer', relay('webrtc:answer'));
    socket.on('webrtc:ice-candidate', relay('webrtc:ice-candidate'));
    // a receiver asks the sender to (re)build its peer connection, e.g. after a reload or a dead link
    socket.on('webrtc:reset', relay('webrtc:reset'));

    // --- transfer control fallback (primary control path is the data channel) -------------
    for (const evt of ['transfer:start', 'transfer:pause', 'transfer:cancel']) {
      socket.on(evt, (msg, ack) => {
        const room = requireSender(ack);
        if (!room) return;
        if (!isPlainObject(msg) || !isId(msg.receiverId)) return fail(ack, 'Invalid receiver.');
        const rcv = room.receivers.get(msg.receiverId);
        if (!rcv || rcv.approval !== 'approved' || !rcv.socketId) return fail(ack, 'Receiver unavailable.');
        io.to(rcv.socketId).emit(evt, {});
        reply(ack, { ok: true });
      });
    }

    // --- disconnect ----------------------------------------------------------------------
    socket.on('disconnect', () => {
      clearInterval(refill);
      const { roomId, role, receiverId } = ctx();
      if (!roomId) return;
      const room = roomService.rooms.get(roomId);
      if (!room) return;
      if (role === 'sender' && room.senderSocketId === socket.id) {
        room.senderSocketId = null;
        room.senderLastSeen = Date.now();
        io.to(roomChannel(roomId)).emit('sender:status', { online: false });
      } else if (role === 'receiver') {
        const rcv = room.receivers.get(receiverId);
        if (rcv && rcv.socketId === socket.id) {
          rcv.socketId = null;
          rcv.connection = 'offline';
          io.to(senderChannel(roomId)).emit('receiver:status', roomService.publicReceiver(rcv));
        }
      }
    });
  });
}
