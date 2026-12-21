import { describe, expect, it, jest } from '@jest/globals';
import { stringify } from 'yaml';
import { validateDeploymentArtifacts, type ValidateDeploymentArtifactsInput } from '@/sdk';
import { ALL_TOOLS } from '@/tools';
import { createToolContext } from '@/core/context';
import { createLogger } from '@/lib/logger';
import { createToolLogEntry } from '@/lib/tool-logger';
import validator from '@/tools/validate-deployment-artifacts/tool';

type Target = ValidateDeploymentArtifactsInput['target'];
const target: Target = {
  namespace: 'apps',
  sku: 'Standard',
  nodeOperatingSystems: ['linux'],
  noLatestV2: { mode: 'enforce' },
  probesV2: { mode: 'enforce', required: ['readinessProbe', 'livenessProbe'] },
  defaultRequests: { enabled: true },
  defaultTopology: { enabled: true },
  podSecurity: { mode: 'enforce', level: 'baseline' },
};
const container = {
  name: 'web',
  image: 'app:latest',
  imagePullPolicy: 'Always',
  readinessProbe: {},
  livenessProbe: { grpc: { port: 5001 } },
};
const pod = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name: 'web' },
  spec: { containers: [container] },
};
async function check(
  manifest: unknown,
  profile: Target = target,
  images?: ValidateDeploymentArtifactsInput['imageOperatingSystems'],
) {
  const result = await validateDeploymentArtifacts({
    renderedYaml: stringify(manifest),
    target: profile,
    imageOperatingSystems: images,
  });
  if (!result.ok) throw new Error(result.error);
  return result.value.findings;
}

describe('rendered artifact validation', () => {
  it('uses assignment evidence identically on Automatic and Standard', async () => {
    const standard = await check(pod);
    expect(await check(pod, { ...target, sku: 'Automatic' })).toEqual(standard);
    expect(standard).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'safeguards.no-latest.v2',
          status: 'fail',
          field: '/spec/containers/0/image',
        }),
        expect.objectContaining({ ruleId: 'safeguards.readinessProbe.v2', status: 'fail' }),
        expect.objectContaining({
          ruleId: 'defaults.cpu',
          category: 'mutation',
          status: 'expected',
        }),
        expect.objectContaining({ ruleId: 'image.pin', category: 'recommendation' }),
      ]),
    );
    expect(standard.some((f) => f.ruleId.includes('livenessProbe'))).toBe(false);
    const unknown = await check(pod, { namespace: 'apps', sku: 'Automatic' });
    expect(
      unknown.filter((f) => f.category === 'admission').every((f) => f.status === 'unknown'),
    ).toBe(true);
    expect(
      (await check(pod, { ...target, noLatestV2: { mode: 'warn' } })).find(
        (f) => f.ruleId === 'safeguards.no-latest.v2',
      )?.status,
    ).toBe('warn');
  });
  it('keeps namespace, container and image exclusions scoped to their rule', async () => {
    const inputs = {
      ...pod,
      spec: {
        containers: [
          container,
          { ...container, name: 'sidecar', image: 'sidecars/foo' },
          { ...container, name: 'other', image: 'other:v1' },
        ],
      },
    };
    const findings = await check(inputs, {
      ...target,
      noLatestV2: { mode: 'enforce', excludedNamespaces: ['apps'] },
      probesV2: {
        mode: 'enforce',
        required: ['readinessProbe'],
        excludedContainers: ['web'],
        excludedImages: ['sidecars/*'],
      },
      defaultRequests: { enabled: false },
    });
    expect(
      findings.filter((f) => f.ruleId === 'safeguards.readinessProbe.v2').map((f) => f.status),
    ).toEqual(['not-applicable', 'not-applicable', 'fail']);
    expect(
      findings
        .filter((f) => f.ruleId === 'safeguards.no-latest.v2')
        .every((f) => f.status === 'not-applicable'),
    ).toBe(true);
    expect(
      findings.filter((f) => f.category === 'mutation').every((f) => f.status === 'not-applicable'),
    ).toBe(true);
    const other = await check({ ...pod, metadata: { name: 'other', namespace: 'elsewhere' } });
    expect(
      other.filter((f) => f.category === 'admission').every((f) => f.status === 'unknown'),
    ).toBe(true);
  });
  it('distinguishes actual untagged references from v2 policy regex and scopes probes to regular containers', async () => {
    const init = [
      'registry:5000/app',
      'registry:5000/app:v2',
      `app@sha256:${'a'.repeat(64)}`,
      'app',
    ].map((image, i) => ({ name: `init${i}`, image }));
    const findings = await check({
      ...pod,
      spec: {
        containers: [container],
        initContainers: init,
        ephemeralContainers: [{ name: 'debug', image: 'tool:latest' }],
      },
    });
    expect(
      findings.filter((f) => f.ruleId === 'safeguards.no-latest.v2').map((f) => f.field),
    ).toEqual([
      '/spec/containers/0/image',
      '/spec/initContainers/3/image',
      '/spec/ephemeralContainers/0/image',
    ]);
    expect(findings.filter((f) => f.ruleId === 'image.pin').map((f) => f.field)).toContain(
      '/spec/initContainers/0/image',
    );
    expect(
      findings
        .filter((f) => f.ruleId.includes('Probe'))
        .every((f) => f.field.startsWith('/spec/containers/')),
    ).toBe(true);
  });
  it.each([
    ['apps', 'not-applicable'],
    ['other', 'unknown'],
  ])(
    'limits explicit no-latest and PSS namespace exclusions to the profile scope: %s',
    async (namespace, status) => {
      const excludedNamespaces = ['apps', 'other'];
      const findings = await check(
        { ...pod, metadata: { ...pod.metadata, namespace }, spec: { ...pod.spec, hostPID: true } },
        {
          ...target,
          noLatestV2: { mode: 'enforce', excludedNamespaces },
          podSecurity: { mode: 'enforce', level: 'baseline', excludedNamespaces },
        },
      );
      for (const ruleId of ['safeguards.no-latest.v2', 'pss.hostPID']) {
        expect(findings.find((f) => f.ruleId === ruleId)?.status).toBe(status);
      }
    },
  );
  it('reports PSS coverage once per pod spec when no effective level is known', async () => {
    for (const profile of [
      { ...target, podSecurity: undefined },
      { ...target, namespace: 'elsewhere' },
    ]) {
      const findings = await check(
        { ...pod, metadata: { ...pod.metadata, namespace: 'apps' } },
        profile,
      );
      expect(findings.filter((f) => f.ruleId.startsWith('pss.'))).toEqual([
        expect.objectContaining({
          ruleId: 'pss.assignment',
          category: 'coverage',
          status: 'unknown',
          field: '/spec',
        }),
      ]);
    }
    expect((await check(pod)).some((f) => f.ruleId === 'pss.assignment')).toBe(false);
  });
  it('uses declared Windows selectors and exact image OS evidence, including Standard Windows pools', async () => {
    const windows = {
      ...pod,
      spec: { ...pod.spec, nodeSelector: { 'kubernetes.io/os': 'windows' } },
    };
    const images = { 'app:latest': ['windows'] as ['windows'] };
    const blocked = await check(windows, { ...target, sku: 'Automatic' }, images);
    expect(
      blocked.filter((f) => f.category === 'platform' && f.status === 'fail').map((f) => f.ruleId),
    ).toEqual(['workload.target-os', 'image.target-os']);
    expect(
      (await check(windows, { ...target, nodeOperatingSystems: ['windows'] }, images)).some(
        (f) => f.category === 'platform',
      ),
    ).toBe(false);
    expect(
      (await check(pod, { ...target, sku: 'Automatic' }, images)).find(
        (f) => f.ruleId === 'image.target-os',
      )?.status,
    ).toBe('fail');
  });
  it('compares known image evidence across groups even with incomplete inventory', async () => {
    const mixed = {
      ...pod,
      spec: {
        containers: [container, { name: 'other', image: 'other:v1' }],
        ephemeralContainers: [{ name: 'debug', image: 'debug:v1' }],
      },
    };
    const profile: Target = { ...target, nodeOperatingSystems: ['linux', 'windows'] };
    const conflict = await check(mixed, profile, {
      'app:latest': ['windows'],
      'debug:v1': ['linux'],
    });
    expect(conflict).toContainEqual(
      expect.objectContaining({
        ruleId: 'workload.image-os-conflict',
        field: '/spec/ephemeralContainers/0/image',
        status: 'fail',
      }),
    );
    const overlap = await check(mixed, profile, {
      'app:latest': ['linux', 'windows'],
      'debug:v1': ['linux'],
    });
    expect(overlap.filter((f) => f.category === 'platform')).toEqual([
      expect.objectContaining({ field: '/spec/containers/1/image', status: 'unknown' }),
    ]);
  });
  it('resolves inherited PSS fields on the CronJob pod template', async () => {
    const cron = {
      apiVersion: 'batch/v1',
      kind: 'CronJob',
      metadata: { name: 'job' },
      spec: {
        jobTemplate: {
          spec: {
            template: {
              spec: {
                hostPID: true,
                securityContext: { runAsNonRoot: true },
                containers: [
                  {
                    ...container,
                    securityContext: { privileged: true, capabilities: { add: ['SYS_ADMIN'] } },
                  },
                ],
              },
            },
          },
        },
      },
    };
    const findings = await check(cron, {
      ...target,
      podSecurity: { mode: 'enforce', level: 'restricted' },
    });
    expect(findings.filter((f) => f.ruleId.startsWith('pss.')).map((f) => f.ruleId)).toEqual(
      expect.arrayContaining(['pss.hostPID', 'pss.privileged', 'pss.drop-all', 'pss.capabilities']),
    );
    expect(findings.some((f) => f.ruleId === 'pss.non-root')).toBe(false);
    expect(findings.every((f) => f.field.startsWith('/spec/jobTemplate/spec/template/'))).toBe(
      true,
    );
  });
  it('checks identity at pod metadata and resolves accounts by namespace, irrespective of document order', async () => {
    const use = { 'azure.workload.identity/use': 'true' };
    const account = {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: 'web', annotations: { 'azure.workload.identity/client-id': 'id' } },
    };
    const deployment = (metadata: object) => ({
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: 'web', labels: use },
      spec: { template: { metadata, spec: { ...pod.spec, serviceAccountName: 'web' } } },
    });
    const bad = await check({
      apiVersion: 'v1',
      kind: 'List',
      items: [
        deployment({ annotations: use }),
        { ...account, metadata: { ...account.metadata, namespace: 'other' } },
      ],
    });
    expect(bad).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'identity.pod-label',
          status: 'fail',
          field: '/spec/template/metadata/labels/azure.workload.identity~1use',
        }),
        expect.objectContaining({ ruleId: 'identity.service-account', status: 'unknown' }),
        expect.objectContaining({ ruleId: 'defaults.topology', status: 'expected' }),
      ]),
    );
    const result = await validateDeploymentArtifacts({
      target,
      renderedYaml: `${stringify(deployment({ labels: use }))}---\n${stringify(account)}---\n`,
    });
    expect(
      result.ok &&
        result.value.findings.filter((f) => f.ruleId.startsWith('identity.')).map((f) => f.ruleId),
    ).toEqual(['identity.federation']);
  });
  it.each([
    '---\n# nothing',
    '{}',
    '[',
    'kind: Pod\nkind: Pod',
    stringify({ ...pod, spec: { containers: [] } }),
    stringify({ ...pod, spec: { containers: null } }),
    stringify({ ...pod, spec: { containers: [null] } }),
    stringify({ ...pod, spec: { containers: [{ ...container, image: null }] } }),
    stringify({ ...pod, spec: { ...pod.spec, initContainers: [null] } }),
    stringify({ ...pod, spec: { ...pod.spec, topologySpreadConstraints: [null] } }),
    stringify({ ...pod, metadata: { name: 'web', labels: { app: null } } }),
    stringify({ ...pod, metadata: { name: '', generateName: '' } }),
    stringify({ ...pod, spec: { containers: [{ ...container, name: '' }] } }),
    stringify({ apiVersion: 'v1', kind: 'List', items: [pod, 42] }),
  ])('returns failure for invalid bundle %#', async (renderedYaml) => {
    expect((await validateDeploymentArtifacts({ target, renderedYaml })).ok).toBe(false);
  });
  it('distinguishes uninspected resource kinds and invalid references from policy violations', async () => {
    const findings = await check({
      apiVersion: 'v1',
      kind: 'List',
      items: [
        { apiVersion: 'example.com/v1', kind: 'Deployment', metadata: { name: 'custom' } },
        { ...pod, spec: { containers: [{ ...container, image: 'repo@sha256:abcd' }] } },
      ],
    });
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'coverage.resource',
          category: 'coverage',
          status: 'unknown',
        }),
        expect.objectContaining({
          ruleId: 'image.reference',
          category: 'runtime-prerequisite',
          status: 'fail',
        }),
      ]),
    );
  });
  it('validates the registry, every repository component, and tag/digest together', async () => {
    const invalid = [
      'example.com/MyApp:v1',
      'https://example.com/app:v1',
      '-app:v1',
      'team//app:v1',
      'reg:port/app',
      '[:::]:5000/app',
      'bad-.example/app',
      'team/app___name',
      'app:v1:extra',
      'app:',
      'app@sha256:abcd',
      `app@sha512:${'a'.repeat(64)}`,
      'a'.repeat(256),
    ];
    const valid = [
      'app',
      'my_team/app',
      'team/a__b--c.d:Release_2',
      'localhost:5000/nested/team/app',
      `[2001:db8::1]:5000/team/app@sha256:${'a'.repeat(64)}`,
      `REG.example/app:v2@sha512:${'b'.repeat(128)}`,
    ];
    const findings = await check({
      ...pod,
      spec: { containers: [...invalid, ...valid].map((image, i) => ({ name: `app-${i}`, image })) },
    });
    expect(findings.filter((f) => f.ruleId === 'image.reference').map((f) => f.field)).toEqual(
      invalid.map((_, i) => `/spec/containers/${i}/image`),
    );
  });
  it('registers the same tool and evaluates configured organization policy on the exact input', async () => {
    expect(ALL_TOOLS).toContain(validator);
    const evaluate = jest.fn(async () => ({
      allow: true,
      violations: [],
      warnings: [],
      suggestions: [],
    }));
    const ctx = createToolContext(createLogger({ name: 'test', level: 'silent' }));
    const renderedYaml = stringify({
      ...pod,
      metadata: { ...pod.metadata, annotations: null },
      spec: {
        affinity: null,
        securityContext: null,
        ephemeralContainers: null,
        containers: [{ ...container, resources: { requests: null }, securityContext: null }],
      },
    });
    const result = await validator.handler(
      { target, renderedYaml },
      { ...ctx, policy: { evaluate } as unknown as NonNullable<typeof ctx.policy> },
    );
    expect(result.ok && result.value.organizationPolicy?.passed).toBe(true);
    expect(result.ok && result.value.findings).toEqual(await check(pod));
    expect(evaluate).toHaveBeenCalledWith(renderedYaml);
    expect(JSON.stringify(createToolLogEntry(validator.name, { renderedYaml }))).not.toContain(
      'app:latest',
    );
  });
});
