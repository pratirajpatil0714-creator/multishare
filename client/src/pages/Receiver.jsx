import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { joinAsReceiver } from '../services/receiverSession.js';
import { api, deviceNameDefault, receiverSessionStore } from '../services/api.js';
import { useStore } from '../services/store.js';
import QRScanner, { parseRoomCode } from '../components/QRScanner.jsx';
import FileIcon from '../components/FileIcon.jsx';
import ProgressBar from '../components/ProgressBar.jsx';
import { detectCapabilities } from '../services/device.js';
import { formatBytes, formatSpeed, formatEta } from '../utils/format.js';

export default function Receiver() {
  const { roomId: urlRoom } = useParams();
  const [session, setSession] = useState(null);
  const resumed = useRef(false);

  // Reloaded tab with saved credentials: silently rejoin (and resume).
  useEffect(() => {
    if (!urlRoom || resumed.current) return;
    resumed.current = true;
    if (receiverSessionStore.load(urlRoom.toUpperCase())) {
      joinAsReceiver({ roomId: urlRoom.toUpperCase() }).then(setSession).catch(() => {});
    }
  }, [urlRoom]);

  if (session) return <Session session={session} onLeave={() => setSession(null)} />;
  return <JoinForm initial={urlRoom?.toUpperCase() || ''} onJoined={setSession} />;
}

function JoinForm({ initial, onJoined }) {
  const nav = useNavigate();
  const [code, setCode] = useState(initial);
  const [name, setName] = useState(deviceNameDefault());
  const [password, setPassword] = useState('');
  const [needsPw, setNeedsPw] = useState(false);
  const [scan, setScan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const caps = detectCapabilities();

  useEffect(() => {
    if (code.length !== 6) return setNeedsPw(false);
    let live = true;
    api.getRoom(code).then((r) => live && setNeedsPw(r.passwordRequired)).catch(() => live && setNeedsPw(false));
    return () => (live = false);
  }, [code]);

  const onScan = useCallback((text) => {
    const c = parseRoomCode(text);
    if (c) {
      setCode(c);
      setScan(false);
    }
  }, []);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await joinAsReceiver({ roomId: code.toUpperCase(), password, deviceName: name.trim() || deviceNameDefault() });
      nav(`/r/${code.toUpperCase()}`, { replace: true });
      onJoined(s);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <form className="card narrow" onSubmit={submit}>
      <h1>Receive files</h1>
      <p className="muted">Scan the sender’s QR code or type the 6-character code they gave you.</p>
      {scan ? (
        <QRScanner onResult={onScan} onClose={() => setScan(false)} />
      ) : (
        caps.camera && (
          <button type="button" className="btn btn-block" onClick={() => setScan(true)}>
            Scan QR code
          </button>
        )
      )}
      <label className="field">
        Room code
        <input
          className="codeinput"
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
          inputMode="text"
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck="false"
          placeholder="ABC123"
          required
          minLength={6}
        />
      </label>
      <label className="field">
        <span>This device’s name <span className="muted">(shown to the sender)</span></span>
        <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
      </label>
      {needsPw && (
        <label className="field">
          Room password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="off" />
        </label>
      )}
      {error && <p className="err" role="alert">{error}</p>}
      <button className="btn btn-primary btn-lg btn-block" disabled={busy || code.length !== 6}>
        {busy ? 'Joining…' : 'Request to receive'}
      </button>
    </form>
  );
}

function Session({ session, onLeave }) {
  const snap = useStore(session);
  const nav = useNavigate();
  const t = snap.transfer;

  useEffect(() => () => {}, []);
  useEffect(() => {
    const warn = (e) => {
      if (t?.files.some((f) => f.state === 'receiving')) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [t]);

  const leave = () => {
    session.leave();
    onLeave();
    nav('/receive', { replace: true });
  };

  if (['rejected', 'removed', 'closed', 'error'].includes(snap.phase)) {
    const title = { rejected: 'Request rejected', removed: 'Removed from room', closed: 'Session ended', error: 'Could not join' }[snap.phase];
    return (
      <div className="card narrow">
        <h1>{title}</h1>
        <p className="muted">{snap.error || 'The sender ended this session.'}</p>
        <button className="btn btn-primary" onClick={leave}>
          Back
        </button>
      </div>
    );
  }

  if (snap.phase === 'connecting' || snap.phase === 'pending') {
    return (
      <div className="card narrow center" role="status">
        <h1>{snap.phase === 'pending' ? 'Waiting for approval' : 'Connecting…'}</h1>
        <p className="muted">
          {snap.phase === 'pending' ? `The sender of room ${snap.roomId} needs to approve “${snap.deviceName}”. No files are shared until they do.` : 'Reaching the room…'}
        </p>
        <ProgressBar indeterminate label="Waiting" />
        <button className="btn" onClick={leave}>
          Cancel
        </button>
      </div>
    );
  }

  const doneFiles = t?.files.filter((f) => f.state === 'done') ?? [];
  const visible = t?.files.filter((f) => !f.orphan || f.state === 'done' || f.resumable) ?? [];
  const connLabel = !snap.senderOnline
    ? 'Sender offline. Progress is saved; transfer resumes when they return.'
    : snap.linkState === 'connected'
      ? `Connected${snap.net ? ` · ${{ lan: 'same network', direct: 'direct', relay: 'relayed' }[snap.net.route]}${snap.net.rtt != null ? ` · ${snap.net.rtt} ms` : ''}` : ''}`
      : 'Connecting to sender…';

  return (
    <div className="card wide" aria-live="polite">
      <div className="between">
        <div>
          <h1>Receiving files</h1>
          <span className="chip">Room {snap.roomId}</span>
          <p className="muted small" style={{ marginTop: '.4rem' }}>{connLabel}</p>
        </div>
        <button className="btn btn-sm" onClick={leave}>
          Leave
        </button>
      </div>
      {snap.notice && <p className="warnbox small" role="status">{snap.notice}</p>}
      {t?.senderPaused && <p className="warnbox small">The sender paused this transfer.</p>}

      {!t || visible.length === 0 ? (
        <p className="muted">Approved. Waiting for the sender to add files…</p>
      ) : (
        <>
          <div className="stats small">
            <span>{Math.round(t.progress * 100)}% overall</span>
            <span>
              {formatBytes(t.bytesDone)} / {formatBytes(t.bytesTotal)}
            </span>
            <span>{formatSpeed(t.speed)}</span>
            <span>ETA {formatEta(t.eta)}</span>
          </div>
          <ProgressBar value={t.progress} label="Overall progress" />
          <div className="row wrap">
            <button className="btn btn-sm" onClick={() => session.pause(!t.paused)}>
              {t.paused ? 'Resume' : 'Pause'}
            </button>
            <button className="btn btn-sm" onClick={() => session.selectAll(true)}>
              Select all
            </button>
            <button className="btn btn-sm" onClick={() => session.selectAll(false)}>
              Select none
            </button>
            {doneFiles.length > 1 && (
              <button className="btn btn-sm btn-primary" onClick={() => session.saveAllAsZip()} disabled={!!snap.zipping}>
                {snap.zipping ? `Zipping ${Math.round(snap.zipping.progress * 100)}%` : `Save ${doneFiles.length} files as ZIP`}
              </button>
            )}
          </div>

          <ul className="flist">
            {visible.map((f) => (
              <li key={f.id} className="frow col-row">
                <div className="frow">
                  <input
                    type="checkbox"
                    aria-label={`Download ${f.name}`}
                    checked={f.want}
                    disabled={f.state === 'done'}
                    onChange={(e) => session.toggle(f.id, e.target.checked)}
                  />
                  <FileIcon name={f.name} type={f.type} />
                  <div className="grow">
                    <div className="trunc">{f.relPath || f.name}</div>
                    <div className="muted small">
                      {formatBytes(f.size)} · {STATE[f.state] || f.state}
                      {f.state === 'receiving' && ` · ${formatSpeed(f.speed)}`}
                      {f.resumable && f.state !== 'receiving' && ' · partial data kept'}
                      {f.state === 'verifying' && !f.waitingHash && ` · ${Math.round(f.verifyProgress * 100)}%`}
                      {f.state === 'verifying' && f.waitingHash && ' · waiting for sender’s checksum'}
                      {f.state === 'done' && (f.verified ? ' · ✓ SHA-256 verified' : ' · received')}
                    </div>
                  </div>
                  {f.state === 'done' && (
                    <button className="btn btn-sm btn-primary" onClick={() => session.save(f.id)}>
                      Save
                    </button>
                  )}
                  {(f.state === 'failed' || f.state === 'cancelled') && (
                    <button className="btn btn-sm" onClick={() => session.retry(f.id)}>
                      Retry
                    </button>
                  )}
                </div>
                {f.state !== 'done' && f.want && <ProgressBar value={f.state === 'verifying' ? f.verifyProgress : f.progress} label={f.name} tone={f.state === 'failed' ? 'bad' : 'accent'} />}
                {f.error && <p className={f.state === 'failed' ? 'err small' : 'muted small'}>{f.error}</p>}
              </li>
            ))}
          </ul>
          <p className="muted small">
            {visible.some((f) => f.backend === 'idb')
              ? 'Storage: browser database (HTTPS enables direct-to-disk for very large files).'
              : 'Large files stream to disk, not memory.'}{' '}
            Keep this screen open while receiving; phones may pause transfers when locked.
          </p>
        </>
      )}
    </div>
  );
}

const STATE = {
  available: 'not selected',
  queued: 'queued',
  receiving: 'receiving',
  verifying: 'verifying',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};
