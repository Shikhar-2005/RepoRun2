const { AppError } = require('./errors');
const { VALID_NAME } = require('./secretScanner');

const LANGUAGES = ['node', 'python', 'go', 'rust', 'java', 'ruby', 'php', 'docker', 'html'];

function invalid(message) {
  return new AppError(message, { code: 'INVALID_INPUT' });
}

function text(value, label, max) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw invalid(`${label} is not valid.`);
  return value.trim() || undefined;
}

function envVars(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid('Environment variables are not valid.');
  const entries = Object.entries(value);
  if (entries.length > 200) throw invalid('Too many environment variables.');
  const result = {};
  for (const [name, item] of entries) {
    if (!VALID_NAME.test(name)) throw invalid(`"${name.slice(0, 60)}" is not a valid environment variable name.`);
    if (typeof item !== 'string' || item.length > 32768 || item.includes('\0')) throw invalid(`The value of ${name} is not valid.`);
    if (item !== '') result[name] = item;
  }
  return result;
}

function mode(value) {
  if (value === undefined || value === 'auto') return 'auto';
  if (value === 'ai') return 'ai';
  throw invalid('Mode must be "auto" or "ai".');
}

/** Check the choices sent with a run request. */
function overrides(value = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('Overrides are not valid.');
  if (value.language && !LANGUAGES.includes(value.language)) throw invalid('Unknown language.');
  const dockerfile = text(value.dockerfile, 'Dockerfile', 50000);
  if (dockerfile && !/^\s*FROM\s+\S+/im.test(dockerfile)) throw invalid('The Dockerfile has no FROM line.');
  return {
    envVars: envVars(value.envVars),
    envVarsReviewed: value.envVarsReviewed === true,
    startCommand: text(value.startCommand, 'Start command', 2000),
    selectedPackage: text(value.selectedPackage, 'Package', 300),
    language: value.language || undefined,
    gpuChoice: value.gpuChoice === 'cpu_fallback' ? 'cpu_fallback' : undefined,
    dockerfile: dockerfile && `${dockerfile}\n`,
    source: dockerfile && value.source === 'ai' ? 'ai' : undefined,
    stack: text(value.stack, 'Stack', 200),
    explanation: text(value.explanation, 'Explanation', 2000),
  };
}

/** Check the answers to a session's open questions. */
function answers(value, questions) {
  if (!value || typeof value !== 'object') throw invalid('The "resolutions" object is required.');
  const result = { envVars: envVars(value.envVars) };
  for (const question of questions) {
    if (question.type === 'package_selection') {
      if (!question.options.some(option => option.value === value.selectedPackage)) throw invalid('Choose one of the listed apps.');
      result.selectedPackage = value.selectedPackage;
    } else if (question.type === 'ambiguous_entrypoint') {
      result.startCommand = text(value.startCommand, 'Start command', 2000);
      if (!result.startCommand) throw invalid('Enter a start command.');
    } else if (question.type === 'gpu_required') {
      if (!question.options.some(option => option.value === value.gpuChoice)) throw invalid('Choose how to continue without a GPU.');
      result.gpuChoice = value.gpuChoice;
    } else if (question.required && !result.envVars[question.name]) {
      throw invalid(`Enter a value for ${question.name}.`);
    }
  }
  return result;
}

module.exports = { envVars, mode, overrides, answers };
