/** An error whose message is safe and useful to show to the user. */
class AppError extends Error {
  constructor(message, { status = 400, code = 'BAD_REQUEST', ...details } = {}) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.expose = true;
    Object.assign(this, details);
  }
}

/** Thrown inside a pipeline when the user stops the session. */
class StoppedError extends AppError {
  constructor(message = 'Session stopped') {
    super(message, { status: 409, code: 'STOPPED' });
  }
}

module.exports = { AppError, StoppedError };
