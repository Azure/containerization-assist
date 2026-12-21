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
    const [before] = instructions.split('az aks check-acr');
    expect(instructions.match(/az aks check-acr/g)).toHaveLength(1);
    expect(before).toMatch(/### Step \d+ — Verify effective access to the target namespace/);
    const gate = before.slice(before.lastIndexOf('Optional registry diagnostic'));
    expect(gate).toMatch(/skip by default/i);
    expect(gate).toMatch(/Pod in `default` with host networking and hostPath mounts/);
    expect(gate).toMatch(/explicit approval/);
    expect(gate).toContain('kubectl --kubeconfig "$tmp/config" auth can-i <verb> pods -n default');
    expect(gate).toContain('--subresource=attach');
    expect(gate).toContain('--subresource=log');
    expect(gate).toMatch(/mismatched, or unverifiable.*not run.*continue in the target namespace/i);
  });

  it('checks the cluster-user endpoint and identity before testing its permissions', () => {
    const gate = instructions.split('Optional registry diagnostic')[1].split('az aks check-acr')[0];
    const [credentials, probes] = gate.split('kubectl --kubeconfig "$tmp/config" auth can-i');
    expect(probes).toBeDefined();
    expect(credentials).toContain('umask 077');
    expect(credentials).toContain('mktemp -d');
    expect(credentials).toContain(`trap 'rm -rf -- "$tmp"' EXIT`);
    expect(credentials).toContain('HUP INT TERM');
    const [setup, fetchAndVerify] = credentials.split('export TMPDIR="$tmp"');
    expect(setup).not.toContain('az aks get-credentials');
    const [fetch, verify] = fetchAndVerify.split('--file "$tmp/config"');
    expect(fetch).toContain('az aks get-credentials --subscription <subscriptionId>');
    expect(fetch).not.toContain('--admin');
    expect(verify).toContain('kubectl --kubeconfig "$tmp/config" config view --minify');
    expect(verify).toContain('kubectl auth whoami -o json');
    expect(verify).toContain('kubectl --kubeconfig "$tmp/config" auth whoami -o json');
    expect(verify).toMatch(/matching authenticated username, UID .*group membership/);
  });

  it('limits the approved diagnostic to one attempt and continues after inconclusive failures', () => {
    const [, after] = instructions.split('az aks check-acr');
    expect(after).toMatch(/^ --subscription <subscriptionId>[^\n]+\*\*once\*\*/);
    expect(after).toMatch(/workflow retry rule does not apply/i);
    expect(after).toMatch(/any inconclusive execution failure.*continue.*without retrying/i);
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
