const logger = require('../utils/logger');

/** Return every failure in the same JSON shape, without leaking internals. */
function errorHandler(err, _req, res, next) {
  if (res.headersSent) return next(err);

  const status = err.status || err.statusCode || 500;
  const expose = err.expose === true;
  const message = expose ? err.message : 'Internal server error';

  if (status >= 500) logger.error(err.message, { status, code: err.code, stack: err.stack });
  else logger.warn(err.message, { status, code: err.code });

  res.status(status).json({
    status: 'error',
    message,
    error: { message, code: err.code || 'INTERNAL_ERROR' },
  });
}

module.exports = errorHandler;
