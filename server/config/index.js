const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const env = process.env;

function int(name, fallback) {
  const value = parseInt(env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function list(name) {
  return (env[name] || '').split(',').map(item => item.trim()).filter(Boolean);
}

const port = int('PORT', 3333);
const dataDir = env.DATA_DIR || path.join(__dirname, '..', '.runtime', String(port));

module.exports = {
  // ── Server ──
  port,
  // Local only by default: this server can start containers on your machine.
  host: env.HOST || '127.0.0.1',
  allowedHosts: list('ALLOWED_HOSTS'),

  // ── Sessions ──
  sessionTimeoutMinutes: int('SESSION_TIMEOUT_MINUTES', 30),
  maxSessions: int('MAX_SESSIONS', 10),

  // ── Container limits ──
  maxContainerMemory: env.MAX_CONTAINER_MEMORY || '1g',
  maxContainerCpu: parseFloat(env.MAX_CONTAINER_CPU) || 1.0,
  maxContainerPids: int('MAX_CONTAINER_PIDS', 512),
  portRangeStart: int('PORT_RANGE_START', 10000),
  portRangeEnd: int('PORT_RANGE_END', 11000),

  // ── Build and start ──
  maxBuildAttempts: int('MAX_BUILD_ATTEMPTS', 3),
  buildTimeoutMs: int('BUILD_TIMEOUT_SECONDS', 900) * 1000,
  startTimeoutMs: int('START_TIMEOUT_SECONDS', 90) * 1000,

  // ── Repository limits ──
  maxRepoSizeMB: int('MAX_REPO_SIZE_MB', 500),
  cloneTimeoutMs: int('CLONE_TIMEOUT_MS', 120000),
  githubToken: env.GITHUB_TOKEN || null,

  // ── Rate limiting ──
  rateLimitWindowMs: int('RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000),
  rateLimitMaxRequests: int('RATE_LIMIT_MAX_REQUESTS', 1500),
  runLimitMax: int('RUN_LIMIT_MAX', 20),

  // ── AI service (optional) ──
  ai: {
    apiKey: env.AI_API_KEY || '',
    baseUrl: (env.AI_BASE_URL || '').replace(/\/+$/, ''),
    model: env.AI_MODEL || '',
    timeoutMs: int('AI_TIMEOUT_SECONDS', 120) * 1000,
  },

  // ── Paths ──
  cloneDir: path.join(dataDir, 'clones'),
  cacheDir: env.CACHE_DIR || path.join(__dirname, '..', '.cache'),
};
