const { makeRepo, dataDir } = require('./helpers/setup');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const policy = require('../services/composePolicy');

const dir = makeRepo({ 'compose.yaml': '', 'src/index.html': '', '.env': 'A=1' });
const problem = (service, rest = {}) => policy.findProblem({ services: { web: { image: 'x', ...service } }, ...rest }, dir);

test('allows ordinary projects', () => {
  assert.equal(problem({
    build: { context: dir, dockerfile: 'Dockerfile' }, ports: [{ target: 80 }], environment: { A: '1' }, depends_on: { db: {} }, privileged: false,
    volumes: [{ type: 'bind', source: path.join(dir, 'src'), target: '/src' }, { type: 'volume', source: 'data', target: '/data' }],
  }, { volumes: { data: { name: 'p_data' } }, networks: { default: { name: 'p_default' } } }), null);
});

test('blocks everything that reaches outside the sandbox', () => {
  const outside = path.join(dataDir, 'elsewhere');
  const blocked = {
    privileged: [{ privileged: true }],
    'docker socket': [{ volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/s' }] }],
    'host folder': [{ volumes: [{ type: 'bind', source: outside, target: '/s' }] }],
    'parent folder': [{ volumes: [{ type: 'bind', source: path.join(dir, '..'), target: '/s' }] }],
    'neighbour with the same prefix': [{ volumes: [{ type: 'bind', source: `${dir}0`, target: '/s' }] }],
    'host network': [{ network_mode: 'host' }],
    'host processes': [{ pid: 'host' }],
    'host ipc': [{ ipc: 'host' }],
    devices: [{ devices: ['/dev/sda:/dev/sda'] }],
    capability: [{ cap_add: ['SYS_ADMIN'] }],
    'all capabilities': [{ cap_add: ['ALL'] }],
    'no seccomp': [{ security_opt: ['seccomp=unconfined'] }],
    'other containers': [{ volumes_from: ['container:other'] }],
    provider: [{ provider: { type: 'x' } }],
    'unknown option': [{ brand_new_option: true }],
    gpu: [{ deploy: { resources: { reservations: { devices: [{ capabilities: ['gpu'] }] } } } }],
    'build outside': [{ build: { context: outside } }],
    'extra build context': [{ build: { context: dir, additional_contexts: { x: outside } } }],
    'build with ssh': [{ build: { context: dir, ssh: ['default'] } }],
    'build on host network': [{ build: { context: dir, network: 'host' } }],
    'privileged build': [{ build: { context: dir, privileged: true } }],
    'env file outside': [{ env_file: [{ path: path.join(outside, '.env') }] }],
    'external volume': [{}, { volumes: { v: { external: true } } }],
    'bind through volume options': [{}, { volumes: { v: { driver_opts: { type: 'none', o: 'bind', device: '/' } } } }],
    'external network': [{}, { networks: { n: { external: true } } }],
    'host secret file': [{}, { secrets: { s: { file: outside } } }],
  };
  for (const [name, args] of Object.entries(blocked)) assert.ok(problem(...args), `${name} must be blocked`);
});

test('chooses the web app for the preview', () => {
  const ports = target => [{ target, protocol: 'tcp' }];
  assert.equal(policy.choosePreview({ services: { db: { image: 'postgres', ports: ports(5432) } } }), null);
  assert.equal(policy.choosePreview({ services: { db: { ports: ports(5432) }, adminer: { image: 'adminer', ports: ports(8080) }, frontend: { build: {}, ports: ports(80) }, api: { build: {}, ports: ports(3000) } } }).service, 'frontend');
});

test('adds limits, localhost-only ports and user values', async () => {
  const project = {
    name: 'mine',
    services: {
      web: { build: { context: dir, tags: ['node:22'] }, image: 'node:22', container_name: 'web', restart: 'always', environment: { KEY: null, SET: 'yes' }, ports: [{ target: 80, published: '8080', protocol: 'tcp' }], env_file: [{ path: path.join(dir, 'missing.env') }], security_opt: ['no-new-privileges:false'] },
      worker: { image: 'node:22' },
    },
  };
  const safe = await policy.prepare(project, dir, { KEY: 'pa$$word', SET: 'no' }, async wanted => wanted + 1);
  const { web, worker } = safe.services;
  assert.equal(safe.name, undefined);
  assert.deepEqual(web.ports, [{ target: 80, published: '8081', protocol: 'tcp', host_ip: '127.0.0.1', mode: 'ingress' }]);
  assert.deepEqual(web.environment, { KEY: 'pa$$$$word', SET: 'yes' });
  assert.deepEqual(web.security_opt, ['no-new-privileges:true']);
  assert.equal(web.mem_limit, '1g');
  assert.equal(web.pids_limit, 512);
  assert.equal(web.image, undefined, 'must not overwrite a local image name');
  assert.equal(web.build.tags, undefined);
  assert.equal(web.env_file, undefined);
  assert.equal(web.container_name, undefined);
  assert.ok(worker.build, 'a service that reuses the built image is built too');
  assert.equal(project.services.web.container_name, 'web', 'the original is unchanged');
});
