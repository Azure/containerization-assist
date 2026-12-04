import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tar from 'tar';
import { parse } from 'yaml';

describe.each(['.azure-pipelines/partner-release.yml', '.azure-pipelines/agent-eval.yaml'])(
  'official npm configuration in %s',
  (pipelinePath) => {
    const pipeline: {
      extends: {
        parameters: {
          stages: Array<{ jobs: Array<{ steps: Array<{ displayName?: string; bash?: string }> }> }>;
        };
      };
    } = parse(readFileSync(pipelinePath, 'utf8'));
    const restoreScript = pipeline.extends.parameters.stages
      .flatMap((stage) => stage.jobs)
      .flatMap((job) => job.steps)
      .find(
        (step) => step.displayName === 'Restore locked dependencies through configured registry',
      )?.bash;
    if (!restoreScript) {
      throw new Error(`Missing npm restore step in ${pipelinePath}`);
    }
    const directories: string[] = [];

    afterEach(() => {
      for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it.each([
      { registryPath: '/npm/', portable: false },
      { registryPath: '/npm/registry/', portable: false },
      { registryPath: '/npm/', portable: true },
      { registryPath: '/npm/registry/', portable: true },
    ])(
      'restores through $registryPath without rewriting the lockfile (portable: $portable)',
      async ({ registryPath, portable }) => {
        const directory = mkdtempSync(join(tmpdir(), 'ca-npm-routing-'));
        directories.push(directory);
        const packageDirectory = join(directory, 'package');
        mkdirSync(packageDirectory);
        const dependency = { name: 'ca-feed-routing-fixture', version: '1.0.0' };
        writeFileSync(join(packageDirectory, 'package.json'), JSON.stringify(dependency));
        const archive = join(directory, 'fixture.tgz');
        await tar.c({ gzip: true, cwd: directory, file: archive }, ['package']);
        const archiveContents = readFileSync(archive);
        const integrity = `sha512-${createHash('sha512').update(archiveContents).digest('base64')}`;
        const tarballPath = `${registryPath}${dependency.name}/-/${dependency.name}-1.0.0.tgz`;
        const requests: string[] = [];
        const server = createServer((request, response) => {
          requests.push(request.url ?? '');
          if (request.url === `${registryPath}${dependency.name}`) {
            response.setHeader('content-type', 'application/json');
            response.end(
              JSON.stringify({
                name: dependency.name,
                'dist-tags': { latest: dependency.version },
                time: { [dependency.version]: '2020-01-01T00:00:00.000Z' },
                versions: {
                  [dependency.version]: {
                    ...dependency,
                    dist: { tarball: `http://${request.headers.host}${tarballPath}`, integrity },
                  },
                },
              }),
            );
          } else if (request.url === tarballPath) {
            response.end(archiveContents);
          } else {
            response.writeHead(404);
            response.end();
          }
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
          const address = server.address();
          if (!address || typeof address === 'string') {
            throw new Error('Missing fixture registry address');
          }
          const project = join(directory, 'consumer');
          mkdirSync(project);
          writeFileSync(join(project, '.npmrc'), readFileSync('.npmrc', 'utf8'));
          writeFileSync(
            join(project, 'package.json'),
            JSON.stringify({
              name: 'consumer',
              version: '1.0.0',
              dependencies: { [dependency.name]: '1.0.0' },
            }),
          );
          const lockfile = JSON.stringify({
            name: 'consumer',
            version: '1.0.0',
            lockfileVersion: 3,
            packages: {
              '': {
                name: 'consumer',
                version: '1.0.0',
                dependencies: { [dependency.name]: '1.0.0' },
              },
              [`node_modules/${dependency.name}`]: {
                version: '1.0.0',
                integrity,
                ...(portable
                  ? {}
                  : {
                      resolved: `https://registry.npmjs.org/${dependency.name}/-/${dependency.name}-1.0.0.tgz`,
                    }),
              },
            },
          });
          writeFileSync(join(project, 'package-lock.json'), lockfile);
          for (const args of [
            ['init', '--quiet'],
            ['add', 'package.json', 'package-lock.json'],
          ]) {
            const result = spawnSync('git', args, { cwd: project, encoding: 'utf8' });
            if (result.status !== 0) {
              throw new Error(`Fixture git setup failed: ${result.error ?? result.stderr}`);
            }
          }
          const config = join(directory, 'empty.npmrc');
          writeFileSync(config, '');
          let output = '';
          await new Promise<void>((resolve, reject) => {
            const child = spawn('bash', ['-c', restoreScript], {
              cwd: project,
              env: {
                ...process.env,
                npm_config_registry: `http://127.0.0.1:${address.port}${registryPath}`,
                npm_config_userconfig: config,
                npm_config_cache: join(directory, 'cache'),
                npm_config_ignore_scripts: 'true',
                npm_config_audit: 'false',
                npm_config_fund: 'false',
              },
            });
            child.stdout.on('data', (data) => {
              output += data;
            });
            child.stderr.on('data', (data) => {
              output += data;
            });
            child.on('error', reject);
            child.on('close', (code) => {
              if (code === 0) resolve();
              else reject(new Error(`Fixture npm ci failed (${code}): ${output}`));
            });
          });
          if (portable) {
            expect(requests).toContain(`${registryPath}${dependency.name}`);
          }
          expect(requests).toContain(tarballPath);
          expect(readFileSync(join(project, 'package-lock.json'), 'utf8')).toBe(lockfile);
          expect(
            JSON.parse(
              readFileSync(join(project, 'node_modules', dependency.name, 'package.json'), 'utf8'),
            ),
          ).toEqual(dependency);
        } finally {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error) reject(error);
              else resolve();
            });
          });
        }
      },
      30000,
    );
  },
);
