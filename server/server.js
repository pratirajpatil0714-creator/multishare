import http from 'node:http';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { Server } from 'socket.io';
import { config } from './config.js';
import { roomRouter } from './controllers/roomController.js';
import { registerSignaling } from './sockets/signaling.js';
import { createLimiter, httpRateLimit } from './middleware/validation.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1); // correct client IP behind a reverse proxy / PaaS
  app.use(helmet());
  app.use(cors({ origin: config.clientOrigin }));
  app.use(express.json({ limit: '4kb' })); // reject oversized payloads
  app.use('/api', httpRateLimit(createLimiter(config.httpRateLimit)));

  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use('/api', roomRouter());

  app.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'Server error.' : 'Bad request.' });
  });
  return app;
}

export function createServer() {
  const app = createApp();
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: config.clientOrigin },
    maxHttpBufferSize: 32 * 1024, // signaling only; blocks file-sized payloads
    pingInterval: 10_000,
    pingTimeout: 15_000,
  });
  registerSignaling(io);
  return { app, server, io };
}


if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { server } = createServer();

  const port = process.env.PORT || config.port;

  server.listen(port, '0.0.0.0', () => {
    console.log(`MultiShare signaling server on :${port}`);
  });
}
