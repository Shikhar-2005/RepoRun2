/**
 * Secret Scanner: finds the environment variables a repository needs, from
 * .env.example files and from the places its code reads them.
 */

const { read, sourceFiles } = require('./files');
const { SERVICES, serviceEnvVars } = require('./dockerTemplates');

/** Where to get a key for well-known services. */
const SERVICE_LINKS = {
  STRIPE_API_KEY:       { service: 'Stripe',       url: 'https://dashboard.stripe.com/apikeys' },
  STRIPE_SECRET_KEY:    { service: 'Stripe',       url: 'https://dashboard.stripe.com/apikeys' },
  STRIPE_PUBLISHABLE_KEY: { service: 'Stripe',     url: 'https://dashboard.stripe.com/apikeys' },
  OPENAI_API_KEY:       { service: 'OpenAI',       url: 'https://platform.openai.com/api-keys' },
  GEMINI_API_KEY:       { service: 'Google AI Studio', url: 'https://aistudio.google.com/apikey' },
  GOOGLE_GEMINI_API_KEY:{ service: 'Google AI Studio', url: 'https://aistudio.google.com/apikey' },
  AWS_ACCESS_KEY_ID:    { service: 'AWS',           url: 'https://console.aws.amazon.com/iam/' },
  AWS_SECRET_ACCESS_KEY:{ service: 'AWS',           url: 'https://console.aws.amazon.com/iam/' },
  TWILIO_ACCOUNT_SID:   { service: 'Twilio',       url: 'https://console.twilio.com/' },
  TWILIO_AUTH_TOKEN:     { service: 'Twilio',       url: 'https://console.twilio.com/' },
  SENDGRID_API_KEY:     { service: 'SendGrid',     url: 'https://app.sendgrid.com/settings/api_keys' },
  GITHUB_TOKEN:         { service: 'GitHub',        url: 'https://github.com/settings/tokens' },
  FIREBASE_API_KEY:     { service: 'Firebase',      url: 'https://console.firebase.google.com/' },
  SUPABASE_URL:         { service: 'Supabase',      url: 'https://supabase.com/dashboard' },
  SUPABASE_ANON_KEY:    { service: 'Supabase',      url: 'https://supabase.com/dashboard' },
  RESEND_API_KEY:       { service: 'Resend',        url: 'https://resend.com/api-keys' },
  CLERK_SECRET_KEY:     { service: 'Clerk',         url: 'https://dashboard.clerk.com/' },
  ANTHROPIC_API_KEY:    { service: 'Anthropic',     url: 'https://console.anthropic.com/settings/keys' },
  GOOGLE_API_KEY:       { service: 'Google',        url: 'https://console.cloud.google.com/apis/credentials' },
  GOOGLE_CLIENT_ID:     { service: 'Google OAuth',  url: 'https://console.cloud.google.com/apis/credentials' },
  GOOGLE_CLIENT_SECRET: { service: 'Google OAuth',  url: 'https://console.cloud.google.com/apis/credentials' },
  MONGODB_URI:          { service: 'MongoDB',       url: 'https://cloud.mongodb.com/' },
  MONGO_URI:            { service: 'MongoDB',       url: 'https://cloud.mongodb.com/' },
  REDIS_URL:            { service: 'Redis',         url: 'https://redis.io/try-free/' },
};

/** Safe values for development, passed to the container automatically. */
const SAFE_DEFAULTS = {
  NODE_ENV: 'development',
  LOG_LEVEL: 'info',
  SECRET: 'dev-secret-for-local-use-only-000000',
  SECRET_KEY: 'dev-secret-for-local-use-only-000000',
  JWT_SECRET: 'dev-secret-for-local-use-only-000000',
  SESSION_SECRET: 'dev-secret-for-local-use-only-000000',
  AUTH_SECRET: 'dev-secret-for-local-use-only-000000',
  NEXTAUTH_SECRET: 'dev-secret-for-local-use-only-000000',
  APP_ENV: 'development',
  FLASK_ENV: 'development',
  FLASK_DEBUG: '1',
  DJANGO_DEBUG: 'True',
};

/** Set by RepoRun2 or by the system, so never worth asking about. */
const IGNORED = /^(?:PORT|HOST|HOSTNAME|PATH|HOME|USER|PWD|SHELL|TERM|TZ|LANG|TMPDIR|TEMP|TMP|CI|DEBUG|FORCE_COLOR|NO_COLOR|EDITOR|APPDATA|USERPROFILE|NODE_OPTIONS|NODE_PATH|PYTHONPATH|GOPATH|npm_\w+|GITHUB_(?:ACTIONS|SHA|REF|WORKSPACE|EVENT_NAME)|VERCEL\w*|NETLIFY\w*|RENDER\w*|HEROKU\w*)$/;

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_FILES = ['.env.example', '.env.sample', '.env.template', '.env.local.example', '.env.dist', 'env.example', 'example.env'];

const SERVICE_BY_NAME = [
  [/^(?:POSTGRES|PG(?:HOST|PORT|USER|PASSWORD|DATABASE)$)/, 'postgres'],
  [/^MYSQL_/, 'mysql'],
  [/^REDIS_(?:URL|HOST|PORT)$/, 'redis'],
  [/^MONGO/, 'mongodb'],
  [/^(?:RABBITMQ|AMQP)_URL$/, 'rabbitmq'],
];

/**
 * @returns {{ variables: Array, services: string[] }} variables to show or
 *   fill in, and any databases they imply.
 */
function scan(dir, detection = {}, rootDir = dir) {
  const found = new Map();
  for (const place of new Set([rootDir, dir])) {
    // Some projects commit a .env with working development values.
    for (const file of ['.env', '.env.development']) parseEnvFile(read(place, file), file, found, { onlyFilled: true });
    for (const file of ENV_FILES) parseEnvFile(read(place, file), file, found);
  }
  scanSource(dir, detection.language, found);

  const services = new Set(detection.services || []);
  for (const [name, info] of found) {
    const rule = SERVICE_BY_NAME.find(([pattern]) => pattern.test(name));
    if (rule && info.source !== 'source code') services.add(rule[1]);
    if (/^(?:DATABASE|DB)_URL$/.test(name) && info.value) {
      if (/^postgres/.test(info.value)) services.add('postgres');
      else if (/^(?:mysql|mariadb)/.test(info.value)) services.add('mysql');
      else if (/^mongodb/.test(info.value)) services.add('mongodb');
    }
  }

  const serviceList = [...services].filter(name => SERVICES[name]);
  const provided = serviceEnvVars(serviceList);

  const variables = [];
  for (const [name, info] of found) {
    if (IGNORED.test(name)) continue;
    const upper = name.toUpperCase();
    const autoProvision = provided[upper] !== undefined;
    const example = info.value && !isPlaceholder(info.value) ? info.value : null;
    const defaultValue = autoProvision ? null : (example || SAFE_DEFAULTS[upper] || null);
    variables.push({
      name,
      required: Boolean(info.required && !autoProvision && !defaultValue),
      source: info.source,
      description: info.description,
      service: autoProvision ? null : SERVICE_LINKS[upper] || null,
      autoProvision,
      defaultValue,
    });
  }
  variables.sort((a, b) => Number(b.required) - Number(a.required));
  return { variables, services: serviceList };
}

function isPlaceholder(value) {
  return /your[-_ ]|xxx|<[^>]*>|change[-_ ]?me|replace|placeholder|insert|\.\.\.|^(?:todo|secret|password|key)$/i.test(value);
}

function parseEnvFile(content, source, found, { onlyFilled = false } = {}) {
  let comment = null;
  for (const line of content.split('\n')) {
    const text = line.trim();
    if (text.startsWith('#')) {
      comment = text.replace(/^#+\s*/, '').slice(0, 200) || null;
      continue;
    }
    const match = text.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match && !found.has(match[1])) {
      let value = match[2].trim();
      const quoted = value.match(/^(["'])(.*?)\1/);
      value = quoted ? quoted[2] : value.replace(/(?:^|\s+)#.*$/, '');
      if (!onlyFilled || (value && !isPlaceholder(value))) {
        found.set(match[1], { source, description: comment, value: value || null, required: true });
      }
    }
    comment = null;
  }
}

const NODE_READS = /(?:process\.env|import\.meta\.env)(?:\.([A-Z_][A-Z0-9_]*)|\[['"]([A-Z_][A-Z0-9_]*)['"]\])\s*(\|\||\?\?|\?(?!\.))?/g;
const PYTHON_REQUIRED = /os\.environ\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\](?!\s*=[^=])/g;
const PYTHON_OPTIONAL = /(?:os\.environ\.get|os\.getenv|getenv)\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*(,)?/g;
const GO_READS = /os\.Getenv\("([A-Za-z_][A-Za-z0-9_]*)"\)/g;

function scanSource(dir, language, found) {
  const add = (name, required) => {
    // Single letters come from comments such as "process.env.X".
    if (name.length > 1 && !found.has(name)) found.set(name, { source: 'source code', description: null, value: null, required });
  };
  // Code may handle a missing value itself, so only insist on well-known keys.
  const known = name => Boolean(SERVICE_LINKS[name]);

  if (language === 'node') {
    for (const file of sourceFiles(dir, ['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.vue', '.svelte'])) {
      for (const [, dotted, quoted, fallback] of read(dir, file).matchAll(NODE_READS)) add(dotted || quoted, known(dotted || quoted) && !fallback);
    }
  } else if (language === 'python') {
    for (const file of sourceFiles(dir, ['.py'])) {
      const text = read(dir, file);
      for (const [, name] of text.matchAll(PYTHON_REQUIRED)) add(name, true);
      for (const [, name, fallback] of text.matchAll(PYTHON_OPTIONAL)) add(name, known(name) && !fallback);
    }
  } else if (language === 'go') {
    for (const file of sourceFiles(dir, ['.go'])) {
      for (const [, name] of read(dir, file).matchAll(GO_READS)) add(name, known(name));
    }
  }
}

module.exports = { scan, VALID_NAME, IGNORED, SERVICE_LINKS, SAFE_DEFAULTS };
