import { useState } from 'react';
import ProgressBar from './ProgressBar.jsx';
import { formatBytes, formatSpeed, formatEta } from '../utils/format.js';

const ROUTE = { lan: 'Same network', direct: 'Direct', relay: 'Relayed (TURN)' };
const TONE = { Completed: 'ok', Failed: 'bad', Rejected: 'bad', Removed: 'bad', Disconnected: 'warn', Paused: 'warn', 'Pending approval': 'warn' };

/** One receiver, managed independently: approve/reject, pause/resume, cancel, priority, remove. */
export default function ReceiverCard({ r, files, actions, single = false }) {
  const [open, setOpen] = useState(false);
  const t = r.transfer;
  const pending = r.approval === 'pending';
  const gone = r.approval === 'rejected' || r.approval === 'removed';
  const live = r.approval === 'approved';

  return (
    <li className="card rcard">
      <div className="rcard-head">
        <span className="avatar" aria-hidden="true">{(r.deviceName || '?').trim().charAt(0).toUpperCase()}</span>
        <div className="grow">
          <strong className="rname">{r.deviceName}</strong>
          <div className="muted small">
            {r.net ? `${ROUTE[r.net.route]}${r.net.rtt != null ? ` · ${r.net.rtt} ms` : ''}` : live ? 'Measuring connection…' : ' '}
          </div>
        </div>
        <span className={`badge badge-${TONE[r.status] || 'info'}`}>{r.status}</span>
      </div>

      {pending && (
        <div className="row">
          <button className="btn btn-primary" onClick={() => actions.approve(r.receiverId)}>
            Accept
          </button>
          <button className="btn btn-danger" onClick={() => actions.reject(r.receiverId)}>
            Reject
          </button>
        </div>
      )}

      {live && t && t.wanted > 0 && (
        <>
          <ProgressBar value={t.progress} label={`${r.deviceName} progress`} tone={r.status === 'Completed' ? 'ok' : 'accent'} />
          <div className="stats small">
            <span>
              {formatBytes(t.bytesDone)} / {formatBytes(t.bytesTotal)}
            </span>
            <span>{Math.round(t.progress * 100)}%</span>
            <span>{formatSpeed(t.speed)}</span>
            <span>ETA {formatEta(t.eta)}</span>
            <span>
              {t.finished}/{t.wanted} files
            </span>
          </div>
        </>
      )}
      {live && t?.failed && <p className="err small">{t.failed}</p>}
      {live && t?.receiverPaused && <p className="muted small">The receiver paused this transfer.</p>}

      {live && (
        <div className="row wrap">
          <button className="btn btn-sm" onClick={() => actions.pause(r.receiverId, !t?.paused)} disabled={!t?.connected}>
            {t?.paused ? 'Resume' : 'Pause'}
          </button>
          <button className="btn btn-sm" onClick={() => actions.cancelReceiver(r.receiverId)} disabled={!t?.connected || !t?.wanted}>
            Cancel transfer
          </button>
          {!single && (
          <label className="small inline">
            Priority
            <select value={r.priority} onChange={(e) => actions.setPriority(r.receiverId, e.target.value)}>
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </label>
          )}
          <button className="btn btn-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? 'Hide files' : 'File details'}
          </button>
          <button className="btn btn-sm btn-danger" onClick={() => actions.remove(r.receiverId)}>
            Remove
          </button>
        </div>
      )}
      {gone && <p className="muted small">This device has no access to your files.</p>}

      {open && t && (
        <ul className="flist">
          {files.map((f) => {
            const pf = t.perFile[f.id];
            return (
              <li key={f.id}>
                <div className="between small">
                  <span className="trunc">{f.relPath ? `${f.relPath}` : f.name}</span>
                  <span>
                    {pf ? pf.state : 'not requested'}
                    {pf && pf.state === 'sending' ? ` · ${Math.round((pf.bytes / (pf.size || 1)) * 100)}%` : ''}
                  </span>
                </div>
                {pf && (pf.state === 'sending' || pf.state === 'queued') && <ProgressBar value={pf.bytes / (pf.size || 1)} label={f.name} />}
                {pf && (pf.state === 'sending' || pf.state === 'queued') && (
                  <button className="link small" onClick={() => actions.cancelFile(r.receiverId, f.id)}>
                    Cancel this file
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}
