import { existsSync, readFileSync } from 'node:fs';

const week = 7 * 24 * 60 * 60 * 1000;
const packageName = /^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9_-][a-z0-9._-]*$/i;
const releaseVersion = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i;

function packages(lock) {
  if (lock.lockfileVersion !== 3 || !Object.hasOwn(lock.packages ?? {}, '')) {
    throw new Error('Expected a v3 package-lock.json with a root package');
  }
  return lock.packages;
}

export async function checkLock(base, head, { request = fetch, now = Date.now() } = {}) {
  const previous = packages(base);
  const releases = new Map();
  for (const [path, entry] of Object.entries(packages(head))) {
    // The root and local workspace records have no installed node_modules name.
    const installed = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path);
    if (!installed) continue;
    const old = previous[path];
    if (
      old &&
      ['name', 'version', 'integrity', 'resolved', 'link'].every((key) => old[key] === entry[key])
    ) {
      continue;
    }

    // Local links and file/git sources have no registry publication date.
    if (
      entry.link === true &&
      typeof entry.resolved === 'string' &&
      !/^[a-z][a-z\d+.-]*:|^[/\\]/i.test(entry.resolved) &&
      Object.hasOwn(head.packages, entry.resolved)
    ) {
      continue;
    }
    if (/^(?:file:|git\+)/.test(entry.resolved)) continue;
    if (Object.hasOwn(entry, 'resolved')) {
      // An arbitrary HTTP tarball and a registry mirror cannot reliably be distinguished.
      throw new Error(
        `Remove resolved from the lockfile entry for ${packageName.test(installed[1]) ? installed[1] : '(invalid name)'}`,
      );
    }
    const name = entry.name ?? installed[1]; // npm aliases carry the registry name explicitly.
    if (
      typeof name !== 'string' ||
      !packageName.test(name) ||
      typeof entry.version !== 'string' ||
      !releaseVersion.test(entry.version)
    ) {
      throw new Error('Cannot identify the public npm release for a changed lockfile entry');
    }
    if (!releases.has(name)) releases.set(name, new Set());
    releases.get(name).add(entry.version);
  }

  for (const [name, versions] of releases) {
    // Full public packuments include time[version]. Never consult .npmrc, tarball URLs or redirects.
    const response = await request(`https://registry.npmjs.org/${encodeURIComponent(name)}`, {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`npm metadata for ${name}: HTTP ${response.status}`);
    const { time } = await response.json();
    for (const version of versions) {
      const timestamp = time?.[version];
      const published = Date.parse(timestamp);
      if (typeof timestamp !== 'string' || !Number.isFinite(published)) {
        throw new Error(`Missing publication time for ${name}@${version}`);
      }
      if (published > now - week) {
        throw new Error(
          `${name}@${version} is too new; eligible ${new Date(published + week).toISOString()}`,
        );
      }
    }
  }
}

if (import.meta.main) {
  if (existsSync('npm-shrinkwrap.json')) {
    throw new Error('npm-shrinkwrap.json overrides the checked package-lock.json');
  }
  const readLock = (path) => JSON.parse(readFileSync(path, 'utf8'));
  await checkLock(readLock(process.argv[2]), readLock('package-lock.json'));
}
