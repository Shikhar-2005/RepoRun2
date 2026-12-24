/** Dockerfile templates and the databases that can be started automatically. */

function shellCommand(command) {
  return JSON.stringify(['/bin/sh', '-c', command]);
}

/** Pick a Node major version that satisfies "engines" or .nvmrc. */
function parseNodeVersion(text) {
  const fallback = '22';
  if (!text) return fallback;
  const majors = [...String(text).matchAll(/(\d+)(?:\.[\dx*]+)*/g)].map(match => parseInt(match[1], 10)).filter(n => n >= 8 && n <= 30);
  if (!majors.length) return fallback;
  const highest = Math.max(...majors);
  // ">=18" allows newer versions; "18", "^18" and "18.x" do not.
  if (/>/.test(text) && !/</.test(text)) return String(Math.max(highest, 22));
  if (/</.test(text) && !/<=/.test(text)) return String(Math.max(Math.min(highest - 1, 22), Math.min(...majors)));
  return String(highest);
}

function parsePythonVersion(text) {
  const fallback = '3.12';
  const match = String(text || '').match(/3\.(\d+)/);
  if (!match) return fallback;
  if (/>/.test(text) && !/</.test(text)) return `3.${Math.max(parseInt(match[1], 10), 12)}`;
  return `3.${match[1]}`;
}

/** Newer 8.x versions when a project asks for one, otherwise 8.3. */
function parsePhpVersion(text) {
  const minors = [...String(text || '').matchAll(/8\.(\d+)/g)].map(match => parseInt(match[1], 10)).filter(n => n < 10);
  return `8.${Math.max(3, ...minors)}`;
}

/** Express apps with an index.html beside them often forget to serve it. */
function staticFrontendWrapper(entryFile) {
  return `const http = require("http");
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  const app = this.listeners("request").find(handler => typeof handler.use === "function");
  if (app) app.use(require("express").static(__dirname));
  http.Server.prototype.listen = listen;
  return listen.apply(this, args);
};
import("./${entryFile}");`;
}

const templates = {
  node(detection) {
    const pm = detection.packageManager || 'npm';
    const setup = {
      npm: '',
      yarn: 'RUN npm install -g --force corepack && corepack enable\n',
      pnpm: 'RUN npm install -g --force corepack && corepack enable\n',
      bun: 'RUN npm install -g bun\n',
    }[pm];
    // pnpm needs a version that understands the project's lockfile.
    const pnpm = 'RUN if ! grep -q \'"packageManager"\' package.json; then '
      + 'case "$(head -n 1 pnpm-lock.yaml 2>/dev/null)" in *5.*) v=7;; *6.*) v=8;; *) v=9;; esac; '
      + 'corepack prepare pnpm@$v --activate; fi\n';
    const install = {
      npm: 'if [ -f package-lock.json ]; then npm ci --no-audit --no-fund || npm install --no-audit --no-fund; else npm install --no-audit --no-fund; fi',
      yarn: 'yarn install',
      pnpm: 'pnpm install --no-frozen-lockfile',
      bun: 'bun install',
    }[pm];

    let command = detection.startCommand || `${pm} start`;
    let wrapper = '';
    const entry = command.match(/^node\s+([\w./-]+)$/);
    if (detection.hasStaticFrontend && entry) {
      wrapper = `\n# Serve index.html alongside the API\nCOPY <<'WRAPPER' ./_reporun_start.cjs\n${staticFrontendWrapper(entry[1])}\nWRAPPER\n`;
      command = 'node _reporun_start.cjs';
    }

    return `FROM node:${parseNodeVersion(detection.version)}

WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NG_CLI_ANALYTICS=false NEXT_TELEMETRY_DISABLED=1
${setup}COPY . .
${pm === 'pnpm' ? pnpm : ''}RUN ${install}
${detection.workspacePackage ? `\n# Run the selected package, keeping the shared workspace files\nWORKDIR /app/${detection.workspacePackage}\n` : ''}${detection.usesPrisma ? 'RUN npx prisma generate\n' : ''}${detection.buildCommand ? `RUN ${detection.buildCommand}\n` : ''}${wrapper}
EXPOSE ${detection.port || 3000}
CMD ${shellCommand(command)}
`;
  },

  python(detection) {
    const extra = (detection.extraPackages || []).length ? `RUN pip install --no-cache-dir ${detection.extraPackages.join(' ')}\n` : '';
    const install = {
      uv: 'RUN pip install --no-cache-dir uv && uv sync\nENV PATH="/app/.venv/bin:$PATH"',
      poetry: 'RUN pip install --no-cache-dir poetry && poetry config virtualenvs.create false\n'
        + 'RUN poetry install --no-interaction --no-root || (poetry lock --no-interaction && poetry install --no-interaction --no-root)',
      pipenv: 'RUN pip install --no-cache-dir pipenv\nRUN if [ -f Pipfile.lock ]; then pipenv install --system --deploy; else pipenv install --system --skip-lock; fi',
      pip: 'RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; '
        + 'elif [ -f pyproject.toml ] || [ -f setup.py ]; then pip install --no-cache-dir .; fi',
    }[detection.packageManager || 'pip'];

    return `FROM python:${parsePythonVersion(detection.version)}

WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 GRADIO_SERVER_NAME=0.0.0.0
COPY . .
${install}
${extra}
EXPOSE ${detection.port || 8000}
CMD ${shellCommand(detection.startCommand || 'python main.py')}
`;
  },

  go(detection) {
    const command = detection.startCommand || 'go run .';
    const target = command.match(/^go run (\.[\w./-]*)$/);
    return `FROM golang:${detection.version && parseFloat(detection.version.split('.')[1]) >= 21 ? detection.version : '1.23'}

WORKDIR /app
ENV GOTOOLCHAIN=auto GOFLAGS=-buildvcs=false
COPY . .
RUN go mod download
${target ? `RUN go build -o /usr/local/bin/reporun-app ${target[1]}\n` : ''}
EXPOSE ${detection.port || 8080}
CMD ${shellCommand(target ? 'reporun-app' : command)}
`;
  },

  rust(detection) {
    return `FROM rust:1

WORKDIR /app
COPY . .
RUN cargo build --release

EXPOSE ${detection.port || 8080}
CMD ${shellCommand(detection.startCommand || 'cargo run --release')}
`;
  },

  java(detection) {
    const wanted = parseInt(String(detection.version || '').replace(/^1\./, ''), 10) || 21;
    const jdk = wanted <= 17 ? 17 : wanted <= 21 ? 21 : 25;
    // The image sets MAVEN_CONFIG, which wrapper scripts misread as a command.
    const maven = detection.packageManager !== 'gradle';
    const tool = maven
      ? (detection.hasWrapper ? 'chmod +x mvnw && MAVEN_CONFIG= ./mvnw' : 'mvn')
      : (detection.hasWrapper ? 'chmod +x gradlew && ./gradlew' : 'gradle');
    return `FROM ${maven ? `maven:3-eclipse-temurin-${jdk}` : `gradle:8-jdk${Math.min(jdk, 21)}`}

WORKDIR /app
COPY . .
RUN ${tool} ${maven ? '-B -DskipTests package' : 'assemble --no-daemon'}

EXPOSE ${detection.port || 8080}
CMD ${shellCommand(detection.startCommand || (maven ? 'mvn exec:java' : 'gradle run --no-daemon'))}
`;
  },

  ruby(detection) {
    return `FROM ruby:${detection.version || '3.3'}

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends nodejs libpq-dev && rm -rf /var/lib/apt/lists/*
COPY . .
RUN bundle install

EXPOSE ${detection.port || 3000}
CMD ${shellCommand(detection.startCommand || 'bundle exec rails server -b 0.0.0.0 -p 3000')}
`;
  },

  php(detection) {
    const laravel = detection.framework === 'laravel'
      ? 'RUN if [ ! -f .env ] && [ -f .env.example ]; then cp .env.example .env; fi; mkdir -p database && touch database/database.sqlite && php artisan key:generate --force\n'
      : '';
    const composer = detection.packageManager === 'composer'
      ? 'COPY --from=composer:2 /usr/bin/composer /usr/bin/composer\nRUN COMPOSER_ALLOW_SUPERUSER=1 composer install --no-interaction --ignore-platform-reqs\n'
      : '';
    return `FROM php:${parsePhpVersion(detection.version)}-cli

RUN apt-get update && apt-get install -y --no-install-recommends git unzip libpq-dev && rm -rf /var/lib/apt/lists/* && docker-php-ext-install pdo_mysql mysqli pdo_pgsql
WORKDIR /app
COPY . .
${composer}${laravel}
EXPOSE ${detection.port || 8000}
CMD ${shellCommand(detection.startCommand || 'php -S 0.0.0.0:8000')}
`;
  },

  html(detection) {
    const folder = detection.staticDir && detection.staticDir !== '.' ? `${detection.staticDir}/` : '.';
    const page = detection.staticPage || 'index.html';
    const home = /^index\.html$/i.test(page) ? '' : `RUN cp ${shellQuote(page)} index.html\n`;
    return `FROM nginx:alpine

WORKDIR /usr/share/nginx/html
RUN rm -rf ./*
COPY ${folder} .
${home}RUN chmod -R a+rX .

EXPOSE 80
`;
  },
};

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** For a start command whose language has no template. */
function fallbackTemplate(detection) {
  return `FROM buildpack-deps:bookworm

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip nodejs npm && rm -rf /var/lib/apt/lists/*
COPY . .

EXPOSE ${detection.port || 3000}
CMD ${shellCommand(detection.startCommand)}
`;
}

// ── Databases ────────────────────────────────────────────────────────────

const SERVICES = {
  postgres: {
    image: 'postgres:16-alpine',
    environment: { POSTGRES_USER: 'reporun', POSTGRES_PASSWORD: 'reporun', POSTGRES_DB: 'app' },
    check: ['CMD', 'pg_isready', '-h', '127.0.0.1', '-U', 'reporun', '-d', 'app'],
    provides: {
      DATABASE_URL: 'postgresql://reporun:reporun@postgres:5432/app',
      DB_URL: 'postgresql://reporun:reporun@postgres:5432/app',
      POSTGRES_URL: 'postgresql://reporun:reporun@postgres:5432/app',
      POSTGRES_HOST: 'postgres', POSTGRES_PORT: '5432', POSTGRES_USER: 'reporun', POSTGRES_PASSWORD: 'reporun', POSTGRES_DB: 'app',
      PGHOST: 'postgres', PGPORT: '5432', PGUSER: 'reporun', PGPASSWORD: 'reporun', PGDATABASE: 'app',
    },
  },
  mysql: {
    image: 'mysql:8',
    environment: { MYSQL_ROOT_PASSWORD: 'reporun', MYSQL_DATABASE: 'app', MYSQL_USER: 'reporun', MYSQL_PASSWORD: 'reporun' },
    check: ['CMD', 'mysqladmin', 'ping', '-h', '127.0.0.1', '-ureporun', '-preporun'],
    provides: {
      DATABASE_URL: 'mysql://reporun:reporun@mysql:3306/app',
      DB_URL: 'mysql://reporun:reporun@mysql:3306/app',
      MYSQL_URL: 'mysql://reporun:reporun@mysql:3306/app',
      MYSQL_HOST: 'mysql', MYSQL_PORT: '3306', MYSQL_USER: 'reporun', MYSQL_PASSWORD: 'reporun', MYSQL_DATABASE: 'app',
    },
  },
  redis: {
    image: 'redis:7-alpine',
    check: ['CMD', 'redis-cli', 'ping'],
    provides: { REDIS_URL: 'redis://redis:6379', REDIS_HOST: 'redis', REDIS_PORT: '6379' },
  },
  mongodb: {
    image: 'mongo:7',
    check: ['CMD', 'mongosh', '--quiet', '--eval', 'db.runCommand({ ping: 1 })'],
    provides: {
      MONGODB_URI: 'mongodb://mongodb:27017/app', MONGODB_URL: 'mongodb://mongodb:27017/app',
      MONGO_URI: 'mongodb://mongodb:27017/app', MONGO_URL: 'mongodb://mongodb:27017/app',
    },
  },
  rabbitmq: {
    image: 'rabbitmq:3-alpine',
    check: ['CMD', 'rabbitmq-diagnostics', '-q', 'ping'],
    provides: { RABBITMQ_URL: 'amqp://guest:guest@rabbitmq:5672', AMQP_URL: 'amqp://guest:guest@rabbitmq:5672' },
  },
};

/** Connection settings for the chosen databases; earlier ones take priority. */
function serviceEnvVars(services) {
  const env = {};
  for (const name of [...services].reverse()) Object.assign(env, SERVICES[name] && SERVICES[name].provides);
  return env;
}

module.exports = { templates, fallbackTemplate, SERVICES, serviceEnvVars, parseNodeVersion, parsePythonVersion, parsePhpVersion, shellCommand };
