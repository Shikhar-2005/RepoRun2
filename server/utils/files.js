const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules', '__pycache__', 'vendor', 'dist', 'build', 'target', 'venv', 'env', 'coverage',
  'test', 'tests', '__tests__', 'spec', 'e2e', 'fixtures',
]);

function isDir(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function exists(...parts) {
  return fs.existsSync(path.join(...parts));
}

/** Read a text file, or return '' when it is missing or unreadable. */
function read(...parts) {
  try {
    const data = fs.readFileSync(path.join(...parts));
    // Windows PowerShell often saves requirements.txt as UTF-16.
    if (data[0] === 0xff && data[1] === 0xfe) return data.toString('utf16le').slice(1);
    return data.toString('utf-8').replace(/^\ufeff/, '');
  } catch {
    return '';
  }
}

function readJson(...parts) {
  try { return JSON.parse(read(...parts)); } catch { return null; }
}

/** Names in a folder; directories first asked for via `dirs`. */
function list(dir, { dirs = false } = {}) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => (dirs ? entry.isDirectory() : entry.isFile()))
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Find the first matching name in a folder, ignoring letter case. */
function findName(dir, candidates) {
  const names = list(dir);
  for (const candidate of candidates) {
    const found = names.find(name => name.toLowerCase() === candidate.toLowerCase());
    if (found) return found;
  }
  return null;
}

/** Source files under a folder as relative POSIX paths, shallowest first. */
function sourceFiles(root, extensions, maxDepth = 3, limit = 800) {
  const found = [];
  let level = [''];
  for (let depth = 0; depth <= maxDepth && level.length; depth++) {
    const next = [];
    for (const relative of level) {
      const dir = path.join(root, relative);
      for (const name of list(dir)) {
        if (extensions.some(ext => name.endsWith(ext))) found.push(relative ? `${relative}/${name}` : name);
        if (found.length >= limit) return found;
      }
      for (const name of list(dir, { dirs: true })) {
        if (!name.startsWith('.') && !SKIP_DIRS.has(name.toLowerCase())) next.push(relative ? `${relative}/${name}` : name);
      }
    }
    level = next;
  }
  return found;
}

/** Every file in the repository as relative POSIX paths. */
function fileTree(root, limit = 5000) {
  const files = [];
  const queue = [''];
  while (queue.length && files.length < limit) {
    const relative = queue.shift();
    const dir = path.join(root, relative);
    for (const name of list(dir)) files.push(relative ? `${relative}/${name}` : name);
    for (const name of list(dir, { dirs: true })) {
      if (name !== '.git' && name !== 'node_modules') queue.push(relative ? `${relative}/${name}` : name);
    }
  }
  return files.slice(0, limit);
}

module.exports = { SKIP_DIRS, isDir, exists, read, readJson, list, findName, sourceFiles, fileTree };
