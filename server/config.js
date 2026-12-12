// Central, environment-driven configuration. Nothing secret is hard-coded.
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 4000),
  clientOrigin: (process.env.CLIENT_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  maxReceivers: num(process.env.MAX_RECEIVERS, 4), // testing limit, NOT a WebRTC limit
  roomIdleTtlMs: num(process.env.ROOM_IDLE_TTL_MIN, 60) * 60_000,
  roomMaxLifetimeMs: num(process.env.ROOM_MAX_LIFETIME_MIN, 240) * 60_000,
  senderGraceMs: num(process.env.SENDER_GRACE_MIN, 15) * 60_000,
  maxRoomsPerIp: num(process.env.MAX_ROOMS_PER_IP, 10),
  httpRateLimit: { windowMs: 60_000, max: num(process.env.HTTP_RATE_MAX, 120) },
  joinFailLimit: { windowMs: 5 * 60_000, max: num(process.env.JOIN_FAIL_MAX, 15) },
  socketEventsPerSecond: num(process.env.SOCKET_EVENTS_PER_SEC, 60),
  maxSignalBytes: 16 * 1024, // SDP / ICE payloads are small
  // STUN is public for dev. TURN is supplied through env so credentials are never committed.
  stunUrls: (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  turnUrls: (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
  turnUsername: process.env.TURN_USERNAME || '',
  turnCredential: process.env.TURN_CREDENTIAL || '',
};
