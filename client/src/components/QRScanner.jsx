import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

/** Camera QR scanner. Uses the native BarcodeDetector when present, jsQR otherwise. Needs HTTPS (or localhost). */
export default function QRScanner({ onResult, onClose }) {
  const video = useRef(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    let stop = false;
    let stream;
    let raf;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (stop) return stream.getTracks().forEach((t) => t.stop());
        const v = video.current;
        v.srcObject = stream;
        await v.play();
        const detector = 'BarcodeDetector' in window ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const scan = async () => {
          if (stop) return;
          if (v.readyState >= 2) {
            let text = null;
            try {
              if (detector) text = (await detector.detect(v))[0]?.rawValue;
              else {
                canvas.width = v.videoWidth;
                canvas.height = v.videoHeight;
                ctx.drawImage(v, 0, 0);
                const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
                text = jsQR(img.data, img.width, img.height)?.data;
              }
            } catch {
              /* keep scanning */
            }
            if (text) return onResult(text);
          }
          raf = setTimeout(scan, 150);
        };
        scan();
      } catch (e) {
        setErr(e?.name === 'NotAllowedError' ? 'Camera permission was denied.' : 'Could not start the camera.');
      }
    })();
    return () => {
      stop = true;
      clearTimeout(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onResult]);

  return (
    <div className="scanner" role="dialog" aria-label="Scan QR code">
      {err ? <p className="err">{err} Type the room code instead.</p> : <video ref={video} playsInline muted />}
      <button type="button" className="btn" onClick={onClose}>
        Close scanner
      </button>
    </div>
  );
}

/** Accepts a full invite link or a bare code. */
export function parseRoomCode(text) {
  const m = String(text).match(/\/r\/([A-Za-z0-9]{6})\b/) || String(text).trim().match(/^([A-Za-z0-9]{6})$/);
  return m ? m[1].toUpperCase() : null;
}
