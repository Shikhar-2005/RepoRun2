/* Isolated settings for tests. Load this before any server module. */

const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reporun2-test-'));
Object.assign(process.env, {
  PORT: '3987', HOST: '127.0.0.1', DATA_DIR: dataDir, CACHE_DIR: path.join(dataDir, 'cache'), LOG_LEVEL: 'silent',
  AI_API_KEY: '', AI_BASE_URL: '', AI_MODEL: '', GITHUB_TOKEN: '', ALLOWED_HOSTS: '', MAX_BUILD_ATTEMPTS: '3', RUN_LIMIT_MAX: '1000',
});
process.on('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));

let count = 0;

/** Create a small repository from { 'path/file': 'content' }. */
function makeRepo(files) {
  const dir = path.join(dataDir, 'clones', `repo-${++count}`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

module.exports = { dataDir, makeRepo };
