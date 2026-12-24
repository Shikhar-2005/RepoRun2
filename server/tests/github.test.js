require('./helpers/setup');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseGitHubUrl, splitTreePath } = require('../utils/github');

test('accepts common GitHub links', () => {
  const plain = { owner: 'owner', repo: 'my.repo', treePath: null };
  for (const link of ['https://github.com/owner/my.repo', 'http://www.github.com/owner/my.repo/', 'https://github.com/owner/my.repo.git',
    'github.com/owner/my.repo', 'owner/my.repo', '  https://github.com/owner/my.repo?tab=readme#top ', 'https://github.com/owner/my.repo/issues']) {
    assert.deepEqual(parseGitHubUrl(link), plain, link);
  }
  assert.equal(parseGitHubUrl('https://github.com/a/b/tree/main/apps/web').treePath, 'main/apps/web');
  assert.equal(parseGitHubUrl('https://github.com/a/b/tree/fix%2Fone').treePath, 'fix/one');
});

test('rejects links that are not GitHub repositories', () => {
  for (const link of ['', 'hello', 'https://github.com/owner', 'https://gitlab.com/a/b', 'https://github.com.evil.com/a/b', 'file:///etc/passwd',
    'git@github.com:a/b', 'https://github.com/--upload-pack=x/b', 'https://github.com/a/..', 'https://github.com/a/b;rm', 'https://user@github.com/a/b', null, 42]) {
    assert.throws(() => parseGitHubUrl(link), { code: 'INVALID_URL' }, String(link));
  }
});

test('separates branch names from folders', () => {
  const refs = ['main', 'feature', 'feature/login'];
  assert.deepEqual(splitTreePath('main', refs), { ref: 'main', subdir: '' });
  assert.deepEqual(splitTreePath('main/apps/web', refs), { ref: 'main', subdir: 'apps/web' });
  assert.deepEqual(splitTreePath('feature/login/src', refs), { ref: 'feature/login', subdir: 'src' });
  assert.equal(splitTreePath('missing', refs), null);
});
