/**
 * Sandbox Orchestrator: builds images and runs containers.
 *
 * Every container gets memory, CPU and process limits, reduced privileges,
 * and ports that are only reachable from this computer.
 *
 * A "runtime" object records what a session has started. It is filled in step
 * by step, so stopping halfway through still cleans up everything.
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const { AppError, StoppedError } = require('../utils/errors');
const { run, safeEnv, lineSplitter } = require('../utils/process');
const { SERVICES } = require('../utils/dockerTemplates');
const { getDocker, checkDocker } = require('./dockerClient');
const composePolicy = require('./composePolicy');

const INSTANCE = `reporun2-${config.port}`;
const LABELS = { 'com.reporun.instance': INSTANCE };
const HELPER_IMAGE = 'alpine/socat:1.8.0.3';
const RELAY_PORT = 39999;
const DOCKERFILE_NAME = 'Dockerfile.reporun';
// Debuggers and live-reload sockets, which are not the app itself.
const NOT_WEB_PORTS = new Set([RELAY_PORT, 5858, 9229, 9230, 24678, 35729]);
const ENGINE_PROBLEM = /cannot connect to the docker daemon|error during connect|docker daemon is not running|no space left on device|toomanyrequests|failed to (?:do request|resolve source metadata|fetch).*(?:timeout|EOF|no such host|connection refused)|TLS handshake timeout/i;

// Registries drop connections now and then; these are worth one more try.
const NETWORK_PROBLEM = /failed to (?:do request|resolve source metadata|fetch|copy).*(?:timeout|EOF|reset|refused)|TLS handshake timeout|unexpected EOF/i;

const reservedPorts = new Set();
let nextPort = config.portRangeStart;

function createRuntime(sessionId) {
  return {
    sessionId, image: null, containerId: null, containers: [], networkName: null, composeProject: null, composeDir: null,
    ports: [], logs: [], streams: [], rxBytes: 0, stopping: false,
  };
}

function shortName(sessionId, suffix) {
  return `${INSTANCE}-${sessionId.slice(0, 12)}${suffix ? `-${suffix}` : ''}`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new StoppedError());
    const done = () => { if (signal) signal.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); reject(new StoppedError()); };
    if (signal) signal.addEventListener('abort', abort, { once: true });
  });
}

// ── Ports ────────────────────────────────────────────────────────────────

function isPortFree(port) {
  const attempt = host => new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
  return attempt('127.0.0.1').then(free => free && attempt('0.0.0.0'));
}

/** Reserve a free port on this computer, using `wanted` when possible. */
async function reservePort(runtime, wanted = null) {
  const take = (port) => {
    reservedPorts.add(port);
    runtime.ports.push(port);
    return port;
  };
  if (wanted >= 1024 && !reservedPorts.has(wanted) && await isPortFree(wanted) && !reservedPorts.has(wanted)) return take(wanted);

  const size = config.portRangeEnd - config.portRangeStart + 1;
  for (let i = 0; i < size; i++) {
    const port = nextPort;
    nextPort = nextPort >= config.portRangeEnd ? config.portRangeStart : nextPort + 1;
    if (!reservedPorts.has(port) && await isPortFree(port) && !reservedPorts.has(port)) return take(port);
  }
  throw new AppError('No free ports are left in the configured range.', { status: 503, code: 'NO_PORTS' });
}

function releasePorts(runtime) {
  runtime.ports.forEach(port => reservedPorts.delete(port));
  runtime.ports = [];
}

/** Run a docker command, trying once more after a network problem. */
async function runDocker(args, options) {
  const result = await run('docker', args, options);
  if (result.code === 0 || result.timedOut || !NETWORK_PROBLEM.test(result.output)) return result;
  options.onLine('The download was interrupted. Trying again…');
  await sleep(3000, options.signal);
  return run('docker', args, options);
}

// ── Build ────────────────────────────────────────────────────────────────

/**
 * Build an image. A failed build is an ordinary result, not an exception, so
 * that the caller can try to repair the Dockerfile.
 * @returns {{ ok: boolean, output: string }}
 */
async function buildImage(runtime, { contextDir, dockerfile, dockerfilePath, onLog, signal }) {
  const image = shortName(runtime.sessionId);
  let file = dockerfilePath ? path.join(contextDir, dockerfilePath) : null;

  if (!file) {
    file = path.join(contextDir, DOCKERFILE_NAME);
    fs.writeFileSync(file, dockerfile);
    // Applies only to our generated file; the project's own rules win.
    if (!fs.existsSync(path.join(contextDir, '.dockerignore'))) {
      fs.writeFileSync(`${file}.dockerignore`, ['.git', '**/node_modules', DOCKERFILE_NAME, `${DOCKERFILE_NAME}.dockerignore`, ''].join('\n'));
    }
  }

  runtime.image = image;
  const result = await runDocker([
    'build', '--progress=plain', '--label', `com.reporun.instance=${INSTANCE}`, '-t', image, '-f', file, contextDir,
  ], { env: safeEnv({ DOCKER_BUILDKIT: '1' }), timeoutMs: config.buildTimeoutMs, onLine: onLog, signal });

  if (result.code === 0) return { ok: true, output: result.output };
  if (result.timedOut) return { ok: false, output: `${result.output}\nBuild stopped after ${Math.round(config.buildTimeoutMs / 1000)} seconds.` };
  throwIfEngineProblem(result.output);
  return { ok: false, output: result.output };
}

/** Problems with Docker itself cannot be fixed by changing a Dockerfile. */
function throwIfEngineProblem(output) {
  const match = output.match(ENGINE_PROBLEM);
  if (!match) return;
  const line = output.split('\n').find(item => ENGINE_PROBLEM.test(item)) || match[0];
  throw new AppError(`Docker could not finish the build: ${line.trim().slice(0, 300)}`, { status: 503, code: 'DOCKER_PROBLEM' });
}

/** The port an image says it uses. */
async function exposedPort(image, dockerfile) {
  const docker = await getDocker();
  const info = await docker.getImage(image).inspect();
  const exposed = Object.keys((info.Config && info.Config.ExposedPorts) || {})
    .filter(item => item.endsWith('/tcp')).map(item => parseInt(item, 10));
  if (exposed.length < 2) return exposed[0] || null;
  // Several ports: use the one written first.
  const written = [...String(dockerfile || '').matchAll(/^\s*EXPOSE\s+(\d+)/gim)].map(match => parseInt(match[1], 10));
  return written.find(port => exposed.includes(port)) || Math.min(...exposed);
}

// ── Images, logs ─────────────────────────────────────────────────────────

async function ensureImage(image, onLog = () => {}) {
  const docker = await getDocker();
  try {
    await docker.getImage(image).inspect();
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    onLog(`Downloading ${image}…`);
    const stream = await docker.pull(image);
    await new Promise((resolve, reject) => docker.modem.followProgress(stream, error => (error ? reject(error) : resolve())));
  }
}

async function followLogs(runtime, containerId, onLog, prefix = '') {
  const docker = await getDocker();
  const container = docker.getContainer(containerId);
  const { Config: { Tty } } = await container.inspect();
  const stream = await container.logs({ follow: true, stdout: true, stderr: true, tail: 200 });
  runtime.streams.push(stream);

  const lines = () => lineSplitter((line) => {
    const text = `${prefix}${line}`;
    runtime.logs.push(text);
    if (runtime.logs.length > 200) runtime.logs.shift();
    onLog(text);
  });
  const out = lines();
  const err = lines();
  if (Tty) stream.on('data', chunk => out.write(chunk));
  else docker.modem.demuxStream(stream, { write: chunk => out.write(chunk) }, { write: chunk => err.write(chunk) });
  stream.on('end', () => { out.end(); err.end(); });
  stream.on('error', () => {});
}

// ── Databases ────────────────────────────────────────────────────────────

async function startServices(runtime, names, onLog, signal) {
  if (!names.length) return;
  const docker = await getDocker();
  const networkName = shortName(runtime.sessionId, 'net');
  await docker.createNetwork({ Name: networkName, Driver: 'bridge', Labels: LABELS });
  runtime.networkName = networkName;

  const started = await Promise.all(names.map(async (name) => {
    const service = SERVICES[name];
    await ensureImage(service.image, onLog);
    if (signal.aborted) throw new StoppedError();
    const container = await docker.createContainer({
      name: shortName(runtime.sessionId, name),
      Image: service.image,
      Env: toEnvList(service.environment),
      Labels: LABELS,
      Healthcheck: { Test: service.check, Interval: 1e9, Timeout: 10e9, Retries: 90 },
      HostConfig: { NetworkMode: networkName, Memory: 1024 ** 3, PidsLimit: 512, SecurityOpt: ['no-new-privileges'] },
      NetworkingConfig: { EndpointsConfig: { [networkName]: { Aliases: [name] } } },
    });
    runtime.containers.push(container.id);
    await container.start();
    return { name, container };
  }));

  for (const { name, container } of started) {
    onLog(`Waiting for ${name}…`);
    const deadline = Date.now() + 120000;
    for (;;) {
      const { State } = await container.inspect();
      if (State.Health && State.Health.Status === 'healthy') break;
      if (!State.Running || Date.now() > deadline) throw new AppError(`The ${name} database did not start.`, { status: 500, code: 'SERVICE_FAILED' });
      await sleep(700, signal);
    }
    onLog(`${name} is ready`);
  }
}

function toEnvList(values = {}) {
  return Object.entries(values).map(([name, value]) => `${name}=${value}`);
}

// ── Run ──────────────────────────────────────────────────────────────────

/**
 * Start the app and wait until it answers, exits or runs out of time.
 * @returns {{ state: 'ready'|'running'|'completed'|'crashed', previewUrl, ports, containerId, output }}
 */
async function runContainer(runtime, { image, port, envVars = {}, services = [], command, onLog, signal }) {
  const docker = await getDocker();
  const containerPort = parseInt(envVars.PORT, 10) || port || 3000;
  if (!runtime.networkName) await startServices(runtime, services, onLog, signal);

  let container;
  for (let attempt = 1; ; attempt++) {
    const hostPort = await reservePort(runtime);
    const relayPort = await reservePort(runtime);
    container = await docker.createContainer({
      name: `${shortName(runtime.sessionId, 'app')}-${Date.now().toString(36)}`,
      Image: image,
      Env: toEnvList({ HOST: '0.0.0.0', ...envVars, PORT: String(containerPort) }),
      ...(command ? { Entrypoint: ['/bin/sh', '-c'], Cmd: [command] } : {}),
      Labels: LABELS,
      // Some dev servers quit when their input is closed.
      OpenStdin: true,
      ExposedPorts: { [`${containerPort}/tcp`]: {}, [`${RELAY_PORT}/tcp`]: {} },
      HostConfig: {
        PortBindings: {
          [`${containerPort}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }],
          [`${RELAY_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(relayPort) }],
        },
        NetworkMode: runtime.networkName || undefined,
        Init: true,
        Memory: parseMemory(config.maxContainerMemory),
        MemorySwap: parseMemory(config.maxContainerMemory),
        NanoCpus: Math.round(config.maxContainerCpu * 1e9),
        PidsLimit: config.maxContainerPids,
        SecurityOpt: ['no-new-privileges'],
        CapDrop: ['ALL'],
        CapAdd: ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'SETGID', 'SETUID', 'NET_BIND_SERVICE'],
      },
    });
    runtime.containers.push(container.id);
    try {
      await container.start();
      runtime.app = { container, containerPort, hostPort, relayPort };
      break;
    } catch (err) {
      await removeContainer(runtime, container.id);
      const portTaken = /already allocated|address already in use|ports are not available|bind/i.test(err.message);
      if (!portTaken || attempt === 5) {
        // A bad start command is the image's fault, so it can be repaired.
        if (/exec|executable|no such file|not found/i.test(err.message)) return { state: 'crashed', output: err.message };
        throw err;
      }
    }
  }

  runtime.containerId = container.id;
  runtime.logs = [];
  onLog(`Container started; waiting for the app on port ${containerPort}…`);
  await followLogs(runtime, container.id, onLog);
  return waitUntilReady(runtime, { onLog, signal });
}

async function waitUntilReady(runtime, { onLog, signal, timeoutMs = config.startTimeoutMs }) {
  const { container, containerPort, hostPort, relayPort } = runtime.app;
  const started = Date.now();
  const tried = new Set();
  let nextLook = started + 3000;

  const result = (state, publicPort, innerPort) => ({
    state,
    containerId: container.id,
    previewUrl: publicPort ? `http://localhost:${publicPort}` : null,
    ports: publicPort ? { host: publicPort, container: innerPort } : null,
    output: runtime.logs.join('\n'),
  });

  while (Date.now() - started < timeoutMs) {
    const { State } = await container.inspect();
    if (!State.Running) {
      await sleep(300, signal); // let the last log lines arrive
      const memory = State.OOMKilled ? `\nThe app ran out of memory (limit: ${config.maxContainerMemory}).` : '';
      return { ...result(State.ExitCode === 0 ? 'completed' : 'crashed'), exitCode: State.ExitCode, output: `${runtime.logs.join('\n')}${memory}` };
    }
    if (await respondsToHttp(hostPort)) return result('ready', hostPort, containerPort);

    // Some apps ignore PORT or listen only inside the container. Find the
    // port they really use and relay to it.
    if (Date.now() >= nextLook) {
      nextLook = Date.now() + 4000;
      const listening = await listeningPorts(runtime, container.id);
      const reachable = listening.some(item => item.port === containerPort && !item.loopback);
      const next = reachable ? null : listening
        .filter(item => !NOT_WEB_PORTS.has(item.port) && !tried.has(item.port))
        .sort((a, b) => Number(b.port === containerPort) - Number(a.port === containerPort))[0];
      if (next) {
        tried.add(next.port);
        await startRelay(runtime, container.id, next);
        for (let i = 0; i < 8; i++) {
          if (await respondsToHttp(relayPort)) {
            onLog(`The app is listening on port ${next.port}; connected to it.`);
            return result('ready', relayPort, next.port);
          }
          await sleep(500, signal);
        }
      }
    }
    await sleep(700, signal);
  }
  return result('running');
}

function respondsToHttp(port) {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/', agent: false, timeout: 15000, headers: { Host: `localhost:${port}` } }, (response) => {
      response.destroy();
      resolve(true);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

/** Read which ports are open inside a container's network. */
async function listeningPorts(runtime, containerId) {
  try {
    await ensureImage(HELPER_IMAGE);
    const docker = await getDocker();
    const helper = await docker.createContainer({
      Image: HELPER_IMAGE, Entrypoint: ['cat', '/proc/net/tcp', '/proc/net/tcp6'], Labels: LABELS, Tty: true,
      HostConfig: { NetworkMode: `container:${containerId}`, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'] },
    });
    runtime.containers.push(helper.id);
    try {
      await helper.start();
      await helper.wait();
      return parseListening((await helper.logs({ stdout: true, stderr: false })).toString('utf-8'));
    } finally {
      await removeContainer(runtime, helper.id);
    }
  } catch (err) {
    logger.debug('Could not list open ports', { error: err.message });
    return [];
  }
}

/** Parse /proc/net/tcp: hexadecimal address:port, with state 0A = listening. */
function parseListening(text) {
  const ports = new Map();
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*\d+:\s+([0-9A-F]+):([0-9A-F]{4})\s+[0-9A-F]+:[0-9A-F]{4}\s+0A\s/i);
    if (!match) continue;
    const address = match[1].toUpperCase();
    if (address === '0B00007F') continue; // Docker's own DNS server
    const port = parseInt(match[2], 16);
    const v6 = address.length > 8;
    const loopback = address === '0100007F' || address === '00000000000000000000000001000000';
    const known = ports.get(port);
    if (!known || (known.loopback && !loopback)) ports.set(port, { port, loopback, v6 });
  }
  return [...ports.values()].sort((a, b) => a.port - b.port);
}

async function startRelay(runtime, containerId, { port, loopback, v6 }) {
  const docker = await getDocker();
  if (runtime.relayId) await removeContainer(runtime, runtime.relayId);
  const target = v6 && loopback ? `TCP6:[::1]:${port}` : `TCP4:127.0.0.1:${port}`;
  const relay = await docker.createContainer({
    Image: HELPER_IMAGE,
    Cmd: [`TCP-LISTEN:${RELAY_PORT},fork,reuseaddr`, target],
    Labels: LABELS,
    HostConfig: { NetworkMode: `container:${containerId}`, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], Memory: 64 * 1024 ** 2 },
  });
  runtime.relayId = relay.id;
  runtime.containers.push(relay.id);
  await relay.start();
}

// ── Compose ──────────────────────────────────────────────────────────────

/** Start a repository's own Compose project, after the safety checks. */
async function runCompose(runtime, { dir, compose, envVars, onLog, signal }) {
  composePolicy.requireUsable(compose);
  const projectName = shortName(runtime.sessionId);
  const project = await composePolicy.prepare(compose.project, dir, envVars, wanted => reservePort(runtime, wanted));
  runtime.composeProject = projectName;
  runtime.composeDir = dir;

  const result = await runDocker([
    'compose', '--progress', 'plain', '--project-name', projectName, '--project-directory', dir, '-f', '-',
    'up', '--detach', '--build', '--remove-orphans',
  ], { cwd: dir, env: safeEnv(), input: JSON.stringify(project), timeoutMs: config.buildTimeoutMs, onLine: onLog, signal });
  if (result.code !== 0) {
    throwIfEngineProblem(result.output);
    return { state: 'crashed', output: result.output };
  }

  const docker = await getDocker();
  const containers = await docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${projectName}`] } });
  const serviceOf = info => info.Labels['com.docker.compose.service'];
  await Promise.all(containers.map(info => followLogs(runtime, info.Id, onLog, `${serviceOf(info)} | `)));

  const main = containers.find(info => serviceOf(info) === compose.preview.service);
  const published = project.services[compose.preview.service].ports.find(port => Number(port.target) === compose.preview.port);
  runtime.containerId = main.Id;
  const container = docker.getContainer(main.Id);
  const hostPort = parseInt(published.published, 10);
  const deadline = Date.now() + config.startTimeoutMs;

  while (Date.now() < deadline) {
    if (await respondsToHttp(hostPort)) {
      return { state: 'ready', containerId: main.Id, previewUrl: `http://localhost:${hostPort}`, ports: { host: hostPort, container: compose.preview.port }, output: '' };
    }
    const { State } = await container.inspect();
    if (!State.Running) {
      await sleep(300, signal);
      return { state: State.ExitCode === 0 ? 'completed' : 'crashed', exitCode: State.ExitCode, containerId: main.Id, output: runtime.logs.join('\n') };
    }
    await sleep(1000, signal);
  }
  return { state: 'running', containerId: main.Id, previewUrl: null, ports: null, output: runtime.logs.join('\n') };
}

// ── While running ────────────────────────────────────────────────────────

/** Call back once if the app stops by itself. */
async function onExit(runtime, callback) {
  try {
    const docker = await getDocker();
    const { StatusCode } = await docker.getContainer(runtime.containerId).wait();
    if (!runtime.stopping) callback(StatusCode);
  } catch { /* the container was removed */ }
}

/** Whether the app has received visits since the last check. */
async function hasNewTraffic(runtime) {
  if (!runtime || !runtime.containerId) return false;
  try {
    const docker = await getDocker();
    const stats = await docker.getContainer(runtime.containerId).stats({ stream: false, 'one-shot': true });
    const total = Object.values(stats.networks || {}).reduce((sum, item) => sum + item.rx_bytes, 0);
    const active = total - runtime.rxBytes > 5000;
    runtime.rxBytes = total;
    return active;
  } catch {
    return false;
  }
}

/** Connect a WebSocket to a shell in the container. */
async function attachTerminal(containerId, ws, { onActivity = () => {} } = {}) {
  let exec = null;
  let stream = null;

  // Listen from the start: the page may send its size, or the user may type,
  // before the shell is ready.
  const waiting = [];
  const handle = (message) => {
    if (message.type === 'input' && typeof message.data === 'string') {
      onActivity();
      stream.write(message.data);
    } else if (message.type === 'resize') {
      const cols = Math.min(Math.max(parseInt(message.cols, 10) || 80, 10), 500);
      const rows = Math.min(Math.max(parseInt(message.rows, 10) || 24, 5), 200);
      exec.resize({ w: cols, h: rows }).catch(() => {});
    }
  };
  ws.on('message', (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (stream) handle(message);
    else if (waiting.length < 100) waiting.push(message);
  });
  const closeShell = () => { if (stream) { stream.end('\u0004'); stream.destroy(); } };
  ws.on('close', closeShell);

  const docker = await getDocker();
  exec = await docker.getContainer(containerId).exec({
    Cmd: ['/bin/sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'],
    Env: ['TERM=xterm-256color'],
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true,
  });
  stream = await exec.start({ hijack: true, stdin: true, Tty: true });
  stream.on('data', (data) => { if (ws.readyState === ws.OPEN) ws.send(data); });
  stream.on('end', () => ws.close(1000, 'Shell closed'));
  stream.on('error', () => ws.close(1011, 'Shell error'));
  if (ws.readyState !== ws.OPEN) closeShell();
  else waiting.splice(0).forEach(handle);
}

// ── Cleanup ──────────────────────────────────────────────────────────────

async function removeContainer(runtime, id) {
  const docker = await getDocker();
  if (runtime) runtime.containers = runtime.containers.filter(item => item !== id);
  try {
    await docker.getContainer(id).remove({ force: true, v: true });
  } catch (err) {
    if (![404, 409].includes(err.statusCode)) logger.warn('Could not remove container', { id, error: err.message });
  }
}

/** Remove the app container so another attempt can start; keep databases. */
async function removeApp(runtime) {
  runtime.streams.forEach(stream => stream.destroy());
  runtime.streams = [];
  if (runtime.relayId) await removeContainer(runtime, runtime.relayId);
  if (runtime.app) await removeContainer(runtime, runtime.app.container.id);
  runtime.relayId = null;
  runtime.app = null;
  runtime.containerId = null;
  releasePorts(runtime);
}

async function composeDown(projectName, cwd) {
  const result = await run('docker', ['compose', '--project-name', projectName, 'down', '--volumes', '--rmi', 'local', '--remove-orphans', '--timeout', '5'], { cwd, timeoutMs: 120000 });
  if (result.code !== 0) logger.warn('Could not stop Compose project', { projectName, output: result.output.slice(-300) });
}

async function stopRuntime(runtime) {
  if (!runtime || runtime.stopping) return;
  runtime.stopping = true;
  try {
    runtime.streams.forEach(stream => stream.destroy());
    if (runtime.composeProject) await composeDown(runtime.composeProject, runtime.composeDir);
    // Helpers share the app's network, so remove them before the app.
    for (const id of [...runtime.containers].reverse()) await removeContainer(runtime, id);

    const docker = await getDocker();
    if (runtime.networkName) await docker.getNetwork(runtime.networkName).remove().catch(() => {});
    if (runtime.image) await docker.getImage(runtime.image).remove({ force: true }).catch(() => {});
  } catch (err) {
    logger.warn('Cleanup did not finish', { sessionId: runtime.sessionId, error: err.message });
  } finally {
    releasePorts(runtime);
  }
}

/** Remove anything left behind if this server previously stopped abruptly. */
async function cleanupLeftovers() {
  const { available } = await checkDocker();
  if (!available) return;
  const docker = await getDocker();
  const filters = { label: [`com.reporun.instance=${INSTANCE}`] };

  const projects = new Set((await docker.listContainers({ all: true, filters: { label: ['com.docker.compose.project'] } }))
    .map(info => info.Labels['com.docker.compose.project'])
    .filter(name => new RegExp(`^${INSTANCE}-[0-9a-f-]{12}$`).test(name)));
  for (const name of projects) await composeDown(name);

  for (const info of await docker.listContainers({ all: true, filters })) await removeContainer(null, info.Id);
  for (const info of await docker.listNetworks({ filters })) await docker.getNetwork(info.Id).remove().catch(() => {});
  for (const info of await docker.listImages({ filters })) await docker.getImage(info.Id).remove({ force: true }).catch(() => {});
}

function parseMemory(limit) {
  const match = String(limit).match(/^(\d+)\s*([kmg])?b?$/i);
  if (!match) return 1024 ** 3;
  return parseInt(match[1], 10) * { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[(match[2] || 'm').toLowerCase()];
}

module.exports = {
  checkDocker, createRuntime, buildImage, exposedPort, runContainer, runCompose, waitUntilReady, onExit, hasNewTraffic,
  attachTerminal, removeApp, stopRuntime, cleanupLeftovers, parseListening, parseMemory,
};
