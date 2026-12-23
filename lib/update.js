'use strict';

const GITHUB_REPO = 'benjie-git/isochat';
const RELEASES_LATEST_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;

function parseVersion(input) {
  const raw = String(input || '')
    .trim()
    .replace(/^v/i, '');
  const match = raw.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] || 0),
    patch: Number(match[3] || 0),
    prerelease: match[4] || '',
  };
}

function comparePrerelease(a, b) {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const left = a.split('.');
  const right = b.split('.');
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    if (left[i] === right[i]) continue;
    const leftNumeric = /^\d+$/.test(left[i]);
    const rightNumeric = /^\d+$/.test(right[i]);
    if (leftNumeric && rightNumeric) return Number(left[i]) > Number(right[i]) ? 1 : -1;
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

function isNewerVersion(latest, current) {
  const comparison = compareVersions(latest, current);
  return comparison === 1;
}

function safeReleaseUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return RELEASES_PAGE_URL;
    return url.toString();
  } catch {
    return RELEASES_PAGE_URL;
  }
}

async function checkForUpdate(options = {}) {
  const currentVersion = String(options.currentVersion || '').trim();
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 10000;
  const url = options.url || RELEASES_LATEST_URL;

  if (!parseVersion(currentVersion)) {
    return { ok: false, error: 'The app version is not valid.' };
  }

  let res;
  try {
    res = await fetchImpl(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `isochat/${currentVersion}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const message = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? 'The update check timed out.'
      : 'Could not reach GitHub to check for updates.';
    return { ok: false, error: message };
  }

  if (!res.ok) {
    if (res.status === 404) return { ok: false, error: 'No published release was found on GitHub.' };
    if (res.status === 403 || res.status === 429) {
      return { ok: false, error: 'GitHub rate-limited the update check. Try again later.' };
    }
    return { ok: false, error: `GitHub returned an error while checking for updates (${res.status}).` };
  }

  let json;
  try {
    json = await res.json();
  } catch {
    return { ok: false, error: 'GitHub returned an unreadable release response.' };
  }

  const latestVersion = String(json?.tag_name || json?.name || '').trim();
  if (!parseVersion(latestVersion)) {
    return { ok: false, error: 'The latest GitHub release has no valid version tag.' };
  }

  return {
    ok: true,
    currentVersion,
    latestVersion,
    updateAvailable: isNewerVersion(latestVersion, currentVersion),
    releaseUrl: safeReleaseUrl(json?.html_url),
    releaseName: String(json?.name || ''),
  };
}

module.exports = {
  GITHUB_REPO,
  RELEASES_LATEST_URL,
  RELEASES_PAGE_URL,
  parseVersion,
  compareVersions,
  isNewerVersion,
  checkForUpdate,
};
