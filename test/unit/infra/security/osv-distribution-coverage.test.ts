import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import pino from 'pino';
import * as tar from 'tar';
import { scanImage } from '@/tools/scan-image/tool';
import { formatScanImageResult } from '@/sdk/formatters';
import { formatScanImageNarrative } from '@/mcp/formatters/natural-language-formatters';
import { osvRateLimiter, type OSVQueryBatch } from '@/infra/security/osv-scanner/osv-api';

const mockContainer = {
  getArchive: jest.fn<(options: { path: string }) => Promise<unknown>>(),
  remove: jest.fn<() => Promise<void>>(),
};
const mockDocker = {
  getImage: () => ({ inspect: async () => ({ RootFS: { Layers: [] } }) }),
  createContainer: jest.fn(async () => mockContainer),
};

jest.mock('dockerode', () => jest.fn(() => mockDocker));
jest.mock('@/infra/docker/socket-validation', () => ({
  autoDetectDockerSocket: () => '/fixture/docker.sock',
  toDockerHostURI: (path: string) => `unix://${path}`,
  dockerHostToOptions: (host: string) => ({ socketPath: host }),
}));

const DPKG_STATUS = `Package: openssl
Status: install ok installed
Version: 3.0.11-1
Architecture: amd64
`;
const POM = `<project><dependencies><dependency>
  <groupId>org.example</groupId><artifactId>app</artifactId><version>1.0.0</version>
</dependency></dependencies></project>`;
const logger = pino({ enabled: false });
const realFetch = globalThis.fetch;

// Relevant fields from https://api.osv.dev/v1/vulns/DLA-2492-1. No CVSS severity.
const stretchAdvisory = {
  id: 'DLA-2492-1',
  summary: 'openssl - security update',
  affected: [
    {
      package: { name: 'openssl', ecosystem: 'Debian:9' },
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.1.0l-1~deb9u2' }] }],
    },
  ],
};
const stretchVersion = '1.1.0j-1~deb9u1';

describe('scan-image OSV distribution coverage', () => {
  let directory: string;
  let queries: OSVQueryBatch['queries'];

  beforeEach(async () => {
    jest.clearAllMocks();
    osvRateLimiter.reset();
    directory = await mkdtemp(join(tmpdir(), 'osv-coverage-'));
    queries = [];
    mockContainer.remove.mockResolvedValue(undefined);
    globalThis.fetch = jest.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (url === 'https://api.osv.dev/v1/query') {
        return new Response('{}');
      }
      if (url === 'https://api.osv.dev/v1/querybatch') {
        const batch = JSON.parse(String(init?.body)) as OSVQueryBatch;
        queries.push(...batch.queries);
        const results = batch.queries.map(({ package: pkg, version }) =>
          pkg.name === 'openssl' && pkg.ecosystem === 'Debian:9' && version === stretchVersion
            ? { vulns: [{ id: stretchAdvisory.id }] }
            : {},
        );
        return Response.json({ results });
      }
      if (url === `https://api.osv.dev/v1/vulns/${stretchAdvisory.id}`) {
        return Response.json(stretchAdvisory);
      }
      throw new Error(`Unexpected request: ${String(url)}`);
    });
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    osvRateLimiter.reset();
    await rm(directory, { recursive: true, force: true });
  });

  async function scanFiles(
    files: Record<string, string | { linkTarget: string }>,
    unreadablePath?: string,
  ): ReturnType<typeof scanImage> {
    for (const [path, content] of Object.entries(files)) {
      const localPath = join(directory, path.slice(1));
      await mkdir(dirname(localPath), { recursive: true });
      if (typeof content === 'string') await writeFile(localPath, content);
      else await symlink(content.linkTarget, localPath);
    }
    mockContainer.getArchive.mockImplementation(async ({ path }) => {
      if (path === unreadablePath) {
        throw Object.assign(new Error(`Cannot read: ${path}`), { statusCode: 500 });
      }
      if (!(path in files)) {
        throw Object.assign(new Error(`File not found: ${path}`), { statusCode: 404 });
      }
      const stream = tar.c({ cwd: dirname(join(directory, path.slice(1))) }, [basename(path)]);
      const file = files[path];
      if (file && typeof file !== 'string') {
        return Object.assign(stream, {
          headers: {
            'x-docker-container-path-stat': Buffer.from(
              JSON.stringify({ linkTarget: posix.resolve(posix.dirname(path), file.linkTarget) }),
            ).toString('base64'),
          },
        });
      }
      return stream;
    });
    return scanImage(
      { imageId: 'coverage-fixture:latest', scanner: 'osv', enableAISuggestions: false },
      { logger },
    );
  }

  it('rejects Ubuntu with ID_LIKE=debian even when Maven packages are available', async () => {
    const result = await scanFiles({
      '/etc/os-release': 'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="26.04"\n',
      '/usr/lib/os-release': 'ID=debian\nVERSION_ID=12\n',
      '/var/lib/dpkg/status': DPKG_STATUS,
      '/app/pom.xml': POM,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('coverage');
      expect(result.error).toContain('ubuntu');
      expect(result.error).toContain('26.04');
      expect(result.guidance?.resolution).toContain('scanner="trivy"');
    }
    expect(queries).toEqual([]);
    expect(mockContainer.remove).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Record<string, string>]>([
    ['missing os-release', {}],
    ['missing ID', { '/etc/os-release': 'ID_LIKE=debian\nVERSION_ID="12"\n' }],
    [
      'empty os-release',
      { '/etc/os-release': '', '/usr/lib/os-release': 'ID=debian\nVERSION_ID=12\n' },
    ],
    ['unsupported ID', { '/etc/os-release': "ID='linuxmint'\nID_LIKE=debian\nVERSION_ID=22\n" }],
  ])('does not classify dpkg packages as Debian with %s', async (_label, releaseFiles) => {
    const result = await scanFiles({
      ...releaseFiles,
      '/var/lib/dpkg/status': DPKG_STATUS,
      '/app/pom.xml': POM,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('coverage');
    expect(queries).toEqual([]);
    expect(mockContainer.remove).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', ''],
    ['empty', 'VERSION_ID='],
    ['quoted empty', 'VERSION_ID=""'],
    ['whitespace-only', "VERSION_ID='  '"],
  ])(
    'returns a coverage error for a %s Debian VERSION_ID without a package query',
    async (_label, versionLine) => {
      const result = await scanFiles({
        '/etc/os-release': `ID=debian\n${versionLine}\n`,
        '/var/lib/dpkg/status': DPKG_STATUS,
        '/app/pom.xml': POM,
      });

      expect(result).toMatchObject({
        ok: false,
        error: expect.stringMatching(/coverage.*VERSION_ID/),
      });
      expect(queries).toEqual([]);
      expect(mockContainer.remove).toHaveBeenCalledTimes(1);
    },
  );

  it('queries true Debian and Maven packages in their own ecosystems', async () => {
    const result = await scanFiles({
      '/etc/os-release': 'ID=\'debian\'\nVERSION_ID="12"\n',
      '/var/lib/dpkg/status': DPKG_STATUS,
      '/app/pom.xml': POM,
    });

    expect(result.ok).toBe(true);
    expect(queries).toEqual([
      { package: { name: 'openssl', ecosystem: 'Debian:12' }, version: '3.0.11-1' },
      { package: { name: 'org.example:app', ecosystem: 'Maven' }, version: '1.0.0' },
    ]);
  });

  it('uses the vendor os-release when /etc/os-release is absent', async () => {
    const result = await scanFiles({
      '/usr/lib/os-release': 'ID=debian\nVERSION_ID=12\n',
      '/var/lib/dpkg/status': DPKG_STATUS,
    });

    expect(result.ok).toBe(true);
    expect(queries[0]?.package.ecosystem).toBe('Debian:12');
  });

  it('retains the Stretch advisory and withholds a HIGH gate pass without a severity', async () => {
    const result = await scanFiles({
      '/etc/os-release': { linkTarget: '../usr/lib/os-release' },
      '/usr/lib/os-release': 'ID=debian\nVERSION_ID="9"\n',
      '/var/lib/dpkg/status': DPKG_STATUS.replace('3.0.11-1', stretchVersion),
    });
    expect(queries).toEqual([
      { package: { name: 'openssl', ecosystem: 'Debian:9' }, version: stretchVersion },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      success: true,
      passed: false,
      thresholdStatus: 'indeterminate',
      vulnerabilities: { total: 1, unknown: 1, critical: 0, high: 0 },
      vulnerabilityDetails: [
        {
          id: 'DLA-2492-1',
          package: 'openssl',
          version: stretchVersion,
          severity: 'UNKNOWN',
          fixedVersion: '1.1.0l-1~deb9u2',
        },
      ],
    });
    for (const text of [
      result.value.summary,
      formatScanImageNarrative(result.value),
      formatScanImageResult(result.value),
    ]) {
      expect(text).toMatch(/unknown severity/i);
      expect(text).toMatch(/review/i);
      expect(text).not.toMatch(/no (significant )?vulnerabilities|image looks good/i);
    }
  });

  it('reads the standard /etc/os-release symlink to vendor metadata', async () => {
    const result = await scanFiles({
      '/etc/os-release': { linkTarget: '../usr/lib/os-release' },
      '/usr/lib/os-release': 'ID=debian\nVERSION_ID=12\n',
      '/var/lib/dpkg/status': DPKG_STATUS,
    });

    expect(result.ok).toBe(true);
    expect(queries[0]?.package.ecosystem).toBe('Debian:12');
    expect(mockContainer.remove).toHaveBeenCalledTimes(1);
  });

  it('preserves Alpine release and source-package mapping', async () => {
    const result = await scanFiles({
      '/etc/os-release': 'ID=alpine\nVERSION_ID=3.18.4\n',
      '/etc/alpine-release': '3.18.4\n',
      '/lib/apk/db/installed': 'P:libcrypto3\nV:3.1.4-r0\no:openssl\n',
    });

    expect(result.ok).toBe(true);
    expect(queries).toEqual([
      { package: { name: 'openssl', ecosystem: 'Alpine:v3.18' }, version: '3.1.4-r0' },
    ]);
  });

  it('preserves Maven-only scanning when no OS metadata is present', async () => {
    const result = await scanFiles({ '/app/pom.xml': POM });

    expect(result.ok).toBe(true);
    expect(queries).toEqual([
      { package: { name: 'org.example:app', ecosystem: 'Maven' }, version: '1.0.0' },
    ]);
  });

  it('does not return a security pass when no packages can be extracted', async () => {
    const result = await scanFiles({});

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('No supported packages');
    expect(queries).toEqual([]);
  });

  it('does not hide unavailable Debian OS coverage behind Maven results', async () => {
    const result = await scanFiles({
      '/etc/os-release': 'ID=debian\nVERSION_ID=12\n',
      '/app/pom.xml': POM,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('coverage');
    expect(queries).toEqual([]);
  });

  it('does not query an unscoped Alpine ecosystem when its release is missing', async () => {
    const result = await scanFiles({
      '/etc/os-release': 'ID=alpine\n',
      '/lib/apk/db/installed': 'P:openssl\nV:3.1.4-r0\n',
      '/app/pom.xml': POM,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('known Alpine release');
    expect(queries).toEqual([]);
  });

  it('does not treat an OS metadata read error as absent metadata', async () => {
    const result = await scanFiles({ '/app/pom.xml': POM }, '/etc/os-release');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Cannot read: /etc/os-release');
    expect(queries).toEqual([]);
    expect(mockContainer.remove).toHaveBeenCalledTimes(1);
  });
});
