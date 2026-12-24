/** /api/resolution: read and answer a paused session's questions. */

const express = require('express');
const sessions = require('../services/sessionManager');
const validate = require('../utils/validate');
const { AppError } = require('../utils/errors');

const router = express.Router();

function find(req) {
  const session = sessions.get(req.params.sessionId);
  if (!session) throw new AppError('Session not found', { status: 404, code: 'NOT_FOUND' });
  return session;
}

router.get('/:sessionId', (req, res, next) => {
  try {
    const session = find(req);
    res.json({ sessionId: session.id, status: session.status, pendingResolutions: session.pendingResolutions });
  } catch (err) {
    next(err);
  }
});

router.post('/:sessionId', (req, res, next) => {
  try {
    const session = find(req);
    const answers = validate.answers(req.body && req.body.resolutions, session.pendingResolutions);
    sessions.answer(session, answers);
    res.json({ status: 'resuming', sessionId: session.id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
