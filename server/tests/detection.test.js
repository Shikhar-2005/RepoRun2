const { makeRepo } = require('./helpers/setup');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { detect } = require('../services/detectionEngine');
const { templates, parseNodeVersion, parsePythonVersion, parsePhpVersion } = require('../utils/dockerTemplates');

/** Detect a stack and check the listed fields. */
function expect(name, files, expected) {
  test(name, () => {
    const result = detect(makeRepo(files));
    for (const [field, value] of Object.entries(expected)) assert.deepEqual(result[field], value, field);
  });
}

expect('Express app', {
  'package.json': { scripts: { start: 'node index.js' }, dependencies: { express: '4', pg: '8' } }, 'index.js': '',
}, { language: 'node', framework: 'express', startCommand: 'npm start', confidence: 'high', services: ['postgres'], port: 3000 });

expect('Vite app is reachable from outside the container', {
  'package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '5' } }, 'pnpm-lock.yaml': '',
}, { framework: 'vite', packageManager: 'pnpm', startCommand: 'pnpm run dev --host 0.0.0.0', port: 5173 });

expect('npm needs "--" before extra arguments', {
  'package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '5' } },
}, { startCommand: 'npm run dev -- --host 0.0.0.0' });

expect('Next.js app', {
  'package.json': { scripts: { dev: 'next dev', build: 'next build', start: 'next start' }, dependencies: { next: '15', react: '19' } }, 'yarn.lock': '',
}, { framework: 'nextjs', packageManager: 'yarn', startCommand: 'yarn run dev', confidence: 'high' });

expect('package without scripts uses its entry file', {
  'package.json': { dependencies: { express: '4' } }, 'server.js': '',
}, { startCommand: 'node server.js', confidence: 'medium' });

expect('Django app in a folder', {
  'requirements.txt': 'Django==5.0\npsycopg2-binary\n', 'site/manage.py': '',
}, { framework: 'django', startCommand: 'cd site && python manage.py migrate --noinput; python manage.py runserver 0.0.0.0:8000', services: ['postgres'], port: 8000 });

expect('FastAPI app with its own variable name', {
  'requirements.txt': 'fastapi\n', 'main.py': 'from fastapi import FastAPI\napi = FastAPI()\n',
}, { framework: 'fastapi', startCommand: 'uvicorn main:api --host 0.0.0.0 --port 8000', extraPackages: ['uvicorn'] });

expect('Flask app', {
  'requirements.txt': 'flask', 'app.py': 'from flask import Flask\napp = Flask(__name__)\n',
}, { framework: 'flask', startCommand: 'FLASK_APP=app.py flask run --host=0.0.0.0 --port=5000', port: 5000 });

expect('Go app', {
  'go.mod': 'module x\n\ngo 1.22\nrequire github.com/gin-gonic/gin v1.9.0\n', 'cmd/server/main.go': 'package main\n',
}, { language: 'go', framework: 'gin', startCommand: 'go run ./cmd/server', version: '1.22' });

expect('PHP app served from its web folder', {
  'composer.json': { require: { php: '^8.4' } }, 'web/index.php': '',
}, { language: 'php', startCommand: 'php -S 0.0.0.0:8000 -t web', version: '^8.4', confidence: 'medium' });

expect('static site', { 'index.html': '<h1>Hi</h1>' }, { language: 'html', confidence: 'high', port: 80 });

expect('unknown repository', { 'notes.txt': 'hello' }, { language: 'unknown', confidence: 'low', startCommand: null });

expect('own Dockerfile and Compose file', {
  Dockerfile: 'FROM alpine', 'compose.yaml': 'services: {}',
}, { hasDockerfile: true, dockerfilePath: 'Dockerfile', hasDockerCompose: true, composeFile: 'compose.yaml', confidence: 'high', language: 'docker' });

test('workspaces list their apps', () => {
  const dir = makeRepo({
    'package.json': { private: true, workspaces: ['apps/*'] },
    'apps/api/package.json': { scripts: { start: 'node i.js' } }, 'apps/api/i.js': '',
    'apps/web/package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '5' } },
  });
  assert.deepEqual([...detect(dir).monorepoPackages].sort(), ['apps/api', 'apps/web']);
});

test('separate backend and frontend folders are listed', () => {
  const dir = makeRepo({
    'backend/requirements.txt': 'flask', 'backend/app.py': 'app = Flask(__name__)',
    'frontend/package.json': { scripts: { dev: 'vite' }, devDependencies: { vite: '5' } },
  });
  assert.deepEqual([...detect(dir).monorepoPackages].sort(), ['backend', 'frontend']);
});

test('language versions', () => {
  assert.equal(parseNodeVersion('18.x'), '18');
  assert.equal(parseNodeVersion('>=18'), '22');
  assert.equal(parseNodeVersion('>=16 <19'), '18');
  assert.equal(parseNodeVersion(null), '22');
  assert.equal(parsePythonVersion('^3.10'), '3.10');
  assert.equal(parsePythonVersion('>=3.8'), '3.12');
  assert.equal(parsePhpVersion('^8.4'), '8.4');
  assert.equal(parsePhpVersion('>=7.4'), '8.3');
});

test('templates do not require a lockfile and expose the right port', () => {
  const node = templates.node({ packageManager: 'npm', startCommand: 'npm start', port: 3000 });
  assert.match(node, /if \[ -f package-lock\.json \]/);
  assert.match(node, /EXPOSE 3000/);
  assert.match(node, /CMD \["\/bin\/sh","-c","npm start"\]/);
  const gradle = templates.java({ packageManager: 'gradle', startCommand: 'gradle run' });
  assert.match(gradle, /FROM gradle:8-jdk21/);
  assert.match(gradle, /assemble --no-daemon/);
  assert.match(templates.java({ packageManager: 'maven', hasWrapper: true }), /MAVEN_CONFIG= \.\/mvnw/);
  for (const [name, template] of Object.entries(templates)) {
    const text = template({ startCommand: 'run', port: 1234 });
    assert.match(text, /^FROM \S+/m, name);
    assert.doesNotMatch(text, /undefined|null\b(?!\s*\|\|)/, name);
  }
});
