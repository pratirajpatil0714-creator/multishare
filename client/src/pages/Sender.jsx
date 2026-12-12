import { useEffect, useRef, useState } from 'react';
import { createSenderSession, recoverSenderSession } from '../services/senderSession.js';
import { api } from '../services/api.js';
import { IconUser, IconUsers } from '../components/Icons.jsx';
import { useStore } from '../services/store.js';
import FileUploader from '../components/FileUploader.jsx';
import FileIcon from '../components/FileIcon.jsx';
import QRCode from '../components/QRCode.jsx';
import Transfer from './Transfer.jsx';
import { formatBytes } from '../utils/format.js';
import { CHUNK_CHOICES, DEFAULT_CHUNK } from '../transfer/protocol.js';

export default function Sender() {
  const [session, setSession] = useState(null);
  const [booting, setBooting] = useState(true);
  const [error, setError] = useState(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // StrictMode double-invoke guard
    started.current = true;
    recoverSenderSession()
      .then((s) => s && setSession(s))
      .catch(() => {})
      .finally(() => setBooting(false));
  }, []);

  if (booting) return <p className="muted">Loading…</p>;
  if (!session) return <Setup onCreate={setSession} error={error} setError={setError} />;
  return <Room session={session} onEnd={() => setSession(null)} />;
}

function Setup({ onCreate, error, setError }) {
  const [mode, setMode] = useState('single'); // 'single' = exactly one receiver, 'multi' = several
  const [password, setPassword] = useState('');
  const [serverMax, setServerMax] = useState(4);
  const [max, setMax] = useState(4);
  const [chunk, setChunk] = useState(DEFAULT_CHUNK);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.ice().then((r) => {
      const m = Number(r?.limits?.maxReceivers);
      if (m >= 1) {
        setServerMax(m);
        setMax((v) => Math.min(v, m));
      }
    }).catch(() => {});
  }, []);

  const multiOk = serverMax >= 2;

  async function create(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onCreate(await createSenderSession({ password, maxReceivers: mode === 'single' ? 1 : max, chunkSize: chunk }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <form className="card narrow" onSubmit={create}>
      <h1>Who are you sending to?</h1>
      <p className="muted">Pick how many people will receive your files. You can start a new room any time.</p>

      <div className="modes" role="radiogroup" aria-label="Sharing type">
        <button type="button" role="radio" aria-checked={mode === 'single'} className="mode" onClick={() => setMode('single')}>
          <span className="tile-icon"><IconUser /></span>
          <span>
            <b>One receiver</b>
            <span className="d">Private share with a single person or device.</span>
          </span>
          <span className="tick" aria-hidden="true">✓</span>
        </button>
        <button type="button" role="radio" aria-checked={mode === 'multi'} className="mode" disabled={!multiOk} onClick={() => setMode('multi')}>
          <span className="tile-icon"><IconUsers /></span>
          <span>
            <b>Multiple receivers</b>
            <span className="d">Send to a group at once, each tracked separately.</span>
          </span>
          <span className="tick" aria-hidden="true">✓</span>
        </button>
      </div>

      {mode === 'multi' && multiOk && (
        <label className="field">
          <span>Up to <b>{max}</b> receivers</span>
          <input type="range" min={2} max={serverMax} value={max} onChange={(e) => setMax(+e.target.value)} />
          <span className="muted small">The limit of {serverMax} is set by the server, not by WebRTC.</span>
        </label>
      )}

      <label className="field">
        <span>Room password <span className="muted">(optional)</span></span>
        <input type="password" value={password} maxLength={64} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} />
      </label>
      <details>
        <summary>Advanced</summary>
        <label className="field">
          Chunk size
          <select value={chunk} onChange={(e) => setChunk(+e.target.value)}>
            {CHUNK_CHOICES.map((c) => (
              <option key={c} value={c}>
                {c / 1024} KB{c === DEFAULT_CHUNK ? ' (default)' : ''}
              </option>
            ))}
          </select>
          <span className="muted small">64 KB is a safe starting point. Larger chunks can be faster on good links.</span>
        </label>
      </details>
      {error && <p className="err" role="alert">{error}</p>}
      <button className="btn btn-primary btn-lg btn-block" disabled={busy}>
        {busy ? 'Creating…' : 'Continue'}
      </button>
    </form>
  );
}

function Room({ session, onEnd }) {
  const snap = useStore(session);
  const [copied, setCopied] = useState(false);
  const link = `${location.origin}/r/${snap.roomId}`;
  const single = snap.room?.maxReceivers === 1;

  const warn = (e) => {
    if (snap.active) e.preventDefault();
  };
  useEffect(() => {
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  });

  if (snap.connection === 'closed') {
    return (
      <div className="card narrow">
        <h1>{snap.error ? 'Room unavailable' : 'Room closed'}</h1>
        <p className="muted">{snap.error || 'This sharing session has ended. No new devices can join.'}</p>
        <button className="btn btn-primary" onClick={onEnd}>
          Start a new share
        </button>
      </div>
    );
  }

  async function copy(text, what) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <>
      <div className="roomhead">
        <div>
          <h1>{single ? 'Send to one receiver' : 'Send to multiple receivers'}</h1>
          <span className="chip">{single ? 'Single share' : `Multi share · up to ${snap.room?.maxReceivers ?? '–'}`}</span>
        </div>
        <button
          className="btn btn-danger btn-sm"
          onClick={() => {
            if (confirm('End this share? Receivers will be disconnected.')) {
              session.closeRoom();
              onEnd();
            }
          }}
        >
          End share
        </button>
      </div>

      {snap.connection !== 'online' && <p className="warnbox" role="status">Reconnecting to the server… transfers continue if peers stay connected.</p>}
      {snap.recovered && (
        <p className="warnbox" role="status">
          This page was reloaded, so the browser forgot your file selection. Re-add the same files and receivers will resume from where they stopped.
        </p>
      )}

      <div className="two">
        <div className="col">
          <section className="card" aria-labelledby="files-h">
            <div className="panel-title">
              <span className="num">1</span>
              <h2 id="files-h" className="grow">Choose files</h2>
              {snap.files.length > 0 && <span className="muted small">{snap.files.length} · {formatBytes(snap.totalBytes)}</span>}
            </div>
            <FileUploader compact={snap.files.length > 0} onFiles={(l) => session.addFiles(l)} />
            {snap.files.length > 0 && (
              <ul className="flist">
                {snap.files.map((f) => (
                  <li key={f.id} className="frow">
                    <FileIcon name={f.name} type={f.type} />
                    <div className="grow">
                      <div className="trunc">{f.relPath || f.name}</div>
                      <div className="muted small">
                        {formatBytes(f.size)} · {f.hashed ? 'ready' : `preparing ${Math.round(f.hashProgress * 100)}%`}
                      </div>
                    </div>
                    <button className="iconbtn" onClick={() => session.removeFile(f.id)} aria-label={`Remove ${f.name}`} title="Remove">
                      ✕
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card invite" aria-labelledby="inv">
            <div className="panel-title">
              <span className="num">2</span>
              <h2 id="inv">{single ? 'Invite the receiver' : 'Invite receivers'}</h2>
            </div>
            <QRCode value={link} />
            <div className="codebox">
              <div className="muted small">Room code</div>
              <div className="code" aria-label={`Room code ${snap.roomId.split('').join(' ')}`}>
                {snap.roomId}
              </div>
            </div>
            <div className="row center wrap">
              <button className="btn btn-sm" onClick={() => copy(snap.roomId, 'code')}>
                {copied === 'code' ? 'Copied' : 'Copy code'}
              </button>
              <button className="btn btn-sm" onClick={() => copy(link, 'link')}>
                {copied === 'link' ? 'Copied' : 'Copy link'}
              </button>
              {navigator.share && (
                <button className="btn btn-sm" onClick={() => navigator.share({ title: 'MultiShare', text: `Join my room ${snap.roomId}`, url: link }).catch(() => {})}>
                  Share…
                </button>
              )}
            </div>
            {!single && (
              <div className="row center small">
                <label className="inline">
                  <input type="checkbox" checked={snap.locked} onChange={(e) => session.setLocked(e.target.checked)} /> Lock room (no new joiners)
                </label>
              </div>
            )}
            <p className="muted small">{snap.room?.passwordRequired ? 'Password protected. Share the password separately.' : 'You approve every device before it gets anything.'}</p>
            {!snap.turn && <p className="muted small">No relay configured: devices on strict networks may not connect.</p>}
          </section>
        </div>

        <div className="col">
          <div className="panel-title">
            <span className="num">3</span>
            <h2>{single ? 'Receiver' : 'Receivers'}</h2>
          </div>
          <Transfer snap={snap} session={session} single={single} />
          {!single && (
            <section className="card" aria-labelledby="ctl-h">
              <h2 id="ctl-h">Speed</h2>
              <label className="field">
                <span>Upload limit: <b>{snap.uploadLimit ? `${snap.uploadLimit} MB/s` : 'unlimited'}</b></span>
                <input type="range" min={0} max={50} step={1} value={snap.uploadLimit} onChange={(e) => session.setUploadLimit(+e.target.value)} />
                <span className="muted small">Shared across receivers by priority.</span>
              </label>
            </section>
          )}
          <p className="muted small">Keep this tab open while sending. Closing it pauses delivery; receivers keep their progress.</p>
        </div>
      </div>
    </>
  );
}
