import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

interface Step {
  name: string;
  run?: string;
  with?: { name?: string; path?: string };
}

const workflow: { jobs: Record<'Build' | 'Publish', { steps: Step[] }> } = parse(
  readFileSync('.github/workflows/publish-partner-drop.yml', 'utf8'),
);

describe('partner drop packaging', () => {
  it('packs with build dependencies installed and passes the tarball to publishing', () => {
    const build = workflow.jobs.Build.steps;
    const publish = workflow.jobs.Publish.steps;
    const installIndex = build.findIndex((step) => step.run === 'npm ci');
    const buildIndex = build.findIndex((step) => step.run === 'npm run build');
    const packIndex = build.findIndex((step) => step.run === 'npm pack');
    const uploadIndex = build.findIndex((step) => step.name === 'Upload build artifacts');
    const upload = build[uploadIndex];
    const download = publish.find((step) => step.name === 'Download build artifacts');

    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(packIndex).toBeGreaterThan(installIndex);
    expect(packIndex).toBeGreaterThan(buildIndex);
    expect(uploadIndex).toBeGreaterThan(packIndex);
    expect(upload?.with?.path).toBe('containerization-assist-mcp-*.tgz');
    expect(download?.with?.name).toBe(upload?.with?.name);
    expect(download?.with?.path).toBe('.');
    expect(publish.some((step) => step.run?.includes('npm pack'))).toBe(false);
  });
});
