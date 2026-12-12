# MultiShare

Send to one receiver or many. Pick "One receiver" or "Multiple receivers" when you start. Browser-to-browser file transfer over WebRTC.
No accounts, no file uploads to a server. The Node server only does signaling (rooms, approvals, SDP/ICE).

**Stack:** React 19 + Vite · Node.js + Express · Socket.IO · WebRTC data channels · IndexedDB + OPFS · SHA-256 (@noble/hashes) · fflate (ZIP) · qrcode.react / jsQR.

## Run it (2 minutes)

```bash
npm run install:all
npm run dev:server     # terminal 1  -> http://localhost:4000
npm run dev:client     # terminal 2  -> http://localhost:5173
```

Open `http://localhost:5173/send` in one browser, create a room, add files. Open the printed QR link / code in other
browsers or on your phone (`http://<your-laptop-ip>:5173`), request to join, then approve on the sender.

> Phones on plain `http://<ip>` work for transfers, but the camera QR scanner and disk-backed (OPFS) storage need
> HTTPS (or localhost). Use `npx localtunnel`/ngrok or deploy for the full experience.

## What it does about the usual limitations

| Typical limitation | MultiShare |
|---|---|
| Share to one device at a time, repeat for each | One room, many receivers, each approved and managed separately |
| Interrupted transfer starts over | Chunk bitmap persisted in IndexedDB; on reconnect/reload the receiver reports what it has and **only missing chunks are sent**. Works after a receiver reload, a dropped link, or a sender reload (re-add same files; fingerprint match) |
| One slow device slows everyone | Per-receiver queue, send window adapted to measured throughput, and bounded in-flight data; slow receivers use bounded memory |
| Big files exhaust RAM | Receiver streams to disk (OPFS worker, random-access writes); IndexedDB fallback; hashing is incremental |
| Corrupt/partial files go unnoticed | SHA-256 per file; mismatch triggers automatic re-download (max 2 retries) |
| No control over receivers | Approve / reject / remove / pause / resume / cancel per receiver and per file, priority levels, lock room, upload speed cap |
| Receiver gets everything | Receiver can untick files and only download what they want |
| Folders | Folder pick and drag-drop keep structure; **Save as ZIP** fallback |
| Phone sleeps mid-transfer | Screen Wake Lock while transferring; progress flushed when tab hides |
| Blocked direct connection | STUN by default; TURN via env; UI shows route (same network / direct / relayed) and RTT |
| Room-ID guessing / abuse | 6-char unambiguous random codes, optional scrypt-hashed password, join-failure rate limit, per-IP room cap, payload size caps, role checks on every socket event, room expiry |

## Mapping to the specification

- Phases 1-6 and the "Advanced version" items **resumable transfers, adaptive bandwidth, folder transfer, network diagnostics, TURN fallback** are implemented.
- Endpoints and Socket.IO events match section 8 (`POST /api/rooms`, `GET /api/rooms/:id`, `POST /api/rooms/:id/join`, `room:join`, `receiver:*`, `webrtc:*`, `transfer:*`, `room:close`). Added: `GET /api/ice`, `room:lock`, `receiver:remove`, `webrtc:reset`.
- Password-protected rooms (listed under future scope) are included.
- File/folder layout follows section 11. Naming differences: `services/webrtc.js` (PeerLink), `services/senderSession.js` / `receiverSession.js` (replace `socket.js` + `fileTransfer.js`), `transfer/` holds the protocol engines, `storage/` holds OPFS/IndexedDB.
- **Not included: peer-assisted distribution.** The spec marks it experimental and says to build the star topology first. It is a clean next milestone: `SenderPeer` already tracks per-receiver chunk bitmaps, which is the data a chunk-exchange scheduler needs.

## Architecture

```
React UI (pages/components)
   │ useStore (snapshots, throttled)
SenderSession / ReceiverSession  ── Socket.IO ──►  Express + Socket.IO (rooms, approvals, signaling)
   │                                                   in-memory rooms, validation, rate limits
PeerLink (RTCPeerConnection: ctrl + data channels)  ◄── file bytes never touch the server ──►
   │
SenderPeer (one per receiver)  ⇄  ReceiverEngine ── chunkStore (OPFS | IndexedDB) + meta (IndexedDB)
```

Protocol notes: sender is always the offerer; two pre-negotiated data channels (`ctrl` JSON so pause/cancel are never stuck behind
data, `data` binary frames `[u32 fileNo][u32 chunkIndex][payload]`); resume handshake = receiver sends `want` with chunk ranges it already has.

## Tests

```bash
npm test
```
- `server/test/smoke.test.js`: 19 checks (room lifecycle, auth, approval gating, payload limits, password, limits, close).
- `client/test/protocol.test.js`: 8 checks over an in-memory link (multi-file, resume sends only missing chunks, sender restart resume, corruption detection, unticked files never sent, slow receiver doesn't block a fast one).

## Deploy

1. Backend: any Node host with persistent WebSockets (Render, Railway, Fly, a VPS). Set `CLIENT_ORIGIN`, TURN vars. Run `node server.js`.
2. Frontend: `VITE_SERVER_URL=https://your-backend npm run build`, host `client/dist` (Vercel/Netlify/static). Serve over HTTPS.
3. TURN: run Coturn or use a managed service; without TURN, some mobile/corporate networks cannot connect. **Test after deploying, not just on localhost.**
4. Multiple backend instances need Redis-backed room state (swap `services/roomService.js`).

## Known limitations (be honest in your report)

- Browsers can pause background tabs and locked phones; Wake Lock helps but isn't a guarantee. There's no Wi-Fi Direct or background transfer in a web app.
- The sender tab must stay open; a reload loses file handles (receivers keep progress; re-add the same files to resume).
- ZIP uses classic ZIP (no ZIP64): save single files > 4 GB individually.
- Room state is in memory; a server restart ends rooms.
- Developed and tested in Chromium (headless, plus the in-memory protocol tests). Test Firefox/Safari/Android/iOS on real devices before claiming support.
- Per your spec: **do not claim it is faster than Quick Share/ShareMe without measured, repeatable tests.** Use the metrics in section 12 (transfer time, per-receiver speed, sender upload bytes, failure rate, reconnect time).
