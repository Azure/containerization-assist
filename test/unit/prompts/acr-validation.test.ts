import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAksRemoteDevLoopPrompt } from '@/prompts/aks-loop/prompt';

const skill = readFileSync(join(__dirname, '../../../skills/deploy-to-aks/SKILL.md'), 'utf8');

describe.each([
  ['aks-loop', buildAksRemoteDevLoopPrompt({ registry: 'example.azurecr.io' })],
  ['deploy-to-aks', skill],
])('%s ACR pull guidance', (_name, instructions) => {
  it('gates the only diagnostic invocation on scoped permission checks and consent', () => {
    const [before, after] = instructions.split('az aks check-acr');
    expect(instructions.match(/az aks check-acr/g)).toHaveLength(1);
    expect(before).toMatch(/### Step \d+ — Verify effective access to the target namespace/);
    const gate = before.slice(before.lastIndexOf('Optional registry diagnostic'));
    expect(gate).toMatch(/skip by default/i);
    expect(gate).toMatch(/Pod in `default` with host networking and hostPath mounts/);
    expect(gate).toMatch(/explicit approval/);
    expect(gate).toContain('kubectl auth can-i <verb> pods -n default');
    expect(gate).toContain('--subresource=attach');
    expect(gate).toContain('--subresource=log');
    expect(after).toMatch(/not run.*continue in the target namespace/i);
    expect(after).toMatch(/cached images or missing pull evidence as unverified/i);
  });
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
