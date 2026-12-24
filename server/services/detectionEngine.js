/**
 * Detection Engine: works out how to run a repository by looking at its files.
 *
 * Confidence decides what happens next:
 *   high    run it straight away
 *   medium  a good guess; interfaces may show it for confirmation
 *   low     use the AI service if configured, otherwise ask the user
 */

const path = require('path');
const { SKIP_DIRS, isDir, exists, read, readJson, list, findName, sourceFiles } = require('../utils/files');

const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const PYTHON_MANIFESTS = ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'];
const MANIFESTS = [
  'package.json', ...PYTHON_MANIFESTS, 'go.mod', 'Cargo.toml', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json', 'Dockerfile',
];

const FRAMEWORK_PORTS = {
  vite: 5173, svelte: 5173, sveltekit: 5173, vue: 5173, astro: 4321, angular: 4200, gatsby: 8000,
  django: 8000, fastapi: 8000, flask: 5000, streamlit: 8501, gradio: 7860,
  laravel: 8000, jekyll: 4000,
};
const LANGUAGE_PORTS = { node: 3000, python: 8000, go: 8080, rust: 8080, java: 8080, ruby: 3000, php: 8000, html: 80 };

function emptyResult() {
  return {
    language: 'unknown',
    framework: null,
    version: null,
    packageManager: null,
    startCommand: null,
    buildCommand: null,
    services: [],
    confidence: 'low',
    detectedFiles: [],
    hasDockerfile: false,
    dockerfilePath: null,
    hasDevcontainer: false,
    hasDockerCompose: false,
    composeFile: null,
    monorepoType: null,
    monorepoPackages: null,
    workspace: false,
    workspacePackage: null,
    requiresGpu: false,
    port: 3000,
  };
}

/**
 * @param {string} dir  Folder to inspect.
 * @param {{ workspaceRoot?: string }} options  Root of the workspace when
 *   `dir` is one package inside it (lockfiles usually live at the root).
 */
function detect(dir, { workspaceRoot = null } = {}) {
  const result = emptyResult();

  const dockerfile = findName(dir, ['Dockerfile', 'Containerfile']);
  if (dockerfile) {
    result.hasDockerfile = true;
    result.dockerfilePath = dockerfile;
    result.detectedFiles.push(dockerfile);
  }

  const composeFile = findName(dir, COMPOSE_FILES);
  if (composeFile) {
    result.hasDockerCompose = true;
    result.composeFile = composeFile;
    result.detectedFiles.push(composeFile);
  }

  Object.assign(result, detectDevcontainer(dir));
  if (result.hasDevcontainer) result.detectedFiles.push('.devcontainer');

  const app = detectNode(dir, workspaceRoot)
    || detectPython(dir)
    || detectGo(dir)
    || detectRust(dir)
    || detectJava(dir)
    || detectRuby(dir)
    || detectPhp(dir);

  const repoPackages = workspaceRoot ? null : detectPackages(dir, app);
  if (repoPackages) Object.assign(result, repoPackages);

  const chosen = app
    || (repoPackages ? null : detectHtml(dir))
    || (repoPackages ? null : detectScripts(dir));
  if (chosen) {
    const { files = [], ...fields } = chosen;
    Object.assign(result, fields);
    result.detectedFiles.push(...files);
  }

  if (result.language === 'unknown' && !repoPackages) {
    const command = readmeCommand(dir);
    if (command) {
      result.startCommand = command.text;
      result.language = command.language;
      result.detectedFiles.push('README');
    }
  }

  // The project's own Docker setup is the best source, whatever the language.
  if (result.hasDockerfile) {
    result.confidence = 'high';
    if (result.language === 'unknown') result.language = 'docker';
  }

  result.services = [...new Set(result.services)];
  result.requiresGpu = detectGpu(dir);
  result.port = FRAMEWORK_PORTS[result.framework] || LANGUAGE_PORTS[result.language] || 3000;
  return result;
}

// ── Node.js ──────────────────────────────────────────────────────────────

function detectNode(dir, workspaceRoot) {
  const pkg = readJson(dir, 'package.json');
  if (!pkg || typeof pkg !== 'object') return null;

  const scripts = pkg.scripts || {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const packageManager = nodePackageManager(dir, pkg, workspaceRoot);
  const runScript = name => (name === 'start' ? `${packageManager} start` : `${packageManager} run ${name}`);

  let startCommand = null;
  let confidence = 'low';
  let buildCommand = null;

  const usable = (name) => {
    const body = scripts[name];
    if (!body || /echo\s+["']?Error/i.test(body)) return false;
    // "node index.js" is npm's default and often points at a missing file.
    const file = body.match(/^node\s+([\w./-]+)$/);
    return !file || exists(dir, file[1]) || exists(dir, `${file[1]}.js`);
  };

  const script = ['dev', 'start', 'serve', 'develop'].find(usable);
  if (script) {
    startCommand = makeReachable(runScript(script), scripts[script], packageManager);
    confidence = 'high';
    if (script === 'start' && scripts.build) buildCommand = `${packageManager} run build`;
  } else {
    const entry = [
      typeof pkg.main === 'string' ? pkg.main.replace(/^\.\//, '') : null,
      'server.js', 'app.js', 'main.js', 'api.js', 'index.js',
      'src/server.js', 'src/app.js', 'src/main.js', 'src/index.js',
    ].find(file => file && /^[\w./-]+$/.test(file) && exists(dir, file) && !isDir(path.join(dir, file)));
    if (entry) {
      startCommand = `node ${entry}`;
      confidence = 'medium';
    }
  }

  const framework = nodeFramework(deps);

  // A bare package.json next to HTML files is a static site, not a Node app.
  if (!script && !framework && hasHtml(dir) && !startCommand) return null;

  const entryFile = startCommand && startCommand.match(/^node\s+([\w./-]+)$/);
  const hasStaticFrontend = Boolean(entryFile && deps.express && exists(dir, 'index.html')
    && !/express\.static|sendFile/.test(read(dir, entryFile[1])));

  const services = [];
  if (deps.pg || deps.postgres) services.push('postgres');
  if (deps.mysql || deps.mysql2) services.push('mysql');
  if (deps.redis || deps.ioredis || deps.bullmq || deps.bull) services.push('redis');
  if (deps.mongodb || deps.mongoose) services.push('mongodb');
  if (deps.amqplib) services.push('rabbitmq');
  const prisma = read(dir, 'prisma', 'schema.prisma').match(/datasource[^}]*provider\s*=\s*"(\w+)"/);
  if (prisma) {
    const service = { postgresql: 'postgres', mysql: 'mysql', mongodb: 'mongodb' }[prisma[1]];
    if (service) services.push(service);
  }

  return {
    language: 'node',
    framework,
    version: (pkg.engines && pkg.engines.node) || read(dir, '.nvmrc').trim() || read(dir, '.node-version').trim() || null,
    packageManager,
    startCommand,
    buildCommand,
    services,
    confidence,
    hasStaticFrontend,
    usesPrisma: Boolean(prisma),
    files: ['package.json'],
  };
}

function nodePackageManager(dir, pkg, workspaceRoot) {
  const places = [[dir, pkg]];
  if (workspaceRoot) places.push([workspaceRoot, readJson(workspaceRoot, 'package.json') || {}]);
  for (const [place, manifest] of places) {
    const declared = String(manifest.packageManager || '').match(/^(npm|yarn|pnpm|bun)@/);
    if (declared) return declared[1];
    if (exists(place, 'pnpm-lock.yaml')) return 'pnpm';
    if (exists(place, 'yarn.lock')) return 'yarn';
    if (exists(place, 'bun.lockb') || exists(place, 'bun.lock')) return 'bun';
    if (exists(place, 'package-lock.json')) return 'npm';
  }
  return 'npm';
}

function nodeFramework(deps) {
  const known = [
    ['next', 'nextjs'], ['nuxt', 'nuxt'], ['astro', 'astro'], ['gatsby', 'gatsby'],
    ['@sveltejs/kit', 'sveltekit'], ['@angular/core', 'angular'], ['react-scripts', 'create-react-app'],
    ['@nestjs/core', 'nestjs'], ['vite', 'vite'], ['express', 'express'], ['fastify', 'fastify'],
    ['koa', 'koa'], ['hono', 'hono'], ['react', 'react'], ['vue', 'vue'], ['svelte', 'svelte'],
  ];
  const match = known.find(([dep]) => deps[dep]);
  return match ? match[1] : null;
}

/** Dev servers often listen only inside the container; ask them not to. */
function makeReachable(command, scriptBody, packageManager) {
  const last = scriptBody.split('&&').pop().trim().replace(/^(?:cross-env\s+)?(?:\w+=\S*\s+)*/, '').replace(/^npx\s+/, '');
  if (/[|;&"']/.test(last) || /(?:--host|--hostname|-H)\b/.test(last)) return command;

  let flag = null;
  if (/^vite(?:\s+(?:dev|serve|preview))?(?:\s+-|$)/.test(last)) flag = '--host 0.0.0.0';
  else if (/^(?:nuxt|nuxi|astro)\s+(?:dev|preview)\b/.test(last)) flag = '--host 0.0.0.0';
  else if (/^ng\s+(?:serve|s)\b/.test(last)) flag = '--host 0.0.0.0';
  else if (/^(?:webpack-dev-server|webpack\s+serve)\b/.test(last)) flag = '--host 0.0.0.0';
  else if (/^gatsby\s+develop\b/.test(last)) flag = '-H 0.0.0.0';
  if (!flag) return command;
  // Only npm needs "--" before extra arguments; others would pass it along.
  return packageManager === 'npm' ? `${command} -- ${flag}` : `${command} ${flag}`;
}

// ── Python ───────────────────────────────────────────────────────────────

function detectPython(dir) {
  const manifest = findName(dir, PYTHON_MANIFESTS);
  if (!manifest) return null;

  const depsText = PYTHON_MANIFESTS.map(name => read(dir, name)).join('\n').toLowerCase()
    .split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
  const has = name => new RegExp(`(?:^|["'\\s,\\[])${name}(?=$|["'\\s,\\[\\]=<>~!;@])`, 'm').test(depsText);

  const pyproject = read(dir, 'pyproject.toml');
  let packageManager = 'pip';
  if (exists(dir, 'requirements.txt')) packageManager = 'pip';
  else if (exists(dir, 'uv.lock')) packageManager = 'uv';
  else if (/\[tool\.poetry\]/.test(pyproject) || exists(dir, 'poetry.lock')) packageManager = 'poetry';
  else if (exists(dir, 'Pipfile')) packageManager = 'pipenv';

  const files = sourceFiles(dir, ['.py'], 3);
  let framework = null;
  let startCommand = null;
  let confidence = 'high';
  const extraPackages = [];

  if (has('django') || files.some(file => file.endsWith('manage.py'))) {
    const manage = files.find(file => file === 'manage.py' || file.endsWith('/manage.py'));
    if (manage) {
      framework = 'django';
      const folder = path.posix.dirname(manage);
      const enter = folder === '.' ? '' : `cd ${quote(folder)} && `;
      startCommand = `${enter}python manage.py migrate --noinput; python manage.py runserver 0.0.0.0:8000`;
    }
  }
  if (!startCommand && has('streamlit')) {
    const file = findSource(dir, files, /^\s*(?:import streamlit|from streamlit)/m, ['streamlit_app.py', 'app.py', 'main.py']);
    if (file) {
      framework = 'streamlit';
      startCommand = `streamlit run ${quote(file)} --server.address 0.0.0.0 --server.port 8501 --server.headless true`;
    }
  }
  if (!startCommand && has('gradio')) {
    const file = findSource(dir, files, /\.launch\(/, ['app.py', 'main.py']);
    if (file) {
      framework = 'gradio';
      startCommand = `python ${quote(file)}`;
    }
  }
  if (!startCommand && has('fastapi')) {
    const declaration = /^(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:\w+\.)?FastAPI\(/m;
    const file = findSource(dir, files, declaration, ['main.py', 'app.py', 'server.py', 'api.py']);
    if (file) {
      framework = 'fastapi';
      const { base, module } = pythonModule(dir, file);
      const variable = read(dir, file).match(declaration)[1];
      const appDir = base === '.' ? '' : ` --app-dir ${quote(base)}`;
      startCommand = `uvicorn ${module}:${variable}${appDir} --host 0.0.0.0 --port 8000`;
      if (!has('uvicorn')) extraPackages.push('uvicorn');
    }
  }
  if (!startCommand && has('flask')) {
    const names = ['app.py', 'main.py', 'run.py', 'wsgi.py', 'application.py', 'server.py'];
    const runnable = findSource(dir, files, /^\s+\w+\.run\(|^\w+\.run\(/m, names);
    const declared = findSource(dir, files, /=\s*(?:\w+\.)?Flask\(/, names);
    if (runnable && !path.posix.dirname(runnable).includes('/')) {
      framework = 'flask';
      startCommand = `python ${quote(runnable)}`;
    } else if (declared) {
      framework = 'flask';
      const target = declared.endsWith('/__init__.py') ? path.posix.dirname(declared) : declared;
      startCommand = `FLASK_APP=${quote(target)} flask run --host=0.0.0.0 --port=5000`;
    }
  }
  if (!startCommand) {
    const entry = ['main.py', 'app.py', 'run.py', 'server.py', '__main__.py'].find(name => files.includes(name));
    startCommand = entry ? `python ${entry}` : null;
    confidence = entry ? 'medium' : 'low';
  }

  const services = [];
  if (has('psycopg2') || has('psycopg2-binary') || has('psycopg') || has('asyncpg')) services.push('postgres');
  if (has('mysqlclient') || has('pymysql') || has('mysql-connector-python')) services.push('mysql');
  if (has('redis') || has('django-redis')) services.push('redis');
  if (has('pymongo') || has('motor') || has('mongoengine')) services.push('mongodb');
  if (has('pika')) services.push('rabbitmq');

  const version = read(dir, '.python-version').trim()
    || (read(dir, 'runtime.txt').match(/python-([\d.]+)/) || [])[1]
    || (pyproject.match(/(?:requires-python|^python)\s*=\s*["']([^"']+)/m) || [])[1]
    || null;

  return { language: 'python', framework, version, packageManager, startCommand, services, confidence, extraPackages, files: [manifest] };
}

/** Find a source file by content, preferring conventional names. */
function findSource(dir, files, pattern, preferred) {
  const matches = files.filter(file => pattern.test(read(dir, file)));
  for (const name of preferred) {
    const match = matches.find(file => path.posix.basename(file) === name);
    if (match) return match;
  }
  return matches[0] || null;
}

/** Work out the import path of a Python file and the folder it starts from. */
function pythonModule(dir, file) {
  const parts = file.replace(/\.py$/, '').split('/');
  let start = parts.length - 1;
  while (start > 0 && exists(dir, ...parts.slice(0, start), '__init__.py')) start--;
  if (start === parts.length - 1 && start > 0) {
    // Not a package, but its own imports may still treat the folder as one.
    const folder = parts[start - 1];
    if (new RegExp(`^\\s*(?:from|import)\\s+${folder}\\b`, 'm').test(read(dir, file))) start--;
  }
  return { base: parts.slice(0, start).join('/') || '.', module: parts.slice(start).join('.') };
}

// ── Go, Rust, Java, Ruby, PHP ────────────────────────────────────────────

function detectGo(dir) {
  const mod = read(dir, 'go.mod');
  if (!mod) return null;

  const isMain = folder => list(path.join(dir, folder))
    .some(name => name.endsWith('.go') && !name.endsWith('_test.go') && /^package main\b/m.test(read(dir, folder, name)));
  const commands = list(path.join(dir, 'cmd'), { dirs: true }).map(name => `cmd/${name}`).filter(isMain);

  let target = null;
  let confidence = 'high';
  if (isMain('.')) target = '.';
  else if (commands.length) {
    const preferred = commands.find(name => /server|api|web|app|http/i.test(name)) || commands[0];
    target = `./${preferred}`;
    if (commands.length > 1) confidence = 'medium';
  } else confidence = 'low';

  const services = [];
  if (/github\.com\/(?:lib\/pq|jackc\/pgx)|gorm\.io\/driver\/postgres/.test(mod)) services.push('postgres');
  if (/github\.com\/go-sql-driver\/mysql|gorm\.io\/driver\/mysql/.test(mod)) services.push('mysql');
  if (/github\.com\/(?:go-redis|redis\/go-redis)/.test(mod)) services.push('redis');
  if (/go\.mongodb\.org\/mongo-driver/.test(mod)) services.push('mongodb');

  const framework = [['gin-gonic/gin', 'gin'], ['gofiber/fiber', 'fiber'], ['labstack/echo', 'echo'], ['gorilla/mux', 'gorilla'], ['go-chi/chi', 'chi']]
    .find(([name]) => mod.includes(`github.com/${name}`));

  return {
    language: 'go',
    framework: framework ? framework[1] : null,
    version: (mod.match(/^go\s+(\d+\.\d+)/m) || [])[1] || null,
    packageManager: 'go',
    startCommand: target ? `go run ${target}` : null,
    services,
    confidence,
    files: ['go.mod'],
  };
}

function detectRust(dir) {
  const manifest = read(dir, 'Cargo.toml');
  if (!manifest) return null;
  const runnable = exists(dir, 'src', 'main.rs') || /^\[\[bin\]\]/m.test(manifest);
  const framework = ['axum', 'actix-web', 'rocket', 'warp'].find(name => new RegExp(`^${name}\\s*=`, 'm').test(manifest));
  return {
    language: 'rust',
    framework: framework || null,
    packageManager: 'cargo',
    startCommand: runnable ? 'cargo run --release' : null,
    confidence: runnable ? 'medium' : 'low',
    files: ['Cargo.toml'],
  };
}

function detectJava(dir) {
  const pom = read(dir, 'pom.xml');
  const gradleFile = findName(dir, ['build.gradle', 'build.gradle.kts']);
  if (!pom && !gradleFile) return null;

  const build = pom || read(dir, gradleFile);
  const spring = /spring-boot|org\.springframework\.boot/.test(build);
  const version = (build.match(/<(?:java\.version|maven\.compiler\.release|maven\.compiler\.source)>\s*([\d.]+)/)
    || build.match(/JavaLanguageVersion\.of\((\d+)\)/)
    || build.match(/sourceCompatibility\s*=\s*['"]?(?:JavaVersion\.VERSION_)?([\d.]+)/) || [])[1] || null;
  const services = [];
  if (/org\.postgresql/.test(build)) services.push('postgres');
  if (/mysql-connector/.test(build)) services.push('mysql');
  const jars = pom ? 'target' : 'build/libs';
  return {
    language: 'java',
    framework: spring ? 'spring-boot' : null,
    version,
    packageManager: pom ? 'maven' : 'gradle',
    startCommand: spring ? `exec java -jar $(ls ${jars}/*.jar | grep -vE '(plain|sources|javadoc)\\.jar$' | head -n 1)` : null,
    services,
    confidence: spring ? 'medium' : 'low',
    hasWrapper: exists(dir, pom ? 'mvnw' : 'gradlew'),
    files: [pom ? 'pom.xml' : gradleFile],
  };
}

function detectRuby(dir) {
  const gemfile = read(dir, 'Gemfile');
  if (!gemfile) return null;
  const has = name => new RegExp(`^\\s*gem\\s+["']${name}["']`, 'm').test(gemfile);

  let framework = null;
  let startCommand = null;
  if (has('rails')) {
    framework = 'rails';
    startCommand = 'bundle exec rails db:prepare; bundle exec rails server -b 0.0.0.0 -p 3000';
  } else if (has('jekyll') || has('github-pages')) {
    framework = 'jekyll';
    startCommand = 'bundle exec jekyll serve --host 0.0.0.0 --port 4000';
  } else if (exists(dir, 'config.ru')) {
    framework = 'rack';
    startCommand = 'bundle exec rackup --host 0.0.0.0 --port 3000';
  }
  const services = [];
  if (has('pg')) services.push('postgres');
  if (has('mysql2')) services.push('mysql');
  if (has('redis') || has('sidekiq')) services.push('redis');
  return {
    language: 'ruby',
    framework,
    version: (read(dir, '.ruby-version').match(/(\d+\.\d+)/) || gemfile.match(/^ruby\s+["'][^\d]*(\d+\.\d+)/m) || [])[1] || null,
    packageManager: 'bundler',
    startCommand,
    services,
    confidence: startCommand ? 'medium' : 'low',
    files: ['Gemfile'],
  };
}

function detectPhp(dir) {
  const composer = readJson(dir, 'composer.json');
  const folder = ['public', '.', 'web', 'htdocs', 'www'].find(name => exists(dir, name, 'index.php'));
  if (!composer && folder !== '.') return null;
  const version = (composer && composer.require && composer.require.php) || null;

  if (exists(dir, 'artisan')) {
    return {
      language: 'php', framework: 'laravel', version, packageManager: 'composer', confidence: 'medium', files: ['composer.json'],
      startCommand: 'php artisan migrate --force; php artisan serve --host 0.0.0.0 --port 8000',
    };
  }
  return {
    language: 'php',
    version,
    packageManager: composer ? 'composer' : null,
    startCommand: folder ? `php -S 0.0.0.0:8000 -t ${folder}` : null,
    confidence: folder ? 'medium' : 'low',
    files: [composer ? 'composer.json' : 'index.php'],
  };
}

// ── Static sites, loose scripts, README ──────────────────────────────────

function hasHtml(dir) {
  return list(dir).some(name => /\.html?$/i.test(name));
}

function detectHtml(dir) {
  const folder = ['.', 'public', 'dist', 'src', 'docs', 'www', 'site'].find(name => hasHtml(path.join(dir, name)));
  if (!folder) return null;
  const names = list(path.join(dir, folder)).filter(name => /\.html?$/i.test(name));
  const page = names.find(name => /^index\.html?$/i.test(name)) || names[0];
  return {
    language: 'html',
    framework: 'static',
    startCommand: 'nginx -g "daemon off;"',
    confidence: folder === '.' || /^index\./i.test(page) ? 'high' : 'medium',
    staticDir: folder,
    staticPage: page,
    files: [folder === '.' ? page : `${folder}/${page}`],
  };
}

/** Python files without any dependency list. */
function detectScripts(dir) {
  const entry = ['main.py', 'app.py', 'run.py', 'server.py'].find(name => exists(dir, name));
  if (!entry) return null;
  return { language: 'python', packageManager: 'pip', startCommand: `python ${entry}`, confidence: 'low', files: [entry] };
}

function commandLanguage(command) {
  const rules = [
    [/^(?:npm|npx|yarn|pnpm|bun|node)\b/, 'node'], [/^(?:python3?|pip3?|flask|uvicorn|streamlit|gunicorn|poetry|uv)\b/, 'python'],
    [/^go\b/, 'go'], [/^cargo\b/, 'rust'], [/^(?:mvn|java|\.\/mvnw|\.\/gradlew|gradle)\b/, 'java'],
    [/^(?:ruby|rails|bundle)\b/, 'ruby'], [/^(?:php|composer)\b/, 'php'],
  ];
  const rule = rules.find(([pattern]) => pattern.test(command));
  return rule ? rule[1] : 'unknown';
}

/** Last run-like command in the README's code blocks. */
function readmeCommand(dir) {
  const name = findName(dir, ['README.md', 'README', 'README.rst', 'README.txt']);
  if (!name) return null;
  const commands = [];
  for (const [, block] of read(dir, name).matchAll(/```(?:bash|shell|sh|zsh|console)?[ \t]*\r?\n([\s\S]*?)```/gi)) {
    for (const line of block.split('\n')) {
      const command = line.replace(/^\s*[$>]\s*/, '').trim();
      if (/^(?:npm (?:start|run)|yarn|pnpm|bun|python3?|go run|cargo run|ruby|bundle exec|rails|php|node|flask|uvicorn|streamlit)\b/.test(command)
        && !/\b(?:install|test|lint|add|build|venv)\b/.test(command)) commands.push(command);
    }
  }
  if (!commands.length) return null;
  const text = commands[commands.length - 1];
  return { text, language: commandLanguage(text) };
}

// ── Repositories with several apps ───────────────────────────────────────

function isRunnablePackage(dir) {
  const pkg = readJson(dir, 'package.json');
  if (pkg) return Boolean(pkg.scripts && (pkg.scripts.dev || pkg.scripts.start || pkg.scripts.serve)) || exists(dir, 'Dockerfile');
  return MANIFESTS.some(name => name !== 'package.json' && exists(dir, name));
}

function detectPackages(dir, app) {
  const rootPkg = readJson(dir, 'package.json');
  const marker = [['nx.json', 'nx'], ['turbo.json', 'turbo'], ['lerna.json', 'lerna'], ['pnpm-workspace.yaml', 'pnpm-workspace']]
    .find(([name]) => exists(dir, name));
  const declared = rootPkg && (Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces && rootPkg.workspaces.packages);

  if (marker || declared) {
    const folders = new Set(['apps', 'packages', 'libs', 'services']);
    const direct = new Set();
    for (const pattern of declared || []) {
      const match = String(pattern).match(/^(?:\.\/)?([\w.-]+)(\/\*{1,2})?$/);
      if (match) (match[2] ? folders : direct).add(match[1]);
    }
    const packages = [...direct].filter(name => isRunnablePackage(path.join(dir, name)));
    for (const folder of folders) {
      for (const name of list(path.join(dir, folder), { dirs: true })) {
        if (isRunnablePackage(path.join(dir, folder, name))) packages.push(`${folder}/${name}`);
      }
    }
    if (packages.length) {
      return { monorepoType: marker ? marker[1] : 'workspaces', monorepoPackages: packages, workspace: true, detectedFiles: marker ? [marker[0]] : [] };
    }
  }

  // Separate apps in folders, such as "frontend" and "backend".
  if (app && app.startCommand) return null;
  if (!app && exists(dir, 'index.html')) return null;
  const packages = list(dir, { dirs: true })
    .filter(name => !name.startsWith('.') && !SKIP_DIRS.has(name.toLowerCase()) && !/^(?:docs?|examples?|scripts)$/i.test(name))
    .filter(name => isRunnablePackage(path.join(dir, name)));
  return packages.length ? { monorepoType: 'folders', monorepoPackages: packages, workspace: false } : null;
}

// ── Dev Containers and GPU ───────────────────────────────────────────────

function detectDevcontainer(dir) {
  const file = ['.devcontainer/devcontainer.json', '.devcontainer.json'].find(name => exists(dir, name));
  if (!file) return {};
  const result = { hasDevcontainer: true };
  try {
    // This format allows comments and trailing commas.
    const text = read(dir, file)
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string) => string || '')
      .replace(/,(\s*[}\]])/g, '$1');
    const data = JSON.parse(text);
    const dockerfile = data.dockerFile || (data.build && data.build.dockerfile);
    const target = dockerfile && path.posix.normalize(path.posix.join(path.posix.dirname(file), dockerfile));
    if (target && !target.startsWith('..') && exists(dir, target)) result.devcontainerDockerfile = target;
  } catch { /* an unreadable devcontainer file is simply not used */ }
  return result;
}

/**
 * Only flag libraries and code that cannot work without a GPU. Most machine
 * learning projects also run on a CPU, so "torch" alone is not a signal.
 */
function detectGpu(dir) {
  const deps = PYTHON_MANIFESTS.map(name => read(dir, name)).join('\n').toLowerCase();
  if (/^\s*["']?(?:cupy|pycuda|cudf|cuml|tensorflow-gpu|onnxruntime-gpu|nvidia-[\w-]+|faiss-gpu|bitsandbytes|vllm)\b/m.test(deps)
    || /\+cu\d{2,3}\b|jax\[cuda/.test(deps)) return true;
  if (sourceFiles(dir, ['.cu', '.cuh'], 2).length) return true;
  return sourceFiles(dir, ['.py'], 2, 200).some((file) => {
    const text = read(dir, file);
    return /\.cuda\(\)|\.to\(["']cuda|device\s*=\s*["']cuda/.test(text) && !/cuda\.is_available/.test(text);
  });
}

function quote(value) {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

module.exports = { detect, commandLanguage, FRAMEWORK_PORTS, LANGUAGE_PORTS };
