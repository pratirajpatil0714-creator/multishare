import ReceiverCard from '../components/ReceiverCard.jsx';
import { formatBytes, formatSpeed } from '../utils/format.js';

/** Every connected receiver with its own progress, speed, status and controls. `single` simplifies it for a 1:1 share. */
export default function Transfer({ snap, session, single = false }) {
  const actions = {
    approve: session.approve,
    reject: session.reject,
    remove: session.remove,
    pause: session.pause,
    cancelReceiver: session.cancelReceiver,
    cancelFile: session.cancelFile,
    setPriority: (id, lvl) => session.setPriority(id, lvl),
  };
  const live = snap.receivers.filter((r) => r.approval === 'approved' && r.transfer?.connected);
  const totalSpeed = live.reduce((a, r) => a + (r.transfer?.speed || 0), 0);
  const sent = live.reduce((a, r) => a + (r.transfer?.bytesDone || 0), 0);
  const shown = snap.receivers.filter((r) => !single || (r.approval !== 'rejected' && r.approval !== 'removed'));

  return (
    <section aria-labelledby="rcv-h">
      <h2 id="rcv-h" className="small muted" style={{ fontWeight: 600, marginBottom: '.5rem' }}>
        {single ? 'Waiting for one device to join' : `${snap.receivers.filter((r) => r.approval !== 'rejected' && r.approval !== 'removed').length} of ${snap.room?.maxReceivers ?? '–'} joined`}
      </h2>

      {!single && (snap.pending > 1 || live.length > 1) && (
        <div className="row wrap">
          {snap.pending > 1 && (
            <button className="btn btn-sm btn-primary" onClick={session.approveAll}>
              Approve all ({snap.pending})
            </button>
          )}
          {live.length > 1 && (
            <>
              <button className="btn btn-sm" onClick={() => session.pauseAll(true)}>Pause all</button>
              <button className="btn btn-sm" onClick={() => session.pauseAll(false)}>Resume all</button>
            </>
          )}
        </div>
      )}

      {!single && live.length > 1 && (
        <p className="summary small muted" aria-live="polite">
          <span>{formatSpeed(totalSpeed)} total</span>
          <span>{formatBytes(sent)} delivered to {live.length} devices</span>
        </p>
      )}

      {shown.length === 0 ? (
        <div className="card empty">
          <div className="pulse" aria-hidden="true" />
          <p><b>{single ? 'Waiting for the receiver…' : 'Waiting for receivers…'}</b></p>
          <p className="muted small">Ask {single ? 'them' : 'them'} to scan the QR code or enter the room code. You’ll approve each device before anything is sent.</p>
        </div>
      ) : (
        <ul className="list">
          {shown.map((r) => (
            <ReceiverCard key={r.receiverId} r={r} files={snap.files} actions={actions} single={single} />
          ))}
        </ul>
      )}
    </section>
  );
}
