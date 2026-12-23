'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVersion, compareVersions, isNewerVersion, checkForUpdate } = require('../lib/update');

test('version parsing and comparison', () => {
  assert.deepEqual(parseVersion('v1.4'), { major: 1, minor: 4, patch: 0, prerelease: '' });
  assert.deepEqual(parseVersion('1.4.0-beta.2'), { major: 1, minor: 4, patch: 0, prerelease: 'beta.2' });
  assert.equal(parseVersion('not-a-version'), null);
  assert.equal(compareVersions('1.4.0', 'v1.4'), 0);
  assert.equal(compareVersions('1.5', '1.4.9'), 1);
  assert.equal(compareVersions('1.4.0', '1.4.1'), -1);
  assert.equal(compareVersions('1.4.0-beta.2', '1.4.0'), -1);
  assert.equal(compareVersions('1.4.0-beta.10', '1.4.0-beta.2'), 1);
  assert.equal(isNewerVersion('v1.5', '1.4.0'), true);
  assert.equal(isNewerVersion('v1.4', '1.4.0'), false);
  assert.equal(isNewerVersion('v1.3.9', '1.4.0'), false);
  assert.equal(isNewerVersion('garbage', '1.4.0'), false);
});

test('checkForUpdate compares the latest GitHub release with the app version', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = { url, options };
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: 'v1.5.0',
          name: 'isochat 1.5',
          html_url: 'https://github.com/benjie-git/isochat/releases/tag/v1.5.0',
        };
      },
    };
  };

  const result = await checkForUpdate({ currentVersion: '1.4.0', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.currentVersion, '1.4.0');
  assert.equal(result.latestVersion, 'v1.5.0');
  assert.equal(result.updateAvailable, true);
  assert.equal(result.releaseUrl, 'https://github.com/benjie-git/isochat/releases/tag/v1.5.0');
  assert.match(seen.url, /api\.github\.com\/repos\/benjie-git\/isochat\/releases\/latest$/);
  assert.ok(seen.options.headers['User-Agent']);
});

test('checkForUpdate reports when the app is current and handles failures', async () => {
  const same = await checkForUpdate({
    currentVersion: '1.4.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { tag_name: 'v1.4', html_url: 'https://github.com/benjie-git/isochat/releases/tag/v1.4' };
      },
    }),
  });
  assert.equal(same.ok, true);
  assert.equal(same.updateAvailable, false);

  const notFound = await checkForUpdate({
    currentVersion: '1.4.0',
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(notFound.ok, false);
  assert.match(notFound.error, /No published release/);

  const offline = await checkForUpdate({
    currentVersion: '1.4.0',
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(offline.ok, false);
  assert.match(offline.error, /Could not reach GitHub/);

  const badTag = await checkForUpdate({
    currentVersion: '1.4.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { tag_name: 'latest', html_url: 'https://example.com' };
      },
    }),
  });
  assert.equal(badTag.ok, false);
  assert.match(badTag.error, /valid version tag/);
});

test('checkForUpdate only returns https release links', async () => {
  const result = await checkForUpdate({
    currentVersion: '1.4.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { tag_name: 'v1.5.0', html_url: 'javascript:alert(1)' };
      },
    }),
  });
  assert.equal(result.ok, true);
  assert.match(result.releaseUrl, /^https:\/\/github\.com\/benjie-git\/isochat\/releases\/latest$/);
});
