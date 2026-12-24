/**
 * /api/analyze and /api/deploy: the two-step API.
 *
 * Analyze returns the plan and the environment variables it needs. Deploy
 * builds and runs a Dockerfile, and answers once the app is up or has failed.
 */

const express = require('express');
const { runLimiter } = require('../middleware/rateLimiter');
const pipeline = require('../services/pipeline');
const sessions = require('../services/sessionManager');
const aiClient = require('../services/aiClient');
const validate = require('../utils/validate');
const { AppError } = require('../utils/errors');
const { readTarget, requestSignal, requireDocker } = require('./repo');

const router = express.Router();

router.post('/analyze', runLimiter, async (req, res, next) => {
  try {
    const target = readTarget(req.body);
    const mode = validate.mode(req.body.mode);
    if (mode === 'ai') aiClient.requireAvailable();
    const overrides = validate.overrides(req.body.overrides);
    const { detection, variables, plan, stack, fileTree, packageNeeded, selectedPackage } = await pipeline.analyze(target, { mode, overrides, signal: requestSignal(req, res) });
    const envDetails = variables.filter(item => !item.autoProvision);

    res.json({
      status: 'analyzed',
      data: {
        detected_stack: stack,
        required_envs: envDetails.filter(item => item.required).map(item => item.name),
        build_command_explanation: plan.explanation || '',
        dockerfile: plan.dockerfile || '',
        fileTree,
        source: plan.source,
        notices: plan.notices,
        env_details: envDetails,
        services: detection.services,
        confidence: detection.confidence,
        requires_gpu: detection.requiresGpu,
        packages: detection.monorepoPackages || [],
        selected_package: selectedPackage,
        package_needed: packageNeeded,
        start_command: detection.startCommand,
        start_command_needed: !plan.source && !packageNeeded,
        ai_available: aiClient.isAvailable(),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.post('/deploy', runLimiter, async (req, res, next) => {
  try {
    const { body } = req;
    if (!body || !body.repoUrl || !body.dockerfile) {
      throw new AppError('Missing "repoUrl" or "dockerfile" in request body.', { code: 'MISSING_PARAM' });
    }
    const target = readTarget(body);
    const overrides = validate.overrides({ dockerfile: body.dockerfile, envVars: body.envVars, selectedPackage: body.selectedPackage, source: 'ai' });
    await requireDocker();

    const session = pipeline.start(target, { overrides, interactive: false });
    res.on('close', () => { if (!res.writableEnded) sessions.stop(session).catch(() => {}); });
    await session.pipeline;

    const failed = session.status === 'error';
    if (failed && session.attempts === 0) throw new AppError(session.error, { status: 502, code: 'DEPLOY_FAILED' });
    const built = !failed || (session.healHistory.length ? session.healHistory[session.healHistory.length - 1].stage === 'start' : false);
    res.json({
      status: failed ? 'failed' : 'success',
      data: {
        dockerfile: session.dockerfile,
        imageTag: session.runtime.image,
        attempts: session.attempts,
        healHistory: session.healHistory,
        lastError: failed ? session.lastError || session.error : null,
        containerName: session.containerId ? session.containerId.slice(0, 12) : null,
        containerPort: session.ports ? session.ports.host : null,
        containerError: failed && built ? session.error : null,
        previewUrl: session.previewUrl,
        sessionId: session.id,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
