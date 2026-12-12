import { saveAs } from './saveAs.js';

// ---- screen wake lock: stops phones sleeping mid-transfer ------------------------------------
let lock = null;
let wanted = false;
export async function holdAwake(on) {
  wanted = on;
  try {
    if (on && !lock && 'wakeLock' in navigator) {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => (lock = null));
    } else if (!on && lock) {
      await lock.release();
      lock = null;
    }
  } catch {
    /* denied or unsupported: not fatal */
  }
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wanted && !lock) holdAwake(true);
  });
}

export function detectCapabilities() {
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  return {
    webrtc: typeof RTCPeerConnection !== 'undefined',
    secure,
    opfs: secure && !!navigator.storage?.getDirectory,
    wakeLock: 'wakeLock' in navigator,
    camera: secure && !!navigator.mediaDevices?.getUserMedia,
    share: !!navigator.share,
    folder: typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype,
  };
}

export { saveAs };
