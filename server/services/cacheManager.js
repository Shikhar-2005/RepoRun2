/**
 * Cache Manager: remembers what worked for each repository, such as the chosen
 * package, start command, or an AI-written Dockerfile that built successfully.
 *
 * Only the fields listed below are saved. Environment variable values are
 * never written to disk.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');

const CACHE_FILE = path.join(config.cacheDir, 'repo-setups.json');
const SAVED_FIELDS = ['selectedPackage', 'startCommand', 'gpuChoice', 'dockerfile', 'commit', 'stack', 'explanation', 'requiredEnvs'];
const MAX_ENTRIES = 500;

let cache = load();

function load() {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'))));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn('Cache could not be read; starting empty', { error: err.message });
    return new Map();
  }
}

function save() {
  try {
    fs.mkdirSync(config.cacheDir, { recursive: true });
    const temporary = `${CACHE_FILE}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(cache), null, 2));
    fs.renameSync(temporary, CACHE_FILE);
  } catch (err) {
    logger.warn('Cache could not be saved', { error: err.message });
  }
}

function get(repoKey) {
  const entry = cache.get(repoKey);
  if (!entry) return null;
  entry.hitCount = (entry.hitCount || 0) + 1;
  save();
  return { ...entry };
}

function set(repoKey, data) {
  const existing = cache.get(repoKey) || {};
  const now = new Date().toISOString();
  const entry = { hitCount: existing.hitCount || 0, createdAt: existing.createdAt || now, updatedAt: now };
  for (const field of SAVED_FIELDS) {
    if (data[field] !== undefined && data[field] !== null) entry[field] = data[field];
  }
  cache.delete(repoKey);
  cache.set(repoKey, entry);
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  save();
}

function remove(repoKey) {
  const removed = cache.delete(repoKey);
  if (removed) save();
  return removed;
}

function clear() {
  cache = new Map();
  save();
}

function getStats() {
  let totalHits = 0;
  for (const entry of cache.values()) totalHits += entry.hitCount || 0;
  return { totalEntries: cache.size, totalHits };
}

module.exports = { get, set, remove, clear, getStats };
