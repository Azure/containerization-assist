import { expect, it } from '@jest/globals';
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
  containers: [{name: app, image: 'app:v1', securityContext: null}]`,
    target: { namespace: 'apps', sku: 'Automatic' },
    imageOperatingSystems: { 'app:v1': ['windows'] },
  };
  const sdk = await validateDeploymentArtifacts(input);
  if (!sdk.ok) throw new Error(sdk.error);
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
