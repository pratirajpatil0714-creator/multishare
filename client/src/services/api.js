export const SERVER_URL = import.meta.env.VITE_SERVER_URL || '';

async function call(path, method = 'GET', body) {
  let res;
  try {
    res = await fetch(`${SERVER_URL}/api${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Cannot reach the MultiShare server. Check your connection.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return json;
}

export const api = {
  ice: () => call('/ice'),
  createRoom: (opts) => call('/rooms', 'POST', opts),
  getRoom: (id) => call(`/rooms/${encodeURIComponent(id)}`),
  joinRoom: (id, body) => call(`/rooms/${encodeURIComponent(id)}/join`, 'POST', body),
};

// ---- per-tab identity & session persistence ---------------------------------------------------
// sessionStorage: survives reloads and "restore closed tab", and keeps two tabs on one device distinct.
const ss = {
  get(k) {
    try {
      return JSON.parse(sessionStorage.getItem(k) || 'null');
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      sessionStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  },
  del(k) {
    try {
      sessionStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  },
};

export function tabId() {
  let id = ss.get('ms.tab');
  if (!id) {
    id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    ss.set('ms.tab', id);
  }
  return id;
}
export const senderSessionStore = {
  load: () => ss.get('ms.sender'),
  save: (v) => ss.set('ms.sender', v),
  clear: () => ss.del('ms.sender'),
};
export const receiverSessionStore = {
  load: (roomId) => ss.get(`ms.recv.${roomId}`),
  save: (roomId, v) => ss.set(`ms.recv.${roomId}`, v),
  clear: (roomId) => ss.del(`ms.recv.${roomId}`),
};

export function deviceNameDefault() {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${os} · ${br}`;
}
