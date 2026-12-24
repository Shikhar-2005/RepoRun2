/** /api/sessions and /api/session: list, inspect and stop sessions. */

const express = require('express');
const sessions = require('../services/sessionManager');
const { AppError } = require('../utils/errors');

const router = express.Router();

function find(req) {
  const session = sessions.get(req.params.id);
  if (!session) throw new AppError('Session not found', { status: 404, code: 'NOT_FOUND' });
  return session;
}

router.get('/', (_req, res) => res.json({ sessions: sessions.listAll() }));

router.get('/:id', (req, res, next) => {
  try {
    const session = find(req);
    sessions.touch(session);
    res.json({ session: sessions.toPublic(session) });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const session = find(req);
    await sessions.stop(session);
    res.json({ status: 'stopped', sessionId: session.id });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
