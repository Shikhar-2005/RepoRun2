const { makeRepo } = require('./helpers/setup');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const fetcher = require('../services/repoFetcher');
const docker = require('../services/sandboxOrchestrator');
const sessions = require('../services/sessionManager');
const { createApp, attachTerminalServer } = require('../server');

const BASE = 'http://localhost:3987';
let server;

fetcher.cloneRepo = async () => {
  const dir = makeRepo({ 'package.json': { scripts: { start: 'node i.js' }, dependencies: { express: '4' } }, 'i.js': 'process.env.STRIPE_API_KEY' });
  return { rootPath: dir, workPath: dir, commit: 'c' };
};
docker.checkDocker = async () => ({ available: false, error: 'off for tests' });

before(async () => {
  server = http.createServer(createApp());
  attachTerminalServer(server);
  await new Promise((resolve) => { server.listen(3987, '127.0.0.1', resolve); });
});
after(() => { server.close(); server.closeAllConnections(); });

const post = (url, body, headers = {}) => fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('serves the pages and their files', async () => {
  for (const [url, text] of [['/', 'Build &amp; Run'], ['/dashboard/', 'Dashboard'], ['/app.js', 'analyze'], ['/common.js', 'followSession'], ['/dashboard/app.js', 'openTerminal'], ['/vendor/xterm.js', 'Terminal'], ['/vendor/xterm.css', 'xterm'], ['/vendor/addon-fit.js', 'FitAddon']]) {
    const response = await fetch(BASE + url);
    assert.equal(response.status, 200, url);
    assert.ok((await response.text()).includes(text), url);
  }
  const page = await fetch(`${BASE}/`);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
});

test('health', async () => {
  const health = await (await fetch(`${BASE}/api/health`)).json();
  assert.equal(health.version, '3.0.0');
  assert.equal(health.ai.available, false);
});

test('only this app and the extension may call the API', async () => {
  const status = async headers => (await fetch(`${BASE}/api/sessions`, { headers })).status;
  assert.equal(await status({}), 200);
  assert.equal(await status({ Origin: BASE }), 200);
  assert.equal(await status({ Origin: `chrome-extension://${'a'.repeat(32)}` }), 200);
  for (const origin of ['https://evil.com', 'http://localhost:10000', 'https://github.com', 'null', `${BASE}.evil.com`]) assert.equal(await status({ Origin: origin }), 403, origin);

  const rebinding = await new Promise((resolve) => { http.get({ host: '127.0.0.1', port: 3987, path: '/api/sessions', headers: { Host: 'evil.com:3987' } }, res => resolve(res.statusCode)); });
  assert.equal(rebinding, 403);
});

test('the terminal rejects other websites and unknown sessions', async () => {
  const connect = origin => new Promise((resolve) => {
    const socket = new WebSocket('ws://localhost:3987/ws/terminal?sessionId=nope', { origin });
    socket.on('unexpected-response', (_req, res) => { resolve(res.statusCode); socket.terminate(); });
    socket.on('close', code => resolve(code));
    socket.on('error', () => {});
  });
  assert.equal(await connect('http://localhost:10000'), 403);
  assert.equal(await connect(BASE), 4001);
});

test('checks input', async () => {
  const cases = [
    ['/api/repo/run', {}, 'MISSING_PARAM'],
    ['/api/repo/run', { repoUrl: 'https://evil.com/a/b' }, 'INVALID_URL'],
    ['/api/repo/run', { repoUrl: 'a/b', overrides: { envVars: { 'BAD NAME': 'x' } } }, 'INVALID_INPUT'],
    ['/api/repo/run', { repoUrl: 'a/b', overrides: { language: 'cobol' } }, 'INVALID_INPUT'],
    ['/api/repo/run', { repoUrl: 'a/b', mode: 'ai' }, 'AI_NOT_CONFIGURED'],
    ['/api/repo/run', { repoUrl: 'a/b' }, 'DOCKER_UNAVAILABLE'],
    ['/api/analyze', { repoUrl: 'a/b', mode: 'ai' }, 'AI_NOT_CONFIGURED'],
    ['/api/deploy', { repoUrl: 'a/b' }, 'MISSING_PARAM'],
    ['/api/deploy', { repoUrl: 'a/b', dockerfile: 'nope' }, 'INVALID_INPUT'],
    ['/api/resolution/none', { resolutions: {} }, 'NOT_FOUND'],
    ['/api/nothing', {}, 'NOT_FOUND'],
  ];
  for (const [url, body, code] of cases) {
    const response = await post(url, body);
    assert.ok(response.status >= 400, url);
    assert.equal((await response.json()).error.code, code, `${url} ${JSON.stringify(body)}`);
  }
});

test('analyze returns the plan and the variables to fill in', async () => {
  const { status, data } = await (await post('/api/analyze', { repoUrl: 'a/b' })).json();
  assert.equal(status, 'analyzed');
  assert.equal(data.detected_stack, 'Node.js / Express');
  assert.deepEqual(data.required_envs, ['STRIPE_API_KEY']);
  assert.match(data.dockerfile, /^FROM node/);
  assert.ok(data.build_command_explanation);
  assert.ok(data.fileTree.includes('package.json'));

  const short = await (await post('/api/repo/analyze', { repoUrl: 'a/b' })).json();
  assert.equal(short.confidence, 'high');
  assert.equal(short.source, 'template');
});

test('progress can be resumed without repeats', async () => {
  const session = sessions.create({ owner: 'a', repo: 'b' });
  for (const message of ['one', 'two', 'three']) sessions.emit(session, { type: 'build_log', message });
  const response = await fetch(`${BASE}/api/repo/status/${session.id}`, { headers: { 'Last-Event-ID': '2' } });
  const reading = response.text();
  await sessions.stop(session);
  const text = await reading;
  assert.doesNotMatch(text, /"one"|"two"/);
  assert.match(text, /"three"[\s\S]*"stopped"/);
});

test('the extension only lists files that exist and only talks to this computer', () => {
  const root = path.join(__dirname, '..', '..', 'extension');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf-8'));
  const files = [manifest.background.service_worker, manifest.action.default_popup, ...Object.values(manifest.icons), ...manifest.content_scripts.flatMap(item => [...item.js, ...item.css])];
  files.forEach(file => assert.ok(fs.existsSync(path.join(root, file)), file));
  assert.deepEqual(manifest.host_permissions, ['http://localhost/*', 'http://127.0.0.1/*']);
});
