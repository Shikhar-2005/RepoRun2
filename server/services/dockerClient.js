/** One shared Docker connection, using the same endpoint as the docker CLI. */

const Docker = require('dockerode');
const { run } = require('../utils/process');

let client = null;

async function resolveEndpoint() {
  if (process.env.DOCKER_HOST) return undefined; // dockerode reads this itself
  try {
    const result = await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { captureStdout: true, timeoutMs: 10000 });
    const host = result.stdout.trim();
    if (host.startsWith('npipe://')) return { socketPath: host.slice('npipe://'.length) };
    if (host.startsWith('unix://')) return { socketPath: host.slice('unix://'.length) };
  } catch { /* fall back to the default socket */ }
  return undefined;
}

async function getDocker() {
  if (!client) client = new Docker(await resolveEndpoint());
  return client;
}

async function checkDocker() {
  try {
    const docker = await getDocker();
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Docker did not respond')), 8000); });
    const info = await Promise.race([docker.info(), timeout]).finally(() => clearTimeout(timer));
    return { available: true, version: info.ServerVersion };
  } catch (err) {
    client = null; // the endpoint may change once Docker Desktop starts
    return { available: false, error: err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? 'Docker is not running' : err.message };
  }
}

module.exports = { getDocker, checkDocker };
