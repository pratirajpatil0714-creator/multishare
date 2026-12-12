import { Routes, Route, Link, NavLink, Navigate } from 'react-router-dom';
import Home from './pages/Home.jsx';
import Sender from './pages/Sender.jsx';
import Receiver from './pages/Receiver.jsx';

export default function App() {
  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-in">
          <Link to="/" className="brand" aria-label="MultiShare home">
            <svg width="28" height="28" viewBox="0 0 64 64" aria-hidden="true">
              <rect width="64" height="64" rx="15" fill="var(--accent)" />
              <circle cx="18" cy="32" r="7" fill="#fff" />
              <circle cx="46" cy="16" r="6" fill="#fff" />
              <circle cx="46" cy="48" r="6" fill="#fff" />
              <path d="M24 30l16-11M24 34l16 11" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
            </svg>
            <span>MultiShare</span>
          </Link>
          <nav className="topnav">
            <NavLink to="/send">Send</NavLink>
            <NavLink to="/receive">Receive</NavLink>
          </nav>
        </div>
      </header>
      <main className="main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/send" element={<Sender />} />
          <Route path="/receive" element={<Receiver />} />
          <Route path="/r/:roomId" element={<Receiver />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <footer className="foot">Files go device-to-device over encrypted WebRTC. The server only helps devices find each other.</footer>
    </div>
  );
}
