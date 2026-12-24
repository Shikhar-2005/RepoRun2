/** Repo Fetcher: clones a public GitHub repository into a temporary folder. */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const { AppError } = require('../utils/errors');
const { run, safeEnv } = require('../utils/process');
const { splitTreePath } = require('../utils/github');

const GIT_SETTINGS = [
  // Keep Linux line endings: Windows ones break shell scripts in containers.
  '-c', 'core.autocrlf=false',
  '-c', 'core.eol=lf',
  '-c', 'core.longpaths=true',
  '-c', 'core.symlinks=false',
  // Never use credentials saved on this computer.
  '-c', 'credential.helper=',
];

function gitEnv(token) {
  const env = safeEnv({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1' });
  if (token) {
    // Passed through the environment so it never appears in a command line.
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  return env;
}

async function git(args, options) {
  let result;
  try {
    result = await run('git', [...GIT_SETTINGS, ...args], options);
  } catch (err) {
    if (err.code === 'ENOENT') throw new AppError('Git is not installed or not on your PATH.', { status: 503, code: 'GIT_MISSING' });
    throw err;
  }
  if (result.timedOut) throw new AppError('Cloning took too long. The repository may be very large.', { status: 504, code: 'CLONE_TIMEOUT' });
  return result;
}

/** Try anonymously first, then with the optional token (private repos). */
async function withAccess(action) {
  const first = await action(null);
  if (first.code === 0 || !config.githubToken) return first;
  return action(config.githubToken);
}

function cloneError(owner, repo, output) {
  if (/not found|could not read Username|Authentication failed|terminal prompts disabled|403|401/i.test(output)) {
    return new AppError(`Repository not found: ${owner}/${repo}. It may be private or misspelled.`, { status: 404, code: 'REPO_NOT_FOUND' });
  }
  if (/Could not resolve host|unable to access|Connection/i.test(output)) {
    return new AppError('Could not reach GitHub. Check your internet connection.', { status: 502, code: 'GITHUB_UNREACHABLE' });
  }
  return new AppError(`Could not clone ${owner}/${repo}: ${output.split('\n').pop()}`, { status: 502, code: 'CLONE_FAILED' });
}

async function resolveTree({ owner, repo, treePath }, url, signal) {
  if (!treePath) return { ref: null, subdir: '' };
  const result = await withAccess(token => git(['ls-remote', '--heads', '--tags', '--refs', '--', url], {
    env: gitEnv(token), timeoutMs: config.cloneTimeoutMs, signal, captureStdout: true,
  }));
  if (result.code !== 0) throw cloneError(owner, repo, result.output);
  const refs = result.stdout.split('\n')
    .map(line => line.match(/\trefs\/(?:heads|tags)\/(.+)$/))
    .filter(Boolean)
    .map(match => match[1].trim());
  const found = splitTreePath(treePath, refs);
  if (!found) throw new AppError(`Branch or folder not found: ${treePath}`, { status: 404, code: 'REF_NOT_FOUND' });
  return found;
}

/** True when `target` is `root` itself or inside it, following links. */
function isInside(root, target) {
  try {
    const relative = path.relative(fs.realpathSync(root), fs.realpathSync(target));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  } catch {
    return false;
  }
}

/**
 * @returns {{ rootPath: string, workPath: string, ref: string|null, subdir: string, commit: string }}
 *   rootPath is the clone; workPath is the linked folder inside it.
 */
async function cloneRepo(target, { signal } = {}) {
  const { owner, repo } = target;
  const url = `https://github.com/${owner}/${repo}.git`;
  const { ref, subdir } = await resolveTree(target, url, signal);

  const rootPath = path.join(config.cloneDir, `${repo.slice(0, 30)}-${crypto.randomBytes(5).toString('hex')}`);
  fs.mkdirSync(config.cloneDir, { recursive: true });
  logger.info('Cloning repo', { owner, repo, ref });

  try {
    const result = await withAccess(async (token) => {
      await cleanup(rootPath);
      return git(['clone', '--depth', '1', '--single-branch', '--no-tags', ...(ref ? ['--branch', ref] : []), '--', url, rootPath], {
        env: gitEnv(token), timeoutMs: config.cloneTimeoutMs, signal,
      });
    });
    if (result.code !== 0) throw cloneError(owner, repo, result.output);

    const sizeMB = getDirSize(rootPath) / 1024 / 1024;
    if (sizeMB > config.maxRepoSizeMB) {
      throw new AppError(`Repository is too large (${sizeMB.toFixed(0)} MB; the limit is ${config.maxRepoSizeMB} MB).`, { status: 413, code: 'REPO_TOO_LARGE' });
    }

    const workPath = path.join(rootPath, subdir);
    if (subdir && (!isInside(rootPath, workPath) || !fs.statSync(workPath).isDirectory())) {
      throw new AppError(`Folder not found in the repository: ${subdir}`, { status: 404, code: 'REF_NOT_FOUND' });
    }

    const head = await git(['rev-parse', 'HEAD'], { cwd: rootPath, captureStdout: true, signal });
    return { rootPath, workPath, ref, subdir, commit: head.stdout.trim() };
  } catch (err) {
    await cleanup(rootPath);
    throw err;
  }
}

function getDirSize(dirPath) {
  let size = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const fullPath = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) size += getDirSize(fullPath);
      else if (entry.isFile()) size += fs.statSync(fullPath).size;
    } catch { /* unreadable entries do not matter for a size estimate */ }
  }
  return size;
}

/** Remove a clone. Refuses to touch anything outside the clone folder. */
async function cleanup(clonePath) {
  if (!clonePath) return;
  const relative = path.relative(config.cloneDir, clonePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
  try {
    await fs.promises.rm(clonePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    logger.warn('Could not remove clone', { path: clonePath, error: err.message });
  }
}

/** Remove clones left behind by a previous run of this server. */
async function cleanupAll() {
  let entries = [];
  try { entries = await fs.promises.readdir(config.cloneDir); } catch { return; }
  await Promise.all(entries.map(entry => cleanup(path.join(config.cloneDir, entry))));
}

module.exports = { cloneRepo, cleanup, cleanupAll, isInside };
