/**
 * End-to-end checks with real GitHub repositories and Docker.
 * Needs Docker and an internet connection: npm run test:docker
 *
 * Add part of a name to run only matching checks: npm run test:docker -- django
 */

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { startMockAi } = require('./helpers/mockAi');

const PORT = parseInt(process.env.E2E_PORT, 10) || 3990;
const BASE = `http://localhost:${PORT}`;
const PARALLEL = 4;
const only = process.argv.slice(2).join(' ').toLowerCase();
const SITE = 'https://github.com/mdn/beginner-html-site';

async function api(route, method = 'GET', body = undefined) {
  const response = await fetch(BASE + route, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(`${route}: ${data.message}`);
  return data;
}

const pause = ms => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Run a repository, answer any questions, and wait for the result. */
async function runRepo(repoUrl, options = {}, answers = {}) {
  const { sessionId } = await api('/api/repo/run', 'POST', { repoUrl, ...options });
  for (;;) {
    const { session } = await api(`/api/session/${sessionId}`);
    if (['ready', 'error', 'completed'].includes(session.status)) return session;
    if (session.status === 'waiting_for_input') await api(`/api/resolution/${sessionId}`, 'POST', { resolutions: { envVars: {}, ...answers } });
    await pause(700);
  }
}

async function page(session) {
  assert.equal(session.status, 'ready', session.error);
  assert.ok(session.previewUrl, 'no preview address');
  const response = await fetch(session.previewUrl);
  return { status: response.status, text: await response.text() };
}

function terminal(session, command) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://localhost:${PORT}${session.terminalUrl}`, { origin: BASE });
    let text = '';
    const timer = setTimeout(() => { socket.close(); reject(new Error(`terminal gave no answer: ${text}`)); }, 15000);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'input', data: `${command}\n` })));
    socket.on('message', (data) => {
      text += data;
      if (text.includes('result-42')) { clearTimeout(timer); socket.close(); resolve(); }
    });
    socket.on('error', reject);
  });
}

const python = (code, port) => `FROM python:3.12\nEXPOSE ${port}\nCMD ["python","-u","-c",${JSON.stringify(code)}]\n`;

const checks = {
  'static site, with terminal and limits': async () => {
    const session = await runRepo(SITE);
    assert.match((await page(session)).text, /Mozilla/);
    await terminal(session, 'echo result-$((40+2))');
    const [info] = JSON.parse(execFileSync('docker', ['inspect', session.containerId], { encoding: 'utf-8' }));
    assert.equal(info.HostConfig.Memory, 1024 ** 3);
    assert.deepEqual(info.HostConfig.CapDrop, ['ALL']);
    for (const [binding] of Object.values(info.HostConfig.PortBindings)) assert.equal(binding.HostIp, '127.0.0.1');
    return session;
  },
  'Express app': async () => {
    const session = await runRepo('https://github.com/heroku/node-js-getting-started');
    assert.match((await page(session)).text, /Node/);
    return session;
  },
  'Django app': async () => {
    const session = await runRepo('https://github.com/heroku/python-getting-started');
    assert.equal(session.source, 'template');
    assert.match((await page(session)).text, /Python/);
    return session;
  },
  'Go app': async () => {
    const session = await runRepo('https://github.com/heroku/go-getting-started');
    assert.match((await page(session)).text, /Go/);
    return session;
  },
  'PHP app': async () => {
    const session = await runRepo('https://github.com/heroku/php-getting-started');
    assert.match((await page(session)).text, /PHP/);
    return session;
  },
  'Java app with a database': async () => {
    const session = await runRepo('https://github.com/heroku/java-getting-started');
    assert.match((await page(session)).text, /Java/);
    return session;
  },
  'Rails app with a database': async () => {
    const session = await runRepo('https://github.com/heroku/ruby-getting-started');
    assert.match((await page(session)).text, /Ruby/);
    return session;
  },
  'own Dockerfile': async () => {
    const session = await runRepo('https://github.com/docker/welcome-to-docker');
    assert.equal(session.source, 'dockerfile');
    assert.equal((await page(session)).status, 200);
    return session;
  },
  'Compose project in a folder, with a database and proxy': async () => {
    const session = await runRepo('https://github.com/docker/awesome-compose/tree/master/nginx-golang-mysql');
    assert.equal(session.source, 'compose', session.notice);
    assert.match((await page(session)).text, /Blog post/);
    return session;
  },
  'broken build repaired by AI': async () => {
    const { status, data } = await api('/api/deploy', 'POST', { repoUrl: SITE, dockerfile: 'FROM nginx:alpine\nRUN echo broken-build && exit 1\n' });
    assert.equal(status, 'success', data.lastError);
    assert.equal(data.attempts, 2);
    assert.equal(data.healHistory[0].stage, 'build');
    assert.match(data.healHistory[0].errorSnippet, /broken-build/);
    assert.equal((await fetch(data.previewUrl)).status, 200);
    return { id: data.sessionId };
  },
  'crash on start repaired by AI': async () => {
    const { status, data } = await api('/api/deploy', 'POST', { repoUrl: SITE, dockerfile: python('raise SystemExit("crash-on-start")', 8000) });
    assert.equal(status, 'success', data.lastError);
    assert.equal(data.healHistory[0].stage, 'start');
    assert.match(data.healHistory[0].errorSnippet, /crash-on-start/);
    return { id: data.sessionId };
  },
  'app that listens on another port, inside the container only': async () => {
    const code = 'import http.server as h; h.HTTPServer(("127.0.0.1", 4567), h.SimpleHTTPRequestHandler).serve_forever()';
    const session = await runRepo(SITE, { overrides: { dockerfile: python(code, 3000) } });
    assert.equal((await page(session)).status, 200);
    assert.equal(session.ports.container, 4567);
    return session;
  },
  'script that finishes': async () => {
    const session = await runRepo(SITE, { overrides: { dockerfile: python('print("done")', 3000) } });
    assert.equal(session.status, 'completed', session.error);
    return session;
  },
  'environment variables reach the app, not the logs': async () => {
    const code = 'import os,http.server as h\nprint("value:", os.environ["MY_KEY"])\nclass H(h.BaseHTTPRequestHandler):\n def do_GET(s):\n  s.send_response(200); s.end_headers(); s.wfile.write(os.environ["MY_KEY"].encode())\nh.HTTPServer(("", int(os.environ["PORT"])), H).serve_forever()';
    const session = await runRepo(SITE, { overrides: { dockerfile: python(code, 3000), envVars: { MY_KEY: 'private $value' } } });
    assert.equal((await page(session)).text, 'private $value');
    const events = await new Promise((resolve, reject) => {
      const controller = new AbortController();
      fetch(`${BASE}/api/repo/status/${session.id}`, { signal: controller.signal }).then(async (response) => {
        let text = '';
        for await (const chunk of response.body) {
          text += Buffer.from(chunk).toString();
          if (text.includes('"type":"ready"')) break;
        }
        controller.abort();
        resolve(text);
      }).catch(reject);
    });
    assert.match(events, /value: \[hidden\]/);
    assert.doesNotMatch(events, /private \$value/);
    return session;
  },
};

function repair(body) {
  const text = body.messages[1].content;
  return { reasoning: 'Replaced the failing step.', dockerfile: /crash-on-start/.test(text) ? python('import http.server as h; h.test(port=8000)', 8000) : 'FROM nginx:alpine\nCOPY . /usr/share/nginx/html\nEXPOSE 80\n' };
}

function leftovers() {
  const label = `label=com.reporun.instance=reporun2-${PORT}`;
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf-8' }).trim();
  return [docker('ps', '-aq', '--filter', label), docker('network', 'ls', '-q', '--filter', label), docker('images', '-q', '--filter', label),
    docker('ps', '-aq', '--filter', `name=reporun2-${PORT}-`), docker('volume', 'ls', '-q', '--filter', `name=reporun2-${PORT}-`)].filter(Boolean);
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reporun2-e2e-'));
  const ai = await startMockAi(repair);
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, CACHE_DIR: path.join(dataDir, 'cache'), LOG_LEVEL: 'error', AI_BASE_URL: ai.url, AI_MODEL: 'test', AI_API_KEY: 'test', RUN_LIMIT_MAX: '100' },
    stdio: 'inherit',
  });

  let failed = 0;
  try {
    for (let i = 0; ; i++) {
      try {
        const health = await api('/api/health');
        if (!health.docker.available) throw new Error('Docker is not running');
        break;
      } catch (err) {
        if (i > 40) throw err;
        await pause(500);
      }
    }

    const queue = Object.entries(checks).filter(([name]) => name.toLowerCase().includes(only));
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const [name, check] = item;
        const started = Date.now();
        try {
          const session = await check();
          await api(`/api/session/${session.id}`, 'DELETE');
          console.log(`✔ ${name} (${Math.round((Date.now() - started) / 1000)}s)`);
        } catch (err) {
          failed += 1;
          console.log(`✖ ${name}\n  ${err.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));

    for (const { id } of (await api('/api/sessions')).sessions) await api(`/api/session/${id}`, 'DELETE');
    const left = leftovers();
    if (left.length) { failed += 1; console.log(`✖ everything is removed afterwards\n  ${left.join('\n  ')}`); } else console.log('✔ everything is removed afterwards');
  } finally {
    server.kill();
    await ai.close();
    await pause(300);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log(failed ? `${failed} failed` : 'All Docker checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err.message); process.exit(1); });
