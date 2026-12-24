/**
 * Pipeline: takes a session from a GitHub link to a running app.
 *
 *   clone → detect → plan → build → run
 *
 * When something is missing it pauses with a question. When a build or start
 * fails and AI is set up, it repairs the Dockerfile and tries again.
 */

const config = require('../config');
const logger = require('../utils/logger');
const { AppError, StoppedError } = require('../utils/errors');
const sessions = require('./sessionManager');
const repoFetcher = require('./repoFetcher');
const planner = require('./planner');
const aiClient = require('./aiClient');
const cache = require('./cacheManager');
const orchestrator = require('./sandboxOrchestrator');

function cacheKey(target) {
  return `${target.owner}/${target.repo}${target.treePath ? `/tree/${target.treePath}` : ''}`.toLowerCase();
}

/**
 * Start a session in the background.
 * @param {Object} options { mode: 'auto'|'ai', overrides, interactive }
 *   With interactive off, questions are skipped instead of asked.
 */
function start(target, options = {}) {
  const session = sessions.create(target);
  session.runtime = orchestrator.createRuntime(session.id);
  session.pipeline = execute(session, target, { mode: 'auto', overrides: {}, interactive: true, ...options })
    .catch((err) => {
      if (err instanceof StoppedError || session.controller.signal.aborted) return;
      logger.error('Pipeline failed', { sessionId: session.id, code: err.code, error: sessions.redact(session, err.message) });
      fail(session, err.expose ? err.message : 'Something went wrong while running this repository. See the server log for details.');
    })
    .then(() => tidy(session));
  return session;
}

/** Free whatever a finished or failed run no longer needs. */
async function tidy(session) {
  if (session.stopping) return;
  if (session.status === 'error' || session.status === 'completed') await orchestrator.stopRuntime(session.runtime);
  // Compose projects may still use files from the clone while they run.
  if (session.status !== 'ready' || !session.runtime.composeProject) await repoFetcher.cleanup(session.clonePath);
}

function fail(session, message) {
  const text = sessions.redact(session, message);
  sessions.update(session, 'error', { error: text });
  sessions.emit(session, { type: 'error', message: text });
}

async function execute(session, target, { mode, overrides, interactive }) {
  const { signal } = session.controller;
  const step = (name, status, extra = {}) => sessions.emit(session, { type: 'step', step: name, status, ...extra });
  const log = message => sessions.emit(session, { type: 'build_log', message });
  const runLog = message => sessions.emit(session, { type: 'run_log', message });
  const notice = (message) => {
    session.notice = message;
    sessions.emit(session, { type: 'notice', message });
  };

  const choices = { ...overrides, envVars: { ...overrides.envVars } };
  sessions.addSecrets(session, choices.envVars);

  // ── Clone ──
  step('clone', 'running', { message: 'Cloning repository…' });
  sessions.update(session, 'cloning');
  const clone = await repoFetcher.cloneRepo(target, { signal });
  session.clonePath = clone.rootPath;
  step('clone', 'done');

  // ── Detect ──
  step('detect', 'running', { message: 'Detecting tech stack…' });
  sessions.update(session, 'detecting');
  const key = cacheKey(target);
  const cached = mode === 'ai' || choices.dockerfile ? null : cache.get(key);
  if (cached) {
    for (const field of ['selectedPackage', 'startCommand', 'gpuChoice']) {
      if (!choices[field] && cached[field]) choices[field] = cached[field];
    }
    sessions.emit(session, { type: 'cache_hit', message: 'Using the setup that worked last time.' });
  }
  let project = planner.inspect(clone, choices);

  // Repositories with several apps: ask which one, unless their own Docker
  // setup already decides it.
  const { monorepoPackages: packages } = project.detection;
  const needsPackage = () => !choices.dockerfile && planner.needsPackage(project);
  const askPackage = async () => {
    if (!interactive) {
      [choices.selectedPackage] = packages;
    } else {
      const answers = await sessions.ask(session, [{
        id: 'monorepo-package', type: 'package_selection', required: true, inputType: 'select',
        description: 'This repository contains several apps. Which one do you want to run?',
        options: packages.map(name => ({ value: name, label: name })),
      }]);
      choices.selectedPackage = answers.selectedPackage;
    }
    project = planner.inspect(clone, choices);
  };
  if (needsPackage()) await askPackage();
  step('detect', 'done', { detection: publicDetection(project.detection) });

  // ── Plan ──
  step('config', 'running', { message: mode === 'ai' ? 'Writing a Dockerfile with AI…' : 'Preparing the container setup…' });
  sessions.update(session, 'configuring');
  const plan = await makePlan({ session, project: () => project, setProject: (value) => { project = value; }, clone, choices, mode, cached, interactive, needsPackage, askPackage, signal });
  plan.notices.forEach(notice);
  sessions.update(session, 'configuring', {
    stack: plan.stack, source: plan.source, dockerfile: plan.dockerfile, explanation: plan.explanation,
  });
  await askForMissing({ session, project, choices, interactive });
  step('config', 'done', { stack: plan.stack, source: plan.source, dockerfile: plan.dockerfile, explanation: plan.explanation });

  // ── Build and run ──
  const outcome = await buildAndRun({ session, clone, project, plan, choices, signal, step, log, runLog, notice });
  if (!outcome) return;

  const { result, finalPlan } = outcome;
  if (!choices.dockerfile || finalPlan.source === 'ai') {
    cache.set(key, {
      selectedPackage: project.selectedPackage,
      startCommand: choices.startCommand,
      gpuChoice: choices.gpuChoice,
      ...(finalPlan.source === 'ai' ? {
        dockerfile: finalPlan.dockerfile, commit: clone.commit, stack: finalPlan.stack, explanation: finalPlan.explanation,
        requiredEnvs: project.variables.filter(item => item.source === 'AI').map(item => item.name),
      } : {}),
    });
  }
  finish(session, result, { step, notice, signal });
}

function publicDetection(detection) {
  const { language, framework, version, packageManager, startCommand, services, confidence, detectedFiles, monorepoType, monorepoPackages, requiresGpu, hasDockerfile, hasDockerCompose, port } = detection;
  return { language, framework, version, packageManager, startCommand, services, confidence, detectedFiles, monorepoType, monorepoPackages, requiresGpu, hasDockerfile, hasDockerCompose, port };
}

/** Choose how to run the project, asking for a start command if needed. */
async function makePlan(context) {
  const { session, project, setProject, clone, choices, mode, cached, interactive, needsPackage, askPackage, signal } = context;

  if (choices.dockerfile) {
    return { source: choices.source || 'custom', dockerfile: choices.dockerfile, stack: choices.stack || planner.stackName(project().detection), explanation: choices.explanation || 'Uses the Dockerfile you provided.', notices: [] };
  }
  if (cached && cached.dockerfile && cached.commit === clone.commit && !choices.language) {
    for (const name of cached.requiredEnvs || []) {
      if (!project().variables.some(item => item.name === name)) {
        project().variables.unshift({ name, required: true, source: 'AI', description: null, service: null, autoProvision: false, defaultValue: null });
      }
    }
    return { source: 'ai', dockerfile: cached.dockerfile, stack: cached.stack, explanation: cached.explanation, notices: [] };
  }

  const options = { mode, userEnvVars: choices.envVars, signal };
  let plan = await planner.choosePlan(project(), options);
  if (plan.source) return plan;

  // The Compose file was not usable, so the choice of app matters after all.
  project().composeFailed = true;
  if (needsPackage()) {
    await askPackage();
    const { notices } = plan;
    plan = await planner.choosePlan(project(), options);
    plan.notices = [...notices, ...plan.notices];
    if (plan.source) return plan;
  }

  if (!interactive) throw new AppError('Could not work out how to start this repository.', { status: 422, code: 'NO_START_COMMAND' });
  const { detection } = project();
  const answers = await sessions.ask(session, [{
    id: 'start-command', type: 'ambiguous_entrypoint', required: true, inputType: 'text',
    description: 'We could not work out how to start this repository. Which command runs it?',
    placeholder: 'npm run dev, python app.py, go run .',
    suggestion: plan.suggestion || null,
    hint: detection.detectedFiles.length ? `Found: ${detection.detectedFiles.join(', ')}` : null,
  }]);
  choices.startCommand = answers.startCommand;
  if (detection.language === 'unknown') {
    const { commandLanguage } = require('./detectionEngine');
    const language = commandLanguage(answers.startCommand);
    if (language !== 'unknown') choices.language = language;
  }
  setProject(planner.inspect(clone, choices));
  const { notices } = plan;
  plan = await planner.choosePlan(project(), { ...options, skipCompose: true });
  if (!plan.source) throw new AppError('Could not work out how to run this repository.', { status: 422, code: 'NO_START_COMMAND' });
  return { ...plan, notices: [...notices, ...plan.notices] };
}

/** Ask for missing keys and confirm GPU projects, in one form. */
async function askForMissing({ session, project, choices, interactive }) {
  if (!interactive) return;
  const questions = [];
  if (!choices.envVarsReviewed) {
    for (const item of project.variables) {
      if (!item.required || choices.envVars[item.name]) continue;
      questions.push({
        id: `secret-${item.name}`, type: 'missing_secret', name: item.name, required: false, inputType: 'password',
        description: item.description || `This project uses ${item.name}.`, service: item.service, placeholder: `Enter ${item.name}`,
      });
    }
  }
  if (project.detection.requiresGpu && choices.gpuChoice !== 'cpu_fallback') {
    questions.push({
      id: 'gpu-notice', type: 'gpu_required', required: true, inputType: 'confirm',
      description: 'This project appears to need a GPU, which is not available here.',
      options: [{ value: 'cpu_fallback', label: 'Try it on the CPU' }, { value: 'cancel', label: 'Cancel' }],
    });
  }
  if (!questions.length) return;

  const answers = await sessions.ask(session, questions);
  Object.assign(choices.envVars, answers.envVars);
  sessions.addSecrets(session, answers.envVars);
  if (answers.gpuChoice) choices.gpuChoice = answers.gpuChoice;
  if (answers.gpuChoice === 'cancel') throw new AppError('Cancelled: this project needs a GPU.', { status: 409, code: 'GPU_REQUIRED' });
}

/**
 * Build and start, repairing the Dockerfile when AI is available.
 * Returns null after reporting a failure.
 */
async function buildAndRun({ session, clone, project, plan: firstPlan, choices, signal, step, log, runLog, notice }) {
  const { runtime } = session;
  const envVars = planner.buildEnvVars(project, choices.envVars);
  let plan = firstPlan;

  if (plan.source === 'compose') {
    step('build', 'running', { message: 'Building and starting the Compose project…' });
    sessions.update(session, 'building', { attempts: 1 });
    const result = await orchestrator.runCompose(runtime, { dir: project.appDir, compose: plan.compose, envVars, onLog: log, signal });
    if (result.state !== 'crashed') {
      step('build', 'done');
      step('run', 'running', { message: 'Starting application…' });
      return { result, finalPlan: plan };
    }
    // Fall back to running the app on its own.
    const next = await planner.choosePlan(project, { userEnvVars: choices.envVars, skipCompose: true, signal });
    if (!next.source) {
      reportFailure(session, 'The Compose project did not start.', result.output);
      return null;
    }
    notice('The Compose project did not start, so the app is being run on its own.');
    await orchestrator.stopRuntime(runtime);
    session.runtime = orchestrator.createRuntime(session.id);
    plan = next;
    sessions.update(session, 'building', { source: plan.source, stack: plan.stack, dockerfile: plan.dockerfile, explanation: plan.explanation });
  }

  const contextDir = plan.source === 'dockerfile' ? plan.dockerfileDir : project.contextDir;
  for (let attempt = 1; ; attempt++) {
    step('build', 'running', { message: attempt === 1 ? 'Building container image…' : `Building again (attempt ${attempt} of ${config.maxBuildAttempts})…`, attempt });
    sessions.update(session, 'building', { attempts: attempt, dockerfile: plan.dockerfile, source: plan.source });

    let stage = 'build';
    let output;
    const build = await orchestrator.buildImage(session.runtime, { contextDir, dockerfile: plan.dockerfile, dockerfilePath: plan.dockerfilePath, onLog: log, signal });
    if (build.ok) {
      step('build', 'done', { attempt });
      step('run', 'running', { message: 'Starting application…' });
      sessions.update(session, 'running');
      stage = 'start';
      const exposed = await orchestrator.exposedPort(session.runtime.image, plan.dockerfile);
      const result = await orchestrator.runContainer(session.runtime, {
        image: session.runtime.image, port: exposed || project.detection.port, envVars, services: project.detection.services, command: plan.command, onLog: runLog, signal,
      });
      if (result.state !== 'crashed') return { result, finalPlan: plan };
      output = result.output || 'The app stopped without printing an error.';
      await orchestrator.removeApp(session.runtime);
    } else {
      ({ output } = build);
    }

    const problem = stage === 'build' ? 'The container image could not be built.' : 'The app stopped right after starting.';
    const errorLog = sessions.redact(session, output);
    if (attempt >= config.maxBuildAttempts) {
      reportFailure(session, `${problem} Gave up after ${attempt} attempts.`, errorLog);
      return null;
    }
    if (!aiClient.isAvailable()) {
      reportFailure(session, problem, errorLog);
      return null;
    }

    step('heal', 'running', { message: `${problem} Asking AI for a fix…`, attempt });
    sessions.update(session, 'healing');
    let fix;
    try {
      fix = await aiClient.repairDockerfile(contextDir, { dockerfile: plan.dockerfile, errorLog, stage, history: session.healHistory, signal });
    } catch (err) {
      if (signal.aborted) throw new StoppedError();
      reportFailure(session, `${problem} AI could not fix it: ${err.expose ? err.message : 'unexpected error'}`, errorLog);
      return null;
    }
    const entry = { attempt, stage, reasoning: sessions.redact(session, fix.reasoning), errorSnippet: errorLog.slice(-600) };
    session.healHistory.push(entry);
    step('heal', 'done', { attempt });
    sessions.emit(session, { type: 'heal', ...entry });
    plan = { ...plan, source: 'ai', dockerfile: fix.dockerfile, dockerfilePath: null, command: null };
  }
}

function reportFailure(session, message, output) {
  session.lastError = sessions.redact(session, output).slice(-3000);
  sessions.update(session, 'error', { error: message });
  sessions.emit(session, { type: 'error', message, detail: session.lastError });
}

function finish(session, result, { step, notice, signal }) {
  const { containerId, previewUrl, ports } = result;
  if (result.state === 'completed') {
    step('run', 'done');
    sessions.update(session, 'completed');
    sessions.emit(session, { type: 'completed', message: 'The program ran and finished without errors. It does not keep a web page open.' });
    return;
  }

  step('run', 'done');
  if (result.state === 'running') notice('The app is running, but no web page has answered yet. Use the terminal and logs to look around.');
  else session.notice = null;
  sessions.update(session, 'ready', { containerId, previewUrl, ports });
  sessions.emit(session, { type: 'ready', previewUrl, ports, terminalUrl: `/ws/terminal?sessionId=${session.id}` });

  orchestrator.onExit(session.runtime, (code) => {
    if (session.stopping) return;
    const message = `The app stopped (exit code ${code}).`;
    sessions.update(session, code === 0 ? 'completed' : 'error', { containerId: null, previewUrl: null, error: code === 0 ? null : message });
    sessions.emit(session, { type: 'exited', message });
    tidy(session);
  });

  if (result.state === 'running' && session.runtime.app) {
    // Slow starters: keep looking for ten more minutes.
    orchestrator.waitUntilReady(session.runtime, { onLog: message => sessions.emit(session, { type: 'run_log', message }), signal, timeoutMs: 600000 })
      .then((late) => {
        if (late.state !== 'ready' || session.status !== 'ready') return;
        session.notice = null;
        sessions.update(session, 'ready', { previewUrl: late.previewUrl, ports: late.ports });
        sessions.emit(session, { type: 'ready', previewUrl: late.previewUrl, ports: late.ports, terminalUrl: `/ws/terminal?sessionId=${session.id}` });
      })
      .catch(() => {});
  }
}

/** Look at a repository without running it. */
async function analyze(target, { mode = 'auto', overrides = {}, signal } = {}) {
  const clone = await repoFetcher.cloneRepo(target, { signal });
  try {
    const { fileTree } = require('../utils/files');
    const project = planner.inspect(clone, overrides);
    // Do not spend an AI request before the user has chosen an app.
    const packageNeeded = planner.needsPackage(project);
    const plan = packageNeeded ? { source: null, notices: [] } : await planner.choosePlan(project, { mode, signal });
    return {
      detection: publicDetection(project.detection),
      variables: project.variables,
      selectedPackage: project.selectedPackage,
      plan,
      packageNeeded,
      stack: plan.stack || planner.stackName(project.detection),
      fileTree: fileTree(clone.workPath, 2000),
    };
  } finally {
    await repoFetcher.cleanup(clone.rootPath);
  }
}

module.exports = { start, analyze, cacheKey };
