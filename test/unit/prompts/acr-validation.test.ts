import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acrValidationStep } from '@/prompts/shared/steps';

const skill = readFileSync(join(__dirname, '../../../skills/deploy-to-aks/SKILL.md'), 'utf8');

describe.each([
  ['aks-loop', acrValidationStep().body],
  ['deploy-to-aks', skill],
])('%s ACR pull guidance', (_name, instructions) => {
  it('uses the registry permission mode before suggesting a pull role', () => {
    expect(instructions).toContain('roleAssignmentMode:roleAssignmentMode');
    expect(instructions).toMatch(
      /AbacRepositoryPermissions[^\n]+Container Registry Repository Reader/,
    );
    expect(instructions).toMatch(/LegacyRegistryPermissions[^\n]+AcrPull/);
    expect(instructions).not.toMatch(/az aks update[^\n`]*--attach-acr/);
  });

  it('distinguishes inconclusive diagnostics from pull authorization failures', () => {
    expect(instructions).toMatch(/DNS, firewall, and caller diagnostic permissions/i);
    expect(instructions).toMatch(/do not change roles on an inconclusive result/i);
  });

  it('checks the kubelet identity and requires the workload to pull its intended image', () => {
    expect(instructions).toMatch(/kubelet identity\), not the user pushing the image/i);
    expect(instructions).toMatch(/confirm the deployed workload pulls the intended image/i);
  });
});
