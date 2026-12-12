export const PROTOCOL_VERSION = 1;
export const HEADER_BYTES = 8;
export const DEFAULT_CHUNK = 64 * 1024; // a sensible starting point, not a universal optimum
export const CHUNK_CHOICES = [16, 32, 64, 128, 256].map((k) => k * 1024);
export const MIN_WINDOW = 256 * 1024; // smallest per-receiver send queue
export const MAX_WINDOW = 8 * 1024 * 1024; // largest per-receiver send queue
export const MAX_INFLIGHT = 16 * 1024 * 1024; // unacknowledged bytes per receiver (end-to-end flow control)
export const MAX_VERIFY_RETRIES = 2;
