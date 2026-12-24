/**
 * Only this app's own pages and the browser extension may use the API.
 *
 * Two checks work together:
 *  - Host: stops other websites reaching a local server through DNS tricks.
 *  - Origin: stops other websites (including previewed apps, which run on
 *    other localhost ports) from sending requests to it.
 */

const config = require('../config');
const { AppError } = require('../utils/errors');

const LOCAL_NAMES = ['localhost', '127.0.0.1', '[::1]'];

function isAllowedHost(host) {
  if (!host) return false;
  const value = host.toLowerCase();
  if (LOCAL_NAMES.some(name => value === `${name}:${config.port}`)) return true;
  if (config.port === 80 && LOCAL_NAMES.includes(value)) return true;
  return config.allowedHosts.some(allowed => value === allowed.toLowerCase());
}

function isAllowedOrigin(origin) {
  if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && isAllowedHost(url.host);
  } catch {
    return false;
  }
}

/** True when a request may be served. Also used for WebSocket upgrades. */
function isTrustedRequest(req) {
  if (!isAllowedHost(req.headers.host)) return false;
  const { origin } = req.headers;
  // Browsers always send Origin on cross-site writes and WebSockets, so a
  // missing Origin means a same-site page load or a local command-line tool.
  return origin === undefined || isAllowedOrigin(origin);
}

function originGuard(req, res, next) {
  if (!isTrustedRequest(req)) {
    return next(new AppError('Request blocked: unknown host or origin.', { status: 403, code: 'FORBIDDEN_ORIGIN' }));
  }

  const { origin } = req.headers;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
}

function pageHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' ws: wss:",
    'frame-src http://localhost:* http://127.0.0.1:*',
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; '));
  next();
}

module.exports = { originGuard, pageHeaders, isTrustedRequest, isAllowedOrigin, isAllowedHost };
