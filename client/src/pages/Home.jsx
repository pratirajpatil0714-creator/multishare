import { Link } from 'react-router-dom';
import { detectCapabilities } from '../services/device.js';
import { IconSend, IconReceive } from '../components/Icons.jsx';

export default function Home() {
  const caps = detectCapabilities();
  return (
    <div className="home">
      <section className="hero">
        <h1>Share files with one person or many</h1>
        <p className="lead">Straight from your browser to theirs. No account, no upload, nothing to install.</p>
      </section>

      {!caps.webrtc && <p className="card err">This browser doesn’t support WebRTC, so MultiShare can’t run here. Try a current Chrome, Edge, Firefox or Safari.</p>}
      {caps.webrtc && !caps.secure && (
        <p className="warnbox small" style={{ maxWidth: 760, margin: '0 auto 1rem' }}>
          This page isn’t served over HTTPS, so the camera QR scanner and disk-backed storage are unavailable. Transfers still work.
        </p>
      )}

      <div className="choose">
        <Link to="/send" className="tile">
          <span className="tile-icon"><IconSend /></span>
          <h2>Send</h2>
          <p>Pick files or a folder, then send to one receiver or many at once.</p>
          <span className="tile-go">Start sending →</span>
        </Link>
        <Link to="/receive" className="tile">
          <span className="tile-icon"><IconReceive /></span>
          <h2>Receive</h2>
          <p>Scan a QR code or enter the 6-character code you were given.</p>
          <span className="tile-go">Join a room →</span>
        </Link>
      </div>

      <h2 className="sec-title">How it works</h2>
      <div className="how">
        {[
          ['Choose', 'One receiver or multiple receivers.'],
          ['Add files', 'Files or whole folders.'],
          ['Invite', 'Share the QR code or room code.'],
          ['Approve', 'Only devices you approve get files.'],
        ].map(([t, d], i) => (
          <div key={t}>
            <span className="num">{i + 1}</span>
            <div>
              <b>{t}</b>
              <div className="muted small">{d}</div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
