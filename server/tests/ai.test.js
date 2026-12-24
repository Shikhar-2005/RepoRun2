const { makeRepo } = require('./helpers/setup');
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../config');
const ai = require('../services/aiClient');
const { startMockAi } = require('./helpers/mockAi');

const GOOD = { detected_stack: 'Node.js', dockerfile: 'FROM node:22\nCMD ["node","a.js"]', required_envs: ['API_KEY', 'PORT', 'bad name'], build_command_explanation: 'Runs it.' };
let mock;

async function use(respond) {
  mock = await startMockAi(respond);
  Object.assign(config.ai, { baseUrl: mock.url, model: 'test-model', apiKey: 'test-key' });
}
beforeEach(() => { mock = null; });
afterEach(async () => {
  if (mock) await mock.close();
  Object.assign(config.ai, { baseUrl: '', model: '', apiKey: '' });
});

test('is off until it is set up', async () => {
  assert.equal(ai.isAvailable(), false);
  Object.assign(config.ai, { baseUrl: 'https://ai.example.com/v1', model: 'm' });
  assert.equal(ai.isAvailable(), false, 'remote services need a key');
  config.ai.baseUrl = 'http://localhost:9999/v1';
  assert.equal(ai.isAvailable(), true, 'local models do not');
  config.ai.baseUrl = '';
  await assert.rejects(ai.generateDockerfile(makeRepo({ a: '' })), { code: 'AI_NOT_CONFIGURED' });
});

test('writes a Dockerfile from key files, never from private ones', async () => {
  await use(() => GOOD);
  const dir = makeRepo({
    'package.json': '{"name":"KEYFILE"}', '.env': 'TOKEN=PRIVATE1', '.env.production': 'TOKEN=PRIVATE2', 'Dockerfile.key': 'PRIVATE3', 'secrets/compose.yml': 'NESTED',
    'config/id_rsa': 'PRIVATE4', 'credentials.json': 'PRIVATE5', 'README.md': 'READMETEXT',
  });
  const result = await ai.generateDockerfile(dir, { services: ['postgres'] });
  assert.equal(result.stack, 'Node.js');
  assert.match(result.dockerfile, /^FROM node:22\n/);
  assert.deepEqual(result.requiredEnvs, ['API_KEY']);

  const [request] = mock.requests;
  assert.equal(request.url, '/v1/chat/completions');
  assert.equal(request.authorization, 'Bearer test-key');
  assert.equal(request.body.model, 'test-model');
  const sent = JSON.stringify(request.body.messages);
  assert.match(sent, /KEYFILE/);
  assert.match(sent, /READMETEXT/);
  assert.match(sent, /postgres/);
  assert.doesNotMatch(sent, /PRIVATE/);
});

test('retries without optional settings, and when the service is busy', async () => {
  await use((body, call) => {
    if (body.response_format) return { status: 400, body: '{"error":"unsupported"}' };
    return call === 2 ? { status: 503 } : GOOD;
  });
  assert.equal((await ai.generateDockerfile(makeRepo({ a: '' }))).stack, 'Node.js');
  assert.equal(mock.requests.length, 3);
});

test('explains a rejected key without repeating it', async () => {
  await use(() => ({ status: 401, body: '{"error":"bad key test-key"}' }));
  await assert.rejects(ai.generateDockerfile(makeRepo({ a: '' })), (err) => err.code === 'AI_KEY_REJECTED' && !err.message.includes('test-key'));
});

test('accepts wrapped answers and rejects unusable ones', async () => {
  assert.deepEqual(ai.parseReply('Sure!\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(ai.parseReply('Here: {"a":1} done'), { a: 1 });
  assert.throws(() => ai.parseReply('no'), { code: 'AI_BAD_ANSWER' });
  await use(() => ({ dockerfile: 'rm -rf /' }));
  await assert.rejects(ai.generateDockerfile(makeRepo({ a: '' })), { code: 'AI_BAD_ANSWER' });
});
