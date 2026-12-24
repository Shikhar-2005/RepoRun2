const { makeRepo, dataDir } = require('./helpers/setup');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { scan } = require('../utils/secretScanner');
const cache = require('../services/cacheManager');
const planner = require('../services/planner');
const sessions = require('../services/sessionManager');

const byName = result => Object.fromEntries(result.variables.map(item => [item.name, item]));

test('reads .env.example and source code', () => {
  const dir = makeRepo({
    '.env.example': '# Your Stripe key\nSTRIPE_SECRET_KEY=your-key-here\nSITE_NAME="My site" # shown on top\nSESSION_SECRET=\nPORT=4000\nDATABASE_URL=postgres://localhost/db\n',
    'index.js': 'const a = process.env.API_URL || "x"; const b = process.env.X; const c = process.env.SENDGRID_API_KEY;',
  });
  const result = scan(dir, { language: 'node', services: [] });
  const found = byName(result);
  assert.equal(found.STRIPE_SECRET_KEY.required, true);
  assert.equal(found.STRIPE_SECRET_KEY.description, 'Your Stripe key');
  assert.equal(found.STRIPE_SECRET_KEY.service.service, 'Stripe');
  assert.equal(found.SITE_NAME.defaultValue, 'My site');
  assert.equal(found.SESSION_SECRET.required, false, 'a safe development value is used');
  assert.equal(found.DATABASE_URL.autoProvision, true);
  assert.deepEqual(result.services, ['postgres']);
  assert.equal(found.PORT, undefined);
  assert.equal(found.X, undefined);
  assert.equal(found.API_URL.required, false);
  assert.equal(found.SENDGRID_API_KEY.required, true);
});

test('a committed .env supplies working values, examples fill the gaps', () => {
  const found = byName(scan(makeRepo({
    '.env': 'ENVIRONMENT="development"\nSTRIPE_API_KEY=\nMODE=real\n', '.env.example': 'STRIPE_API_KEY=\nMODE=example\n',
  })));
  assert.equal(found.ENVIRONMENT.defaultValue, 'development');
  assert.equal(found.MODE.defaultValue, 'real');
  assert.equal(found.STRIPE_API_KEY.required, true);
});

test('container values: databases and defaults, then user input', () => {
  const dir = makeRepo({ 'package.json': { scripts: { start: 'node i.js' }, dependencies: { pg: '8' } }, 'i.js': '', '.env.example': 'MODE=demo\nJWT_SECRET=\n' });
  const project = planner.inspect({ workPath: dir });
  const values = planner.buildEnvVars(project, { MODE: 'mine' });
  assert.equal(values.MODE, 'mine');
  assert.match(values.JWT_SECRET, /^dev-/);
  assert.match(values.DATABASE_URL, /^postgresql:/);
});

test('the cache never stores secret values', () => {
  cache.set('a/b', { startCommand: 'npm start', envVars: { KEY: 'super-secret-value' }, secrets: ['super-secret-value'] });
  assert.equal(cache.get('a/b').startCommand, 'npm start');
  const saved = fs.readFileSync(path.join(dataDir, 'cache', 'repo-setups.json'), 'utf-8');
  assert.doesNotMatch(saved, /super-secret|envVars|KEY/);
});

test('secret values are hidden in logs and public data', async () => {
  const session = sessions.create({ owner: 'a', repo: 'b' });
  sessions.addSecrets(session, { KEY: 'super-secret-value', FLAG: 'true' });
  sessions.emit(session, { type: 'run_log', message: 'key=super-secret-value flag=true' });
  assert.equal(session.events[0].message, 'key=[hidden] flag=true');
  assert.doesNotMatch(JSON.stringify(sessions.toPublic(session)), /super-secret/);
  await sessions.stop(session);
});
