// Strict validators for every value that crosses the trust boundary.
const ROOM_ID_RE = /^[A-HJ-NP-Z2-9]{6}$/; // no 0/O/1/I ambiguity
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const isRoomId = (v) => typeof v === 'string' && ROOM_ID_RE.test(v);
export const isId = (v) => typeof v === 'string' && ID_RE.test(v);
export const isToken = (v) => typeof v === 'string' && v.length >= 16 && v.length <= 128;

export function cleanDeviceName(v) {
  if (typeof v !== 'string') return 'Unknown device';
  // strip control chars + angle brackets, collapse whitespace, cap length
  const s = v.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || 'Unknown device';
}

export function cleanPassword(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string') return null;
  if (v.length > 64) return null;
  return v;
}

export function payloadSize(obj) {
  try {
    return Buffer.byteLength(JSON.stringify(obj ?? null), 'utf8');
  } catch {
    return Infinity;
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Tiny fixed-window rate limiter keyed by string. */
export function createLimiter({ windowMs, max }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, windowMs).unref();
  return {
    take(key) {
      const now = Date.now();
      let e = hits.get(key);
      if (!e || e.reset <= now) {
        e = { count: 0, reset: now + windowMs };
        hits.set(key, e);
      }
      e.count += 1;
      return e.count <= max;
    },
    peek(key) {
      const e = hits.get(key);
      return !e || e.reset <= Date.now() || e.count < max;
    },
    stop: () => clearInterval(timer),
  };
}

export function httpRateLimit(limiter) {
  return (req, res, next) => {
    if (!limiter.take(req.ip)) return res.status(429).json({ error: 'Too many requests. Slow down.' });
    next();
  };
}
