const { makeRepo } = require('./helpers/setup');
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config');
const { startMockAi } = require('./helpers/mockAi');

// Replace Git and Docker; everything between them is real.
const fetcher = require('../services/repoFetcher');
const docker = require('../services/sandboxOrchestrator');
const cache = require('../services/cacheManager');
const sessions = require('../services/sessionManager');
const pipeline = require('../services/pipeline');

let mock = null;
let files;
let builds;
let runs;
let buildResults;
let runResults;

fetcher.cloneRepo = async () => { const dir = makeRepo(files); return { rootPath: dir, workPath: dir, commit: 'c1' }; };
docker.buildImage = async (_runtime, options) => { builds.push(options); return buildResults.shift() || { ok: true, output: '' }; };
docker.exposedPort = async () => 3000;
docker.runContainer = async (_runtime, options) => {
  runs.push(options);
  return runResults.shift() || { state: 'ready', containerId: 'c0ffee', previewUrl: 'http://localhost:10000', ports: { host: 10000, container: 3000 }, output: '' };
};
docker.removeApp = async () => {};
docker.stopRuntime = async () => {};
docker.onExit = () => {};

const TARGET = { owner: 'a', repo: 'b', treePath: null };
const NODE = { 'package.json': { scripts: { start: 'node i.js' } }, 'i.js': '' };

async function useAi(respond) {
  mock = await startMockAi(respond);
  Object.assign(config.ai, { baseUrl: mock.url, model: 'm', apiKey: 'k' });
}

async function until(check) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => { setTimeout(resolve, 5); });
  assert.ok(check(), 'condition was not reached in time');
}

beforeEach(() => { files = NODE; builds = []; runs = []; buildResults = []; runResults = []; cache.clear(); });
afterEach(async () => {
  await sessions.stopAll();
  if (mock) await mock.close();
  mock = null;
  Object.assign(config.ai, { baseUrl: '', model: '', apiKey: '' });
});

test('runs a recognised project without AI', async () => {
  const session = pipeline.start(TARGET);
  await session.pipeline;
  assert.equal(session.status, 'ready');
  assert.equal(session.source, 'template');
  assert.equal(session.previewUrl, 'http://localhost:10000');
  assert.deepEqual(session.events.filter(event => event.status === 'done').map(event => event.step), ['clone', 'detect', 'config', 'build', 'run']);
});

test('without AI, a failed build is reported once with its log', async () => {
  buildResults = [{ ok: false, output: 'npm ERR! boom' }];
  const session = pipeline.start(TARGET);
  await session.pipeline;
  assert.equal(session.status, 'error');
  assert.equal(builds.length, 1);
  assert.match(session.lastError, /boom/);
});

test('AI repairs a failed build and then a crash', async () => {
  await useAi((_body, call) => ({ reasoning: `fix ${call}`, dockerfile: `FROM node:2${call}` }));
  buildResults = [{ ok: false, output: 'build broke with key hunter2hunter2' }];
  runResults = [{ state: 'crashed', output: 'missing module' }];
  const session = pipeline.start(TARGET, { overrides: { envVars: { KEY: 'hunter2hunter2' } } });
  await session.pipeline;
  assert.equal(session.status, 'ready');
  assert.equal(session.attempts, 3);
  assert.deepEqual(session.healHistory.map(item => [item.attempt, item.stage, item.reasoning]), [[1, 'build', 'fix 1'], [2, 'start', 'fix 2']]);
  assert.match(builds[2].dockerfile, /FROM node:22/);
  assert.doesNotMatch(JSON.stringify(mock.requests), /hunter2/, 'user secrets are not sent to the AI service');
  assert.equal(cache.get('a/b').dockerfile, 'FROM node:22\n', 'the working Dockerfile is remembered');
});

test('gives up after three attempts', async () => {
  await useAi(() => ({ reasoning: 'try', dockerfile: 'FROM node:20' }));
  buildResults = [1, 2, 3, 4].map(n => ({ ok: false, output: `error ${n}` }));
  const session = pipeline.start(TARGET);
  await session.pipeline;
  assert.equal(session.status, 'error');
  assert.equal(builds.length, 3);
  assert.equal(session.healHistory.length, 2);
  assert.match(session.lastError, /error 3/);
});

test('low confidence uses AI, and a second run reuses its Dockerfile', async () => {
  files = { 'notes.txt': 'x' };
  await useAi(() => ({ detected_stack: 'Custom', dockerfile: 'FROM alpine', required_envs: [], build_command_explanation: '' }));
  const first = pipeline.start(TARGET);
  await first.pipeline;
  assert.equal(first.source, 'ai');
  const second = pipeline.start(TARGET);
  await second.pipeline;
  assert.equal(second.status, 'ready');
  assert.equal(mock.requests.length, 1);
});

test('"Deploy with AI" skips the rules', async () => {
  await useAi(() => ({ detected_stack: 'Mine', dockerfile: 'FROM scratch-ish', required_envs: [] }));
  const session = pipeline.start(TARGET, { mode: 'ai' });
  await session.pipeline;
  assert.equal(session.stack, 'Mine');
  assert.match(builds[0].dockerfile, /scratch-ish/);
});

test('asks for a start command, then for keys, and keeps both', async () => {
  files = { 'notes.txt': 'x', '.env.example': 'STRIPE_SECRET_KEY=\n' };
  const session = pipeline.start(TARGET);
  await until(() => session.status === 'waiting_for_input');
  assert.equal(session.pendingResolutions[0].type, 'ambiguous_entrypoint');
  sessions.answer(session, { envVars: {}, startCommand: 'python3 run.py' });
  await until(() => session.pendingResolutions.some(item => item.type === 'missing_secret'));
  sessions.answer(session, { envVars: { STRIPE_SECRET_KEY: 'sk_test_value' } });
  await session.pipeline;
  assert.equal(session.status, 'ready');
  assert.equal(runs[0].envVars.STRIPE_SECRET_KEY, 'sk_test_value');
  assert.match(builds[0].dockerfile, /python3 run\.py/);
});

test('asks which app to run', async () => {
  files = {
    'backend/requirements.txt': 'flask', 'backend/app.py': 'app = Flask(__name__)',
    'frontend/package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '5' } },
  };
  const session = pipeline.start(TARGET);
  await until(() => session.status === 'waiting_for_input');
  sessions.answer(session, { envVars: {}, selectedPackage: 'backend' });
  await session.pipeline;
  assert.match(builds[0].contextDir, /backend$/);
  assert.match(builds[0].dockerfile, /flask run/);
});

test('a finished script is a success, not a crash', async () => {
  runResults = [{ state: 'completed', exitCode: 0, output: 'done' }];
  const session = pipeline.start(TARGET);
  await session.pipeline;
  assert.equal(session.status, 'completed');
});

test('stopping while waiting for an answer ends the session', async () => {
  files = { 'notes.txt': 'x' };
  const session = pipeline.start(TARGET);
  await until(() => session.status === 'waiting_for_input');
  await sessions.stop(session);
  assert.equal(sessions.get(session.id), null);
  assert.equal(session.events.at(-1).type, 'stopped');
  assert.equal(builds.length, 0);
});
