/**
 * RepoRun2 server
 *
 *   /            homepage: analyze, fill in variables, build and run
 *   /dashboard   sessions, live preview and terminal
 *   /api         JSON API used by the pages and the browser extension
 */

const express = require('express');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');

const config = require('./config');
const logger = require('./utils/logger');
const { AppError } = require('./utils/errors');
const { globalLimiter } = require('./middleware/rateLimiter');
const { originGuard, pageHeaders, isTrustedRequest } = require('./middleware/security');
const errorHandler = require('./middleware/errorHandler');
const aiClient = require('./services/aiClient');
const cacheManager = require('./services/cacheManager');
const orchestrator = require('./services/sandboxOrchestrator');
const repoFetcher = require('./services/repoFetcher');
const sessions = require('./services/sessionManager');

const { version } = require('./package.json');
const ROOT = path.join(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');

/** @param {Promise} ready  Settles once leftovers from an earlier run are gone. */
function createApp({ ready = Promise.resolve() } = {}) {
  const app = express();
  app.disable('x-powered-by');

  // ── API ──
  const api = express.Router();
  api.use(originGuard, globalLimiter, express.json({ limit: '2mb' }));

  api.get('/health', async (_req, res) => {
    res.json({
      status: 'ok',
      version,
      uptime: process.uptime(),
      docker: await orchestrator.checkDocker(),
      ai: { available: aiClient.isAvailable() },
      cacheStats: cacheManager.getStats(),
    });
  });
  api.delete('/cache', (_req, res) => {
    cacheManager.clear();
    res.json({ status: 'cleared' });
  });
  api.use((req, _res, next) => (req.method === 'POST' ? ready.then(() => next(), next) : next()));
  api.use('/repo', require('./routes/repo').router);
  api.use(['/sessions', '/session'], require('./routes/session'));
  api.use('/resolution', require('./routes/resolution'));
  api.use('/', require('./routes/deploy'));
  api.use((_req, _res, next) => next(new AppError('Not found', { status: 404, code: 'NOT_FOUND' })));
  app.use('/api', api);

  // ── Pages ──
  app.use(pageHeaders);
  const vendor = (route, file) => app.get(`/vendor/${route}`, (_req, res) => res.sendFile(require.resolve(file)));
  vendor('xterm.js', '@xterm/xterm/lib/xterm.js');
  vendor('xterm.css', '@xterm/xterm/css/xterm.css');
  vendor('addon-fit.js', '@xterm/addon-fit/lib/addon-fit.js');
  app.use('/dashboard', express.static(path.join(ROOT, 'dashboard')));
  app.use(express.static(FRONTEND));
  app.get('*', (_req, res) => res.sendFile(path.join(FRONTEND, 'index.html')));

  app.use(errorHandler);
  return app;
}

/** Browser terminal: ws://…/ws/terminal?sessionId=… */
function attachTerminalServer(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const reject = (status) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); };
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return reject('400 Bad Request'); }
    if (url.pathname !== '/ws/terminal') return reject('404 Not Found');
    if (!isTrustedRequest(req)) return reject('403 Forbidden');

    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = sessions.get(url.searchParams.get('sessionId'));
      if (!session || !session.containerId) return ws.close(4001, 'This session has no running container');
      sessions.touch(session);
      ws.on('error', () => {});
      orchestrator.attachTerminal(session.containerId, ws, { onActivity: () => sessions.touch(session) }).catch((err) => {
        logger.warn('Terminal could not start', { sessionId: session.id, error: err.message });
        ws.close(4002, 'This container has no shell');
      });
    });
  });
  return wss;
}

async function start() {
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  const server = http.createServer(createApp({ ready }));
  attachTerminalServer(server);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  logger.info('RepoRun2 is running', { page: `http://localhost:${config.port}`, dashboard: `http://localhost:${config.port}/dashboard`, ai: aiClient.isAvailable() });
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host)) {
    logger.warn('The server is reachable from other devices. Anyone who can open it can run containers on this computer.');
  }

  // Only safe once the port is ours: leftovers are matched by port number.
  await Promise.allSettled([orchestrator.cleanupLeftovers(), repoFetcher.cleanupAll()]);
  markReady();
  const timer = setInterval(() => sessions.cleanupExpired().catch(err => logger.warn('Cleanup failed', { error: err.message })), 60 * 1000);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    logger.info('Stopping sessions…');
    clearInterval(timer);
    server.close();
    setTimeout(() => process.exit(1), 30000).unref();
    await sessions.stopAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    logger.error(err.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set another PORT in server/.env.` : err.message);
    process.exit(1);
  });
}

module.exports = { createApp, attachTerminalServer, start };
