import { expect, it } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  jsonSchemas,
  resultFormatters,
  validateDeploymentArtifacts,
  type ValidateDeploymentArtifactsInput,
} from 'containerization-assist-mcp/sdk';

it('publishes the image inventory schema and returns the same target findings over SDK and stdio', async () => {
  const input: ValidateDeploymentArtifactsInput = {
    renderedYaml: `apiVersion: v1
kind: Pod
metadata: {name: sample, annotations: null}
spec:
  affinity: null
  containers:
    - {name: app, image: 'app:v1', securityContext: null}
    - {name: invalid, image: 'example.com/MyApp:v1'}
    - {name: pinned, image: 'registry:5000/team/app:v1@sha256:${'a'.repeat(64)}'}`,
    target: { namespace: 'apps', sku: 'Automatic' },
    imageOperatingSystems: { 'app:v1': ['windows'] },
  };
  const sdk = await validateDeploymentArtifacts(input);
  if (!sdk.ok) throw new Error(sdk.error);
  expect(sdk.value.findings.filter((f) => f.ruleId === 'image.reference')).toEqual([
    expect.objectContaining({ field: '/spec/containers/1/image', status: 'fail' }),
  ]);
  expect(sdk.value.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ruleId: 'image.target-os', status: 'fail' }),
      expect.objectContaining({ ruleId: 'pss.assignment', status: 'unknown' }),
    ]),
  );
  // Exercise the consumer-facing two-argument declaration through the public registry.
  expect(
    JSON.parse(resultFormatters.validateDeploymentArtifacts(sdk.value, { asJson: true })),
  ).toEqual(sdk.value);

  const client = new Client({ name: 'artifact-contract', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['dist/src/cli/cli.js', '--log-level', 'error'],
        stderr: 'ignore',
      }),
    );
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === 'validate-deployment-artifacts',
    );
    if (!tool) throw new Error('Artifact validator missing from MCP tool list');
    for (const schema of [tool.inputSchema, jsonSchemas.validateDeploymentArtifacts]) {
      expect(schema).toMatchObject({
        properties: {
          imageOperatingSystems: {
            additionalProperties: { type: 'array', items: { enum: ['linux', 'windows'] } },
          },
        },
      });
    }
    const result = CallToolResultSchema.parse(
      await client.callTool({ name: tool.name, arguments: input }),
    );
    expect(result.isError).not.toBe(true);
    const text = result.content[0];
    if (text?.type !== 'text') throw new Error('Expected report text');
    expect(JSON.parse(text.text).findings).toEqual(sdk.value.findings);
  } finally {
    await client.close();
  }
}, 30000);

it('resolves default identities and reports conflicting image OS sets through both public paths', async () => {
  const input: ValidateDeploymentArtifactsInput = {
    renderedYaml: `apiVersion: v1
kind: Pod
metadata: {name: '', generateName: sample-, namespace: '', labels: {azure.workload.identity/use: 'true'}}
spec:
  serviceAccountName: ''
  containers: [{name: app, image: 'app:v1'}]
  initContainers: [{name: setup, image: 'setup:v1'}]
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: default, generateName: '', annotations: {azure.workload.identity/client-id: example}}`,
    target: { namespace: 'apps', sku: 'Standard', nodeOperatingSystems: ['linux', 'windows'] },
    imageOperatingSystems: { 'app:v1': ['linux'], 'setup:v1': ['windows'] },
  };
  const sdk = await validateDeploymentArtifacts(input);
  if (!sdk.ok) throw new Error(sdk.error);
  expect(sdk.value.resourceCount).toBe(2);
  expect(sdk.value.findings.filter((f) => f.category === 'platform')).toEqual([
    expect.objectContaining({
      resource: 'Pod/sample- (apps)',
      field: '/spec/initContainers/0/image',
      ruleId: 'workload.image-os-conflict',
      status: 'fail',
    }),
  ]);
  expect(
    sdk.value.findings.filter((f) => f.ruleId.startsWith('identity.')).map((f) => f.ruleId),
  ).toEqual(['identity.federation']);
  const client = new Client({ name: 'artifact-defaults', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['dist/src/cli/cli.js', '--log-level', 'error'],
        stderr: 'ignore',
      }),
    );
    const result = CallToolResultSchema.parse(
      await client.callTool({ name: 'validate-deployment-artifacts', arguments: input }),
    );
    expect(result.isError).not.toBe(true);
    const text = result.content[0];
    if (text?.type !== 'text') throw new Error('Expected report text');
    expect(JSON.parse(text.text).findings).toEqual(sdk.value.findings);
  } finally {
    await client.close();
  }
}, 30000);

it('reports a project policy load failure over stdio when OPA is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-policy-'));
  const workspacePath = join(root, 'project');
  const policyDir = join(workspacePath, '.containerization-assist', 'policy');
  const client = new Client({ name: 'artifact-policy', version: '1' });
  try {
    await mkdir(policyDir, { recursive: true });
    await writeFile(join(policyDir, 'project.rego'), 'package containerization.project\n');
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve('dist/src/cli/cli.js'), '--log-level', 'error'],
        cwd: root,
        env: { PATH: root, XDG_CONFIG_HOME: root },
        stderr: 'ignore',
      }),
    );
    const result = CallToolResultSchema.parse(
      await client.callTool({
        name: 'validate-deployment-artifacts',
        arguments: {
          workspacePath,
          target: { namespace: 'apps', sku: 'unknown' },
          renderedYaml: 'apiVersion: v1\nkind: ServiceAccount\nmetadata: {name: test}',
        },
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Configured organizational policies could not be loaded'),
    });
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('fails on missing explicit policy and honors a recovered Rego deny without diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'artifact-custom-policy-'));
  // Deliberately use a built-in filename: the evaluator must execute this file.
  const customFile = join(root, 'security-baseline.rego');
  const client = new Client({ name: 'custom-policy', version: '1' });
  const call = async () =>
    CallToolResultSchema.parse(
      await client.callTool({
        name: 'validate-deployment-artifacts',
        arguments: {
          workspacePath: root,
          target: { namespace: 'apps', sku: 'unknown' },
          renderedYaml: 'apiVersion: v1\nkind: ServiceAccount\nmetadata: {name: example}',
        },
      }),
    );
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['dist/src/cli/cli.js', '--log-level', 'error'],
        env: { CUSTOM_POLICY_PATH: customFile, XDG_CONFIG_HOME: root },
        stderr: 'ignore',
      }),
    );
    const missing = await call();
    expect(missing.isError).toBe(true);
    expect(missing.content[0]).toMatchObject({
      text: expect.stringContaining('Could not discover policies at CUSTOM_POLICY_PATH'),
    });
    await writeFile(customFile, 'package containerization.project\nresult := {"allow": false}\n');
    const denied = await call();
    expect(denied.isError).not.toBe(true);
    const text = denied.content[0];
    if (text?.type !== 'text') throw new Error('Expected report text');
    expect(JSON.parse(text.text).organizationPolicy).toMatchObject({
      passed: false,
      violations: [],
      warnings: [],
      suggestions: [],
    });
    await rm(customFile);
    expect((await call()).isError).toBe(true);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
