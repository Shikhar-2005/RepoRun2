/**
 * Planner: decides how a repository will be run.
 *
 *   1. "Deploy with AI" was chosen       → the AI service writes a Dockerfile
 *   2. The project has a Compose file    → use it, after safety checks
 *   3. The project has a Dockerfile      → use it
 *   4. The stack was recognised          → use a template
 *   5. Low confidence and AI is set up   → the AI service writes a Dockerfile
 */

const path = require('path');
const aiClient = require('./aiClient');
const composePolicy = require('./composePolicy');
const { detect, LANGUAGE_PORTS } = require('./detectionEngine');
const { read } = require('../utils/files');
const { scan, SAFE_DEFAULTS } = require('../utils/secretScanner');
const { templates, fallbackTemplate, serviceEnvVars } = require('../utils/dockerTemplates');

const NAMES = {
  node: 'Node.js', python: 'Python', go: 'Go', rust: 'Rust', java: 'Java', ruby: 'Ruby', php: 'PHP', html: 'Static HTML',
  docker: 'Docker', nextjs: 'Next.js', vite: 'Vite', nuxt: 'Nuxt', astro: 'Astro', gatsby: 'Gatsby', sveltekit: 'SvelteKit',
  angular: 'Angular', 'create-react-app': 'React', react: 'React', vue: 'Vue', svelte: 'Svelte', nestjs: 'NestJS',
  express: 'Express', fastify: 'Fastify', koa: 'Koa', hono: 'Hono', django: 'Django', flask: 'Flask', fastapi: 'FastAPI',
  streamlit: 'Streamlit', gradio: 'Gradio', rails: 'Rails', jekyll: 'Jekyll', rack: 'Rack', laravel: 'Laravel',
  'spring-boot': 'Spring Boot', gin: 'Gin', fiber: 'Fiber', echo: 'Echo', gorilla: 'Gorilla', chi: 'Chi',
};

function stackName(detection) {
  const language = NAMES[detection.language];
  const framework = NAMES[detection.framework];
  if (!language) return (detection.monorepoPackages || []).length > 1 ? 'Several apps' : 'Unknown';
  return framework && framework !== language ? `${language} / ${framework}` : language;
}

/**
 * Look at a clone and apply the user's choices.
 * The returned project says which folder to run and which to build from.
 */
function inspect(clone, overrides = {}) {
  let detection = detect(clone.workPath);
  let appDir = clone.workPath;
  let contextDir = clone.workPath;
  let { selectedPackage } = overrides;

  const packages = detection.monorepoPackages || [];
  const ownSetup = detection.hasDockerfile || detection.hasDockerCompose;
  if (!selectedPackage && packages.length === 1 && !ownSetup) [selectedPackage] = packages;

  if (selectedPackage && packages.includes(selectedPackage)) {
    appDir = path.join(clone.workPath, selectedPackage);
    const inner = detect(appDir, { workspaceRoot: detection.workspace ? clone.workPath : null });
    // Workspace packages need the root's lockfile and shared code, unless the
    // package is not a Node project or brings its own Dockerfile.
    if (detection.workspace && inner.language === 'node') inner.workspacePackage = selectedPackage;
    else contextDir = appDir;
    detection = { ...inner, monorepoType: detection.monorepoType, monorepoPackages: packages };
  }

  if (overrides.language && overrides.language !== detection.language && overrides.language !== 'docker') {
    detection = { ...detection, language: overrides.language, framework: null, buildCommand: null, version: null, port: LANGUAGE_PORTS[overrides.language] || 3000 };
    detection.forced = true;
  }
  if (overrides.startCommand && overrides.startCommand !== detection.startCommand) {
    detection = { ...detection, startCommand: overrides.startCommand, customCommand: true, confidence: 'high' };
  }

  const { variables, services } = scan(appDir, detection, clone.workPath);
  detection.services = services;
  return { detection, appDir, contextDir, variables, selectedPackage: selectedPackage || null };
}

/** True when the user has to choose between several apps first. */
function needsPackage(project) {
  const { detection } = project;
  return (detection.monorepoPackages || []).length > 1 && !project.selectedPackage
    && !detection.hasDockerfile && !(detection.hasDockerCompose && !project.composeFailed);
}

/** Values for the container: databases, then defaults, then user input. */
function buildEnvVars(project, userEnvVars = {}) {
  const values = {};
  for (const variable of project.variables) {
    if (variable.defaultValue) values[variable.name] = variable.defaultValue;
  }
  Object.assign(values, serviceEnvVars(project.detection.services));
  if (project.detection.language === 'node') values.NODE_ENV = values.NODE_ENV || SAFE_DEFAULTS.NODE_ENV;
  return { ...values, ...userEnvVars };
}

async function planWithAI(project, signal) {
  const result = await aiClient.generateDockerfile(project.contextDir, { services: project.detection.services, signal });
  // Add variables the AI noticed that the scanner did not.
  for (const name of result.requiredEnvs) {
    const known = project.variables.find(item => item.name === name);
    if (!known && serviceEnvVars(project.detection.services)[name] === undefined) {
      const defaultValue = SAFE_DEFAULTS[name] || null;
      project.variables.unshift({ name, required: !defaultValue, source: 'AI', description: null, service: null, autoProvision: false, defaultValue });
    }
  }
  return { source: 'ai', dockerfile: result.dockerfile, stack: result.stack, explanation: result.explanation };
}

function planFromTemplate(project) {
  const { detection } = project;
  const template = templates[detection.language];
  if (!template && !detection.startCommand) return null;
  if (template && !detection.startCommand && detection.language !== 'html') return null;
  const services = detection.services.length ? ` It also starts ${detection.services.join(' and ')}.` : '';
  return {
    source: 'template',
    dockerfile: (template || fallbackTemplate)(detection),
    stack: stackName(detection),
    explanation: `${detection.language === 'html' ? 'Serves the site with a small web server.' : `Installs dependencies and starts the app with: ${detection.startCommand}`}${services}`,
  };
}

/**
 * @returns {Object|null} { source, dockerfile, dockerfilePath, compose, stack, explanation, notices }
 *   or null when there is not enough information to run the project.
 */
async function choosePlan(project, { mode = 'auto', userEnvVars = {}, skipCompose = false, signal } = {}) {
  const { detection, contextDir, appDir } = project;
  const notices = [];
  if (mode === 'ai') return { ...await planWithAI(project, signal), notices };

  const ownSetup = !detection.forced;
  if (ownSetup && !skipCompose && detection.hasDockerCompose && !detection.customCommand) {
    const compose = await composePolicy.load(appDir, detection.composeFile, buildEnvVars(project, userEnvVars), { signal });
    if (compose.usable) {
      return {
        source: 'compose', compose, notices, stack: `Docker Compose (${Object.keys(compose.project.services).join(', ')})`.slice(0, 120),
        dockerfile: read(appDir, detection.composeFile), explanation: `Starts the project's own ${detection.composeFile} and opens the "${compose.preview.service}" service.`,
      };
    }
    notices.push(compose.reason);
  }

  if (ownSetup && detection.hasDockerfile) {
    return {
      source: 'dockerfile', notices, dockerfilePath: detection.dockerfilePath, dockerfileDir: appDir,
      dockerfile: read(appDir, detection.dockerfilePath), stack: stackName(detection),
      explanation: `Uses the project's own ${detection.dockerfilePath}.`,
      command: detection.customCommand ? detection.startCommand : null,
    };
  }

  // Low confidence: AI first, then the best guess the rules can offer.
  const template = planFromTemplate(project);
  if (detection.confidence === 'low' && aiClient.isAvailable()) {
    try {
      return { ...await planWithAI(project, signal), notices };
    } catch (err) {
      if (signal && signal.aborted) throw err;
      notices.push(err.expose ? err.message : 'The AI service failed');
      if (!template) return { source: null, notices };
    }
  }
  if (template && (detection.confidence !== 'low' || detection.customCommand)) return { ...template, notices };

  if (detection.devcontainerDockerfile) {
    return {
      source: 'dockerfile', notices, dockerfilePath: detection.devcontainerDockerfile, dockerfileDir: appDir,
      dockerfile: read(appDir, detection.devcontainerDockerfile), stack: 'Dev Container', explanation: 'Uses the Dockerfile of the project\'s Dev Container.',
      command: detection.startCommand,
    };
  }
  return { source: null, notices, suggestion: detection.startCommand };
}

module.exports = { inspect, needsPackage, choosePlan, buildEnvVars, stackName };
