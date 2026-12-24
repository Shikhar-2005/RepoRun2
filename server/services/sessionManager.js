/**
 * Session Manager: tracks each run from clone to shutdown, including its
 * progress events, open questions and cleanup.
 */

const crypto = require('crypto');
const { EventEmitter } = require('events');
const config = require('../config');
const logger = require('../utils/logger');
const { AppError, StoppedError } = require('../utils/errors');

const FINISHED = new Set(['error', 'stopped', 'completed']);
const MAX_EVENTS = 3000;

const sessions = new Map();

function create(target) {
  if (sessions.size >= config.maxSessions && !evictFinished()) {
    throw new AppError(`All ${config.maxSessions} sessions are in use. Stop one from the dashboard first.`, { status: 429, code: 'MAX_SESSIONS' });
  }

  const now = new Date().toISOString();
  const session = {
    id: crypto.randomUUID(),
    owner: target.owner,
    repo: target.repo,
    repoKey: `${target.owner}/${target.repo}`,
    status: 'created',
    createdAt: now,
    lastActivityAt: now,
    previewUrl: null,
    ports: null,
    containerId: null,
    error: null,
    notice: null,
    stack: null,
    source: null,
    dockerfile: null,
    explanation: null,
    attempts: 0,
    healHistory: [],
    pendingResolutions: [],

    // Private: never sent to the browser.
    clonePath: null,
    runtime: null,
    secrets: [],
    events: [],
    nextEventId: 1,
    emitter: new EventEmitter().setMaxListeners(0),
    controller: new AbortController(),
    question: null,
    stopping: null,
    pipeline: null,
  };
  sessions.set(session.id, session);
  logger.info('Session created', { sessionId: session.id, repo: session.repoKey });
  return session;
}

function get(sessionId) {
  return sessions.get(sessionId) || null;
}

function touch(session) {
  session.lastActivityAt = new Date().toISOString();
}

/** The fields that are safe to send to the browser. */
function toPublic(session) {
  return {
    id: session.id,
    owner: session.owner,
    repo: session.repo,
    repoKey: session.repoKey,
    status: session.status,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    previewUrl: session.previewUrl,
    terminalUrl: session.containerId ? `/ws/terminal?sessionId=${session.id}` : null,
    ports: session.ports,
    containerId: session.containerId,
    error: session.error,
    notice: session.notice,
    stack: session.stack,
    source: session.source,
    dockerfile: session.dockerfile,
    explanation: session.explanation,
    attempts: session.attempts,
    healHistory: session.healHistory,
    pendingResolutions: session.pendingResolutions,
  };
}

function listAll() {
  return [...sessions.values()].map(toPublic).reverse();
}

/** Replace any secret values the user entered before text leaves the server. */
function redact(session, text) {
  let result = String(text);
  for (const secret of session.secrets) result = result.split(secret).join('[hidden]');
  return result;
}

function addSecrets(session, envVars = {}) {
  for (const value of Object.values(envVars)) {
    // Very short values ("1", "true") would blank out ordinary text.
    if (value.length >= 6 && !session.secrets.includes(value)) session.secrets.push(value);
  }
  session.secrets.sort((a, b) => b.length - a.length);
}

/** Record a progress event so that late or reconnecting pages can catch up. */
function emit(session, event) {
  const stored = { ...event, id: session.nextEventId++ };
  if (typeof stored.message === 'string') stored.message = redact(session, stored.message).slice(0, 4000);
  session.events.push(stored);
  if (session.events.length > MAX_EVENTS) {
    const oldestLog = session.events.findIndex(item => item.type.endsWith('_log'));
    session.events.splice(Math.max(oldestLog, 0), 1);
  }
  session.emitter.emit('event', stored);
}

function update(session, status, data = {}) {
  if (session.stopping) return;
  Object.assign(session, data, { status });
  touch(session);
}

/** Pause until the user answers. Resolves with their answers. */
function ask(session, resolutions) {
  if (session.controller.signal.aborted) return Promise.reject(new StoppedError());
  return new Promise((resolve, reject) => {
    session.question = { resolve, reject };
    update(session, 'waiting_for_input', { pendingResolutions: resolutions });
    emit(session, { type: 'resolution_needed', resolutions });
  });
}

function answer(session, answers) {
  if (!session.question) {
    throw new AppError('This session is not waiting for input.', { status: 409, code: 'INVALID_STATE' });
  }
  const { resolve } = session.question;
  session.question = null;
  update(session, 'resuming', { pendingResolutions: [] });
  emit(session, { type: 'resolution_done' });
  resolve(answers);
}

/** Stop everything a session started. Safe to call more than once. */
function stop(session, reason = 'Session stopped') {
  if (!session.stopping) session.stopping = doStop(session, reason);
  return session.stopping;
}

async function doStop(session, reason) {
  session.controller.abort();
  if (session.question) {
    session.question.reject(new StoppedError());
    session.question = null;
  }
  // Let the pipeline unwind first so that it cannot start anything new.
  if (session.pipeline) await session.pipeline.catch(() => {});

  const orchestrator = require('./sandboxOrchestrator');
  const repoFetcher = require('./repoFetcher');
  await orchestrator.stopRuntime(session.runtime);
  await repoFetcher.cleanup(session.clonePath);

  session.status = 'stopped';
  emit(session, { type: 'stopped', message: reason });
  sessions.delete(session.id);
  logger.info('Session stopped', { sessionId: session.id, reason });
}

function evictFinished() {
  const finished = [...sessions.values()]
    .filter(session => FINISHED.has(session.status))
    .sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt))[0];
  if (!finished) return false;
  sessions.delete(finished.id);
  stop(finished, 'Replaced by a newer session').catch(() => {});
  return true;
}

/** Stop sessions nobody has used for a while. */
async function cleanupExpired(now = Date.now()) {
  const orchestrator = require('./sandboxOrchestrator');
  const timeoutMs = config.sessionTimeoutMinutes * 60 * 1000;

  for (const session of [...sessions.values()]) {
    if (session.stopping) continue;
    // Using the previewed app counts as activity, not only using our pages.
    if (session.status === 'ready' && await orchestrator.hasNewTraffic(session.runtime)) touch(session);
    if (now - Date.parse(session.lastActivityAt) > timeoutMs) {
      await stop(session, `Stopped after ${config.sessionTimeoutMinutes} minutes without activity`);
    }
  }
}

async function stopAll() {
  await Promise.allSettled([...sessions.values()].map(session => stop(session, 'Server is shutting down')));
}

module.exports = {
  FINISHED, create, get, listAll, toPublic, touch, redact, addSecrets,
  emit, update, ask, answer, stop, stopAll, cleanupExpired,
};
