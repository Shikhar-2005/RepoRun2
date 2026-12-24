const { AppError } = require('./errors');

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * Parse a GitHub link into its parts. Accepts full URLs, "github.com/o/r",
 * "owner/repo", and links to a branch or folder (/tree/branch/folder).
 * Everything is validated, so the result is safe to pass to git.
 */
function parseGitHubUrl(input) {
  const invalid = () => new AppError('Invalid GitHub URL. Use a link like https://github.com/owner/repo', { code: 'INVALID_URL' });
  if (typeof input !== 'string' || input.length > 2000) throw invalid();

  let path = input.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    const match = path.match(/^https?:\/\/(?:www\.)?github\.com\/(.+)$/i);
    if (!match) throw invalid();
    [, path] = match;
  } else {
    path = path.replace(/^(?:www\.)?github\.com\//i, '');
  }

  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean);
  if (parts.length < 2) throw invalid();

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') throw invalid();

  let treePath = null;
  if (parts[2] === 'tree' && parts.length > 3) {
    try {
      treePath = parts.slice(3).map(decodeURIComponent).join('/');
    } catch {
      throw invalid();
    }
  }
  return { owner, repo, treePath };
}

/**
 * Branch names may contain slashes, so "/tree/a/b/c" is ambiguous. Pick the
 * longest real branch or tag that matches; the rest is a folder.
 */
function splitTreePath(treePath, refs) {
  const ref = refs
    .filter(name => treePath === name || treePath.startsWith(`${name}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!ref) return null;
  return { ref, subdir: treePath.slice(ref.length + 1) };
}

module.exports = { parseGitHubUrl, splitTreePath };
