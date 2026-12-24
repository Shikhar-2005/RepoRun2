const { rateLimit } = require('express-rate-limit');
const config = require('../config');

function limiter(windowMs, max, message) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: 'error', message, error: { message, code: 'RATE_LIMITED' } },
  });
}

/** All API calls. High enough for the dashboard's regular refreshes. */
const globalLimiter = limiter(
  config.rateLimitWindowMs,
  config.rateLimitMaxRequests,
  'Too many requests. Please try again later.',
);

/** Calls that clone, build or use the AI service. */
const runLimiter = limiter(
  5 * 60 * 1000,
  config.runLimitMax,
  'Run limit reached. Please wait a few minutes before starting another.',
);

module.exports = { globalLimiter, runLimiter };
