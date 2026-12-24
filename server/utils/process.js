const { spawn } = require('child_process');
const { StoppedError } = require('./errors');

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Child processes handle untrusted repositories, so they get only what the
 * tools need. API keys and tokens from this server's environment stay here.
 */
function safeEnv(extra = {}) {
  const keep = [
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR',
    'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ];
  const result = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (keep.includes(name.toUpperCase())) result[name] = value;
  }
  return { ...result, ...extra };
}

/** Turn arbitrary output chunks into clean, whole lines. */
function lineSplitter(onLine) {
  const decoder = new TextDecoder('utf-8');
  let rest = '';
  const emit = (line) => {
    // Progress bars rewrite a line with \r; keep only its final state.
    const clean = line.replace(ANSI, '').replace(/\r+$/, '').split('\r').pop().trimEnd();
    if (clean) onLine(clean);
  };
  return {
    write(chunk) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split('\n');
      rest = lines.pop();
      if (rest.length > 16384) { lines.push(rest); rest = ''; }
      lines.forEach(emit);
    },
    end() {
      rest += decoder.decode();
      if (rest) emit(rest);
      rest = '';
    },
  };
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill());
  } else {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }
}

/**
 * Run a command without a shell.
 * Resolves with { code, output, stdout, timedOut }; rejects only if it cannot
 * start or the session is stopped.
 */
function run(command, args, { cwd, env, input, timeoutMs, signal, onLine = () => {}, captureStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new StoppedError());

    const child = spawn(command, args, { cwd, env: env || safeEnv(), windowsHide: true, shell: false });
    const tail = [];
    let stdout = '';
    let timedOut = false;

    const collect = (line) => {
      tail.push(line);
      if (tail.length > 400) tail.shift();
      onLine(line);
    };
    const out = lineSplitter(collect);
    const err = lineSplitter(collect);

    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs) : null;
    const onAbort = () => killTree(child);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const finish = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (captureStdout) {
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', chunk => { stdout += chunk; });
    } else {
      child.stdout.on('data', chunk => out.write(chunk));
    }
    child.stderr.on('data', chunk => err.write(chunk));
    child.stdin.on('error', () => {});
    child.stdin.end(input);

    child.on('error', (error) => { finish(); reject(error); });
    child.on('close', (code) => {
      finish();
      out.end();
      err.end();
      if (signal && signal.aborted) return reject(new StoppedError());
      resolve({ code, output: tail.join('\n'), stdout, timedOut });
    });
  });
}

module.exports = { run, safeEnv, lineSplitter };
