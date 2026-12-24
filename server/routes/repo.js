/** /api/repo: analyze a repository, run it, and follow its progress. */

const express = require('express');
const { runLimiter } = require('../middleware/rateLimiter');
const orchestrator = require('../services/sandboxOrchestrator');
const pipeline = require('../services/pipeline');
const sessions = require('../services/sessionManager');
const aiClient = require('../services/aiClient');
const validate = require('../utils/validate');
const { AppError } = require('../utils/errors');
const { parseGitHubUrl } = require('../utils/github');

const router = express.Router();

function readTarget(body) {
  if (!body || !body.repoUrl) throw new AppError('Missing or invalid "repoUrl" in request body.', { code: 'MISSING_PARAM' });
  return parseGitHubUrl(body.repoUrl);
}

/** Stop work when the browser gives up on a request. */
function requestSignal(req, res) {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

async function requireDocker() {
  const status = await orchestrator.checkDocker();
  if (!status.available) {
    throw new AppError(`Docker is not available: ${status.error}. Start Docker Desktop and try again.`, { status: 503, code: 'DOCKER_UNAVAILABLE' });
  }
}

router.post('/analyze', runLimiter, async (req, res, next) => {
  try {
    const target = readTarget(req.body);
    const result = await pipeline.analyze(target, { overrides: validate.overrides(req.body.overrides), signal: requestSignal(req, res) });
    res.json({
      owner: target.owner,
      repo: target.repo,
      detection: result.detection,
      // The extension asks for confirmation unless we know how to run it.
      confidence: result.plan.source || result.packageNeeded ? (result.plan.source === 'template' ? result.detection.confidence : 'high') : 'low',
      source: result.plan.source,
      stack: result.stack,
      explanation: result.plan.explanation || null,
      notices: result.plan.notices,
      requiredSecrets: result.variables,
      ai: { available: aiClient.isAvailable() },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/run', runLimiter, async (req, res, next) => {
  try {
    const target = readTarget(req.body);
    const mode = validate.mode(req.body.mode);
    const overrides = validate.overrides(req.body.overrides);
    if (mode === 'ai' && !overrides.dockerfile) aiClient.requireAvailable();
    await requireDocker();
    const session = pipeline.start(target, { mode, overrides });
    res.json({ sessionId: session.id, status: 'started' });
  } catch (err) {
    next(err);
  }
});

/** Live progress. Reconnecting clients receive only what they missed. */
router.get('/status/:sessionId', (req, res, next) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) return next(new AppError('Session not found', { status: 404, code: 'NOT_FOUND' }));

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = ({ id, ...event }) => {
    res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
    if (event.type === 'stopped') res.end();
  };

  const last = parseInt(req.headers['last-event-id'] || req.query.after, 10) || 0;
  res.write(`data: ${JSON.stringify({ type: 'status', session: sessions.toPublic(session) })}\n\n`);
  session.events.filter(event => event.id > last).forEach(send);

  session.emitter.on('event', send);
  sessions.touch(session);
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
  res.on('close', () => {
    clearInterval(heartbeat);
    session.emitter.off('event', send);
  });
});

module.exports = { router, readTarget, requestSignal, requireDocker };
