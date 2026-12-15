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
});
