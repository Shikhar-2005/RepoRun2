/**
 * Compose Policy: makes a repository's own Compose file safe to run.
 *
 * A Compose file can ask for full control of this computer (privileged mode,
 * host folders, the Docker socket). This module reads the resolved file,
 * refuses anything that reaches outside the sandbox, applies resource limits
 * and moves published ports to free ones on localhost.
 */

const path = require('path');
const fs = require('fs');
const config = require('../config');
const { run, safeEnv } = require('../utils/process');
const { AppError } = require('../utils/errors');
const { isInside } = require('./repoFetcher');

// Settings that are safe as they are. Anything not listed here or handled
// below is refused, so new Compose features cannot open a hole by default.
const SAFE_SERVICE_KEYS = new Set([
  'annotations', 'attach', 'build', 'cap_drop', 'command', 'configs', 'container_name', 'cpu_count', 'cpu_percent',
  'cpu_shares', 'cpus', 'depends_on', 'deploy', 'dns', 'dns_opt', 'dns_search', 'domainname', 'entrypoint',
  'env_file', 'environment', 'expose', 'healthcheck', 'hostname', 'image', 'init', 'labels', 'links', 'logging',
  'mac_address', 'mem_limit', 'mem_reservation', 'mem_swappiness', 'memswap_limit', 'networks', 'pids_limit',
  'platform', 'ports', 'profiles', 'pull_policy', 'read_only', 'restart', 'scale', 'secrets', 'shm_size',
  'stdin_open', 'stop_grace_period', 'stop_signal', 'storage_opt', 'tmpfs', 'tty', 'ulimits', 'user', 'volumes',
  'working_dir', 'develop', 'cap_add', 'security_opt', 'extra_hosts',
]);
const SAFE_BUILD_KEYS = new Set([
  'context', 'dockerfile', 'dockerfile_inline', 'args', 'labels', 'target', 'shm_size', 'platforms', 'tags',
  'pull', 'no_cache', 'cache_from', 'cache_to', 'additional_contexts', 'provenance', 'sbom',
]);
const SAFE_CAPABILITIES = new Set([
  'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'SETGID', 'SETUID', 'SETPCAP', 'NET_BIND_SERVICE', 'SYS_CHROOT', 'SETFCAP', 'IPC_LOCK', 'SYS_NICE',
]);
const DATABASE_PORTS = new Set([1433, 3306, 5432, 5672, 6379, 9042, 9200, 9300, 11211, 27017]);
const TOOL_SERVICES = /adminer|pgadmin|phpmyadmin|mongo-express|mail(?:hog|pit|catcher)|redis-?(?:commander|insight)|prometheus|grafana|jaeger|zipkin|portainer/i;
const WEB_SERVICES = /front|web|client|ui|site|nginx|proxy|gateway|app/i;

/**
 * Read a repository's Compose file.
 * @returns {{ usable: boolean, reason?: string, blocked?: boolean, project?: Object, preview?: Object }}
 */
async function load(dir, file, envVars, { signal } = {}) {
  const result = await run('docker', [
    'compose', '--project-directory', dir, '-f', path.join(dir, file),
    'config', '--format', 'json', '--no-env-resolution',
  ], { cwd: dir, env: safeEnv(envVars), captureStdout: true, timeoutMs: 30000, signal });

  if (result.code !== 0) return { usable: false, reason: `Compose file could not be read: ${result.output.split('\n').pop()}` };

  let project;
  try { project = JSON.parse(result.stdout); } catch { return { usable: false, reason: 'Compose file could not be read' }; }

  const preview = choosePreview(project);
  if (!preview) return { usable: false, reason: 'The Compose file only starts supporting services, with no web app to open' };

  const problem = findProblem(project, dir);
  if (problem) return { usable: false, blocked: true, reason: `Compose file blocked for safety: ${problem}` };
  return { usable: true, project, preview };
}

/** Choose the service that people would open in a browser. */
function choosePreview(project) {
  const choices = [];
  for (const [name, service] of Object.entries(project.services || {})) {
    for (const port of service.ports || []) {
      if ((port.protocol || 'tcp') !== 'tcp' || DATABASE_PORTS.has(Number(port.target))) continue;
      const score = (service.build ? 4 : 0) + (WEB_SERVICES.test(name) ? 2 : 0) - (TOOL_SERVICES.test(`${name} ${service.image || ''}`) ? 10 : 0)
        + (/front|client|ui/i.test(name) ? 2 : 0);
      choices.push({ service: name, port: Number(port.target), score });
    }
  }
  choices.sort((a, b) => b.score - a.score);
  return choices.length && choices[0].score > -5 ? choices[0] : null;
}

/** Explain the first unsafe setting, or return null when there is none. */
function findProblem(project, dir) {
  const inside = target => typeof target === 'string' && isInsideOrMissing(dir, target);

  for (const [name, network] of Object.entries(project.networks || {})) {
    if (network && network.external) return `network "${name}" belongs to something else on this computer`;
    if (network && network.driver && network.driver !== 'bridge') return `network "${name}" uses the ${network.driver} driver`;
  }
  for (const [name, volume] of Object.entries(project.volumes || {})) {
    if (volume && volume.external) return `volume "${name}" belongs to something else on this computer`;
    if (volume && ((volume.driver && volume.driver !== 'local') || Object.keys(volume.driver_opts || {}).length)) return `volume "${name}" uses special driver options`;
  }
  for (const kind of ['configs', 'secrets']) {
    for (const [name, item] of Object.entries(project[kind] || {})) {
      if (item && item.external) return `${kind} "${name}" is external`;
      if (item && item.file && !inside(item.file)) return `${kind} "${name}" reads a file outside the repository`;
    }
  }

  for (const [name, service] of Object.entries(project.services || {})) {
    const where = `service "${name}"`;
    for (const [key, value] of Object.entries(service)) {
      const empty = value === null || value === false || value === '' || (Array.isArray(value) && !value.length);
      if (!SAFE_SERVICE_KEYS.has(key) && !empty) return `${where} uses "${key}"`;
    }
    for (const capability of service.cap_add || []) {
      if (!SAFE_CAPABILITIES.has(String(capability).toUpperCase().replace(/^CAP_/, ''))) return `${where} asks for the ${capability} capability`;
    }
    for (const option of service.security_opt || []) {
      if (!/^no-new-privileges/.test(option)) return `${where} changes its security options`;
    }
    for (const volume of service.volumes || []) {
      if (volume.type === 'bind' && !inside(volume.source)) return `${where} uses a folder outside the repository (${volume.source})`;
      if (!['bind', 'volume', 'tmpfs'].includes(volume.type)) return `${where} uses a ${volume.type} mount`;
    }
    for (const item of [].concat(service.env_file || [])) {
      if (!inside(typeof item === 'string' ? path.resolve(dir, item) : path.resolve(dir, item.path || ''))) return `${where} reads settings from outside the repository`;
    }
    const devices = service.deploy && service.deploy.resources && service.deploy.resources.reservations && service.deploy.resources.reservations.devices;
    if (devices && devices.length) return `${where} asks for hardware devices`;

    const { build } = service;
    if (build) {
      const extra = Object.keys(build).find(key => !SAFE_BUILD_KEYS.has(key));
      if (extra) return `${where} uses the build option "${extra}"`;
      const contexts = [build.context, ...Object.values(build.additional_contexts || {})];
      for (const context of contexts) {
        if (/^(?:https?|git|ssh|docker-image|oci-layout|service):/.test(context)) {
          if (/^(?:ssh|oci-layout):/.test(context)) return `${where} builds from ${context}`;
        } else if (!inside(context)) return `${where} builds from outside the repository`;
      }
      if ([].concat(build.cache_to || [], build.cache_from || []).some(item => /type=local/.test(item))) return `${where} uses a local build cache folder`;
    }
  }
  return null;
}

/** Missing files are fine; Docker creates or reports them inside the clone. */
function isInsideOrMissing(root, target) {
  let current = path.resolve(root, target);
  const relative = path.relative(path.resolve(root), current);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  while (!fs.existsSync(current)) current = path.dirname(current);
  return isInside(root, current);
}

/**
 * Build the file that is actually run. It is passed to Docker through stdin,
 * so values the user typed in are never written to disk.
 */
async function prepare(project, dir, envVars, choosePort) {
  const safe = JSON.parse(JSON.stringify(project));
  delete safe.name;
  const escape = value => String(value).replace(/\$/g, '$$$$');

  // Built images must not take over the name of an image already on this
  // computer. Services that reuse a built image get their own copy of it.
  const built = new Map(Object.values(safe.services).filter(item => item.build && item.image).map(item => [item.image, item.build]));
  for (const service of Object.values(safe.services)) {
    if (!service.build && built.has(service.image)) service.build = { ...built.get(service.image) };
    if (service.build) {
      delete service.image;
      delete service.build.tags;
      delete service.pull_policy;
    }
  }

  for (const service of Object.values(safe.services)) {
    delete service.container_name;
    delete service.deploy;
    delete service.develop;
    delete service.restart;
    service.security_opt = ['no-new-privileges:true'];
    service.mem_limit = config.maxContainerMemory;
    delete service.memswap_limit;
    delete service.mem_reservation;
    service.cpus = config.maxContainerCpu;
    service.pids_limit = config.maxContainerPids;

    if (service.env_file) {
      service.env_file = [].concat(service.env_file)
        .map(item => path.resolve(dir, typeof item === 'string' ? item : item.path))
        .filter(file => fs.existsSync(file));
      if (!service.env_file.length) delete service.env_file;
    }
    if (service.build) {
      delete service.build.cache_to;
      service.environment = service.environment || {};
      for (const [name, value] of Object.entries(envVars)) {
        const current = service.environment[name];
        if (current === undefined || current === null || current === '') service.environment[name] = escape(value);
      }
    }

    const ports = [];
    for (const port of service.ports || []) {
      const published = await choosePort(parseInt(port.published, 10));
      ports.push({ target: port.target, published: String(published), protocol: port.protocol || 'tcp', host_ip: '127.0.0.1', mode: 'ingress' });
    }
    if (ports.length) service.ports = ports;
  }
  return safe;
}

function requireUsable(result) {
  if (!result.usable) throw new AppError(result.reason, { status: 422, code: result.blocked ? 'COMPOSE_BLOCKED' : 'COMPOSE_UNUSABLE' });
}

module.exports = { load, prepare, findProblem, choosePreview, requireUsable };
