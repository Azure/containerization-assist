import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAksRemoteDevLoopPrompt } from '@/prompts/aks-loop/prompt';

const prompt = buildAksRemoteDevLoopPrompt({
  clusterName: 'team-cluster',
  resourceGroup: 'team-rg',
  registry: 'team.azurecr.io',
  namespace: 'preprovisioned',
});
const skill = readFileSync(join(__dirname, '../../skills/deploy-to-aks/SKILL.md'), 'utf8');

it('validates the final rendered apply set with project policies before deployment', () => {
  const steps = prompt.split(/^### Step \d+ — /m).slice(1);
  const validation = steps.findIndex((step) =>
    step.startsWith('Validate the rendered deployment artifacts'),
  );
  expect(validation).toBeGreaterThan(
    steps.findIndex((step) => step.startsWith('Generate Kubernetes manifests')),
  );
  expect(steps[validation]).toContain('workspacePath set to the confirmed repository root');
  expect(steps[validation]).toContain('selected preparation manifests');
  expect(steps[validation + 1]).toMatch(/^Deploy to AKS/);
});

describe.each([
  ['aks-loop prompt', prompt],
  ['deploy-to-aks skill', skill],
])('%s namespace-scoped deployment', (_name, workflow) => {
  const steps = workflow.split(/^### Step \d+ — /m).slice(1);
  const preflight = steps.findIndex((step) => step.startsWith('Verify effective access'));
  const preparation = steps.findIndex((step) => step.startsWith('Prepare the'));
  const generation = steps.findIndex((step) => step.startsWith('Generate Kubernetes manifests'));
  const deploy = steps.findIndex((step) => step.startsWith('Deploy'));

  it('checks required namespace operations before optional cluster inventory', () => {
    expect(preflight).toBeGreaterThanOrEqual(0);
    expect(preflight).toBeLessThan(preparation);
    expect(steps[preflight]).toContain('kubectl auth can-i list pods -n <namespace>');
    expect(steps[preflight]).not.toMatch(/skip this step entirely|kubectl get nodes/i);
    expect(steps[preflight]).toMatch(/only if confirmed missing[^\n]*can-i create namespaces/i);
    expect(steps[preparation]).toMatch(
      /get the named namespace, list nodes.*skip .*prepare-cluster/i,
    );
  });

  it('checks the final apply set and excludes writes to the provisioned namespace object', () => {
    expect(generation).toBeGreaterThan(preparation);
    expect(deploy).toBeGreaterThan(generation);
    expect(steps[deploy]).toMatch(/exclude Namespace documents/i);
    expect(steps[deploy]).not.toContain('kubectl create namespace <namespace> --dry-run');
    expect(steps[deploy]).toMatch(
      /get on the named object.*create on the resource.*patch on the named object/,
    );
    expect(steps[deploy]).toContain('--subresource=log');
  });
});
