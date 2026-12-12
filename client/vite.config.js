import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev: the browser talks only to Vite; /api and /socket.io are proxied to the Node server,
// so no CORS setup is needed and phones on the LAN just open http://<laptop-ip>:5173.
const target = process.env.VITE_PROXY_TARGET || 'http://localhost:4000';
export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    proxy: {
      '/api': target,
      '/socket.io': { target, ws: true },
    },
  },
  worker: { format: 'es' },
  build: { target: 'es2022' },
});
